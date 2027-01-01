import { Controller, Get, HttpCode, Inject, Injectable, Module, Param, Post, Put } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { and, asc, count, eq, ilike, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  AisleBody, AisleDto, AislePreview, AREA_INFO, defaultAisles, hallOf, LANE_SLOTS, parsePlace, placeHall, PlaceDto, placeName, placePoint, rackCapacity, siteIds, siteLayout, sitePlaces,
  type Hall, type Suggestion, type Traits, type UserDto,
} from '@warehoused/contracts';
import { Clock } from '../../platform/clock.js';
import { Commands } from '../../platform/commands.js';
import { DB, type Database, type Tx } from '../../platform/db.js';
import { assertVersion, conflict, notFound } from '../../platform/errors.js';
import { changed, emit } from '../../platform/events.js';
import { assertSite, canSee, CurrentUser, IdempotencyKey, Route, ZodBody } from '../../platform/http.js';
import { rankPlaces, slotFaces, type Goods, type Standing } from './choose.js';
import { aisles, places } from './schema.js';

const EMPTY = { status: 'free', palletId: null, skuId: null, since: null, expiresAt: null, countedAt: null } as const;
type Config = Omit<z.infer<typeof AisleBody>, 'expectedVersion'>;

/** Rack positions, lanes, quarantine spots and yard slots, and which pallet stands where. */
@Injectable()
export class StorageService {
  constructor(@Inject(DB) private readonly database: Database, @Inject(Clock) private readonly clock: Clock) {}

  // ---------------------------------------------------------- occupancy
  private async save(tx: Tx, where: ReturnType<typeof and>, patch: Partial<typeof places.$inferInsert>) {
    const rows = await tx.update(places).set({ ...patch, version: sql`${places.version} + 1` }).where(where).returning();
    for (const row of rows) await changed(tx, 'place', row);
    return rows;
  }
  /** Keeps a place for a pallet that is on its way. */
  async reserve(tx: Tx, placeId: string, pallet: { id: string; skuId: string; expiresAt?: string | null; countedAt?: string | null }) {
    const [row] = await this.save(tx, and(eq(places.id, placeId), eq(places.status, 'free')), { status: 'reserved', palletId: pallet.id, skuId: pallet.skuId, expiresAt: pallet.expiresAt ?? null, countedAt: pallet.countedAt ?? null });
    if (row) return placeId;
    const [now] = await tx.select().from(places).where(eq(places.id, placeId));
    if (!now) throw notFound('Place', placeId);
    throw conflict(`${placeName(placeId)} is taken by ${now.palletId}`);
  }
  /** Puts a pallet down where it was expected, and frees the place it came from. */
  async arrive(tx: Tx, placeId: string, palletId: string) {
    await this.leave(tx, palletId);
    const [row] = await this.save(tx, and(eq(places.id, placeId), eq(places.status, 'reserved'), eq(places.palletId, palletId)), { status: 'occupied', since: this.clock.now() });
    if (!row) throw conflict(`${placeName(placeId)} was not kept for ${palletId}`);
  }
  async leave(tx: Tx, palletId: string) {
    await this.save(tx, and(eq(places.palletId, palletId), eq(places.status, 'occupied')), EMPTY);
  }
  async release(tx: Tx, palletId: string, kind?: PlaceDto['kind']) {
    await this.save(tx, and(eq(places.palletId, palletId), eq(places.status, 'reserved'), kind ? eq(places.kind, kind) : undefined), EMPTY);
  }
  async reserved(tx: Tx, palletId: string, kind: PlaceDto['kind']) {
    const [row] = await tx.select({ id: places.id }).from(places).where(and(eq(places.palletId, palletId), eq(places.status, 'reserved'), eq(places.kind, kind)));
    return row?.id ?? null;
  }

  /** Repeats dates that changed on a pallet at the place it stands in. */
  async dates(tx: Tx, palletId: string, patch: { expiresAt?: string | null; countedAt?: string | null }) {
    await this.save(tx, and(eq(places.palletId, palletId), eq(places.status, 'occupied')), patch);
  }

  /** The pallet standing in a place, if any. */
  async standing(tx: Tx, placeId: string) {
    const [row] = await tx.select({ palletId: places.palletId }).from(places).where(and(eq(places.id, placeId), eq(places.status, 'occupied')));
    return row?.palletId ?? null;
  }
  async place(id: string) {
    const [row] = await this.database.db.select().from(places).where(eq(places.id, id));
    if (!row) throw notFound('Place', id);
    return PlaceDto.parse(row);
  }

  // ---------------------------------------------------------- pick faces
  async faces(tx: Tx, siteId?: string) {
    return (await tx.select().from(places).where(and(isNotNull(places.face), siteId ? eq(places.siteId, siteId) : undefined)).orderBy(asc(places.id))).map((p) => PlaceDto.parse(p));
  }
  /** Gives products without pick faces free ground positions in the aisles meant for picking. */
  async assignFaces(tx: Tx, siteId: string, goods: (Traits & { skuId: string; area: AisleDto['area']; speed: AisleDto['speed']; kg: number })[], traits: ReadonlyMap<string, Traits>) {
    const have = new Set((await this.faces(tx, siteId)).map((f) => f.face));
    const aisles = (await this.aisles(tx, siteId)).filter((a) => a.picks && a.status === 'open');
    const wanting = goods.filter((x) => !have.has(x.skuId));
    for (const area of new Set(wanting.map((g) => g.area))) {
      const letters = aisles.filter((a) => a.area === area).map((a) => a.letter);
      if (!letters.length) continue;
      const free = await tx.select({ id: places.id }).from(places)
        .where(and(eq(places.siteId, siteId), eq(places.kind, 'rack'), eq(places.level, 1), eq(places.status, 'free'), isNull(places.face), inArray(places.aisle, letters))).orderBy(asc(places.id));
      for (const [skuId, ids] of slotFaces(free.map((f) => f.id), letters, wanting.filter((g) => g.area === area), await this.around(tx, siteId, letters, traits))) await this.save(tx, inArray(places.id, ids), { face: skuId });
    }
  }

  // ---------------------------------------------------------- choosing
  private async free(tx: Tx, siteId: string, kind: PlaceDto['kind'], hall?: string) {
    const all = (await tx.select({ id: places.id }).from(places).where(and(eq(places.siteId, siteId), eq(places.kind, kind), eq(places.status, 'free'), isNull(places.face))).orderBy(asc(places.id))).map((p) => p.id);
    return hall ? all.filter((id) => placeHall(parsePlace(id)).code === hall) : all;
  }
  /** What stands in, or is meant for, the positions of some aisles. */
  private async around(tx: Tx, siteId: string, letters: string[], traits: ReadonlyMap<string, Traits>): Promise<Standing[]> {
    if (!letters.length) return [];
    const rows = await tx.select({ id: places.id, skuId: sql<string>`coalesce(${places.skuId}, ${places.face})` }).from(places).where(and(eq(places.siteId, siteId), inArray(places.aisle, letters), or(ne(places.status, 'free'), isNotNull(places.face))));
    return rows.flatMap((r) => { const p = parsePlace(r.id), t = traits.get(r.skuId); return t && p.kind === 'rack' ? [{ ...t, aisle: p.aisle, bay: p.bay, level: p.level }] : []; });
  }
  async aisles(tx: Tx = this.database.db, siteId?: string) {
    return (await tx.select().from(aisles).where(siteId ? eq(aisles.siteId, siteId) : undefined).orderBy(asc(aisles.id))).map((a) => AisleDto.parse(a));
  }
  /** Rack positions for a pallet, best first. */
  async suggest(tx: Tx, siteId: string, goods: Goods, from: string | null, traits: ReadonlyMap<string, Traits>, busy?: ReadonlyMap<string, number>): Promise<Suggestion[]> {
    const same = await tx.select({ aisle: places.aisle, n: count() }).from(places).where(and(eq(places.siteId, siteId), eq(places.kind, 'rack'), eq(places.skuId, goods.skuId))).groupBy(places.aisle);
    const x = from ? placePoint(siteLayout(siteId), parsePlace(from)).x : 0;
    const aisles = await this.aisles(tx, siteId), letters = aisles.filter((a) => a.area === goods.area).map((a) => a.letter);
    return rankPlaces(await this.free(tx, siteId, 'rack'), aisles, goods, x, new Map(same.map((s) => [s.aisle ?? '', s.n])), busy, await this.around(tx, siteId, letters, traits));
  }
  /**
   * A free lane spot in a hall. Goods going out never take them all, so a truck that has
   * to unload can always do so and the building never locks up.
   */
  async lane(tx: Tx, siteId: string, hall: Hall, use: 'in' | 'out', dock: number | null, started = false): Promise<string | null> {
    const free = await this.free(tx, siteId, 'lane', hall.code);
    // New orders leave half of the lanes for deliveries. One that has started may use some of that, or several unfinished orders could fill their half and wait for each other.
    if (use === 'out' && free.length <= (hall.docks * LANE_SLOTS) / (started ? 4 : 2)) return null;
    const perDock = new Map<number, number>();
    const spots = free.map((id) => { const p = parsePlace(id); if (p.kind !== 'lane') throw new Error(id); perDock.set(p.dock, (perDock.get(p.dock) ?? 0) + 1); return { id, ...p }; });
    // Next to its truck if possible, otherwise in the emptiest lane.
    const target = dock !== null && perDock.has(dock) ? dock : [...perDock].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0];
    const mine = spots.filter((s) => s.dock === target);
    // Unloading fills from the racks forward, staging from the doors back.
    return (use === 'in' ? mine[0] : mine.at(-1))?.id ?? null;
  }
  async hold(tx: Tx, siteId: string, hall: string) { return (await this.free(tx, siteId, 'hold', hall))[0] ?? null; }
  /** Pallets in quarantine in one hall, oldest first. */
  async held(tx: Tx, siteId: string, hall: string) {
    return (await tx.select({ id: places.id, palletId: places.palletId }).from(places).where(and(eq(places.siteId, siteId), eq(places.kind, 'hold'), eq(places.status, 'occupied'))).orderBy(asc(places.since))).filter((p) => placeHall(parsePlace(p.id)).code === hall).map((p) => p.palletId!);
  }
  /** Free and total rack positions per site and area, counting open aisles only. */
  async space(tx: Tx = this.database.db, siteId?: string) {
    const rows = await tx.select({
      siteId: places.siteId, area: aisles.area, total: sql<number>`count(*)::int`, free: sql<number>`(count(*) filter (where ${places.status} = 'free'))::int`,
    }).from(places).innerJoin(aisles, and(eq(aisles.siteId, places.siteId), eq(aisles.letter, places.aisle)))
      .where(and(eq(places.kind, 'rack'), isNull(places.face), eq(aisles.status, 'open'), sql`${places.level} <= ${aisles.levels}`, siteId ? eq(places.siteId, siteId) : undefined)).groupBy(places.siteId, aisles.area);
    return rows;
  }
  async closedAisles(tx: Tx, siteId: string) { return (await this.aisles(tx, siteId)).filter((a) => a.status === 'closed').map((a) => a.id); }

  // ---------------------------------------------------------- configuration
  async aisle(id: string, tx: Tx = this.database.db) {
    const [row] = await tx.select().from(aisles).where(eq(aisles.id, id));
    if (!row) throw notFound('Aisle', id);
    return AisleDto.parse(row);
  }
  async preview(tx: Tx, id: string, next: Config): Promise<z.infer<typeof AislePreview>> {
    const now = await this.aisle(id, tx), grid = hallOf(siteLayout(now.siteId), now.letter);
    const used = await tx.select().from(places).where(and(eq(places.siteId, now.siteId), eq(places.aisle, now.letter), ne(places.status, 'free')));
    const problems: string[] = [], effects: string[] = [], bays = grid.baysPerSide * 2;
    if (next.levels > grid.levels) problems.push(`This building is high enough for ${grid.levels} levels`);
    const above = used.filter((p) => p.level! > next.levels);
    if (above.length) problems.push(`${above.length} ${above.length === 1 ? 'pallet stands' : 'pallets stand'} above level ${next.levels}. Move them first`);
    if (next.area !== grid.area) problems.push(`Hall ${grid.code} is cooled to ${AREA_INFO[grid.area].celsius} °C, so its aisles only hold ${AREA_INFO[grid.area].name.toLowerCase()} goods`);
    if (next.area !== now.area && used.length) problems.push(`${used.length} ${used.length === 1 ? 'pallet needs' : 'pallets need'} the ${AREA_INFO[now.area].name.toLowerCase()} area. Empty the aisle first`);
    const coming = used.filter((p) => p.status === 'reserved').length;
    if (now.picks && (!next.picks || next.area !== now.area) && used.some((p) => p.status === 'reserved' && p.face)) problems.push('A pallet is on its way to a pick face here');
    if (next.picks !== now.picks) effects.push(next.picks ? 'Free ground positions become pick faces for products that have none' : 'Its pick faces become normal positions. Products without another pick face are shipped as full pallets only');
    if (next.status === 'closed' && now.status === 'open' && coming) problems.push(`${coming} ${coming === 1 ? 'pallet is' : 'pallets are'} on the way to this aisle`);
    if (next.levels !== now.levels) effects.push(`${Math.abs(next.levels - now.levels) * bays} positions ${next.levels > now.levels ? 'added' : 'removed'}`);
    if (next.area !== now.area) effects.push(`Set to ${AREA_INFO[next.area].celsius} °C for ${AREA_INFO[next.area].name.toLowerCase()} goods`);
    if (next.speed !== now.speed) effects.push(`Preferred for ${next.speed}-moving products from now on`);
    if (next.status !== now.status) effects.push(next.status === 'closed' ? 'Nothing is put away or picked here until it reopens' : 'Open for putaway and picking again');
    return { allowed: !problems.length, problems, effects, positions: next.levels * bays, occupied: used.length };
  }
  async configure(tx: Tx, id: string, { expectedVersion, ...next }: z.infer<typeof AisleBody>) {
    const before = await this.aisle(id, tx);
    assertVersion(before, expectedVersion);
    const check = await this.preview(tx, id, next);
    if (!check.allowed) throw conflict(check.problems.join('. '));
    const [row] = await tx.update(aisles).set({ ...next, version: sql`${aisles.version} + 1` }).where(eq(aisles.id, id)).returning();
    const dto = await changed(tx, 'aisle', row);
    if (before.picks !== dto.picks || (dto.picks && (before.area !== dto.area || before.status !== dto.status))) {
      if (!dto.picks || before.area !== dto.area) await this.save(tx, and(eq(places.siteId, dto.siteId), eq(places.aisle, dto.letter), isNotNull(places.face)), { face: null });
      await emit(tx, 'storage.faces.v1', { siteId: dto.siteId });
    }
    await emit(tx, 'storage.capacity.v1', { siteId: dto.siteId, capacity: await this.capacity(tx, dto.siteId) });
    return dto;
  }
  async capacity(tx: Tx, siteId: string) { return rackCapacity(await this.aisles(tx, siteId)); }

  // ---------------------------------------------------------- reads
  async interior(siteId: string) {
    if (!siteIds().includes(siteId)) throw notFound('Site', siteId);
    const db = this.database.db;
    const [list, rows] = await Promise.all([this.aisles(db, siteId), db.select().from(places).where(eq(places.siteId, siteId)).orderBy(asc(places.id))]);
    return { siteId, aisles: list, places: rows.map((p) => PlaceDto.parse(p)) };
  }
  async search(q: string) {
    // People type the code on the label, such as FA0106.
    return (await this.database.db.select().from(places).where(and(inArray(places.kind, ['rack', 'lane']), or(ilike(places.id, `${q}%`), ilike(places.id, `WH-__-${q}%`)))).orderBy(asc(places.id)).limit(10)).map((p) => PlaceDto.parse(p));
  }
}

@ApiTags('storage')
@Controller('api/v1')
class StorageController {
  constructor(@Inject(StorageService) private readonly service: StorageService, @Inject(Commands) private readonly commands: Commands, @Inject(DB) private readonly database: Database) {}

  @Get('aisles') @Route('Aisles with their area, levels and rules', 'viewer', { returns: z.array(AisleDto) })
  async list(@CurrentUser() user: UserDto) { return (await this.service.aisles()).filter((a) => canSee(user, a.siteId)); }

  @Post('aisles/:id/preview') @HttpCode(200) @Route('What a change to an aisle would do', 'manager', { body: AisleBody, returns: AislePreview })
  async preview(@CurrentUser() user: UserDto, @Param('id') id: string, @ZodBody(AisleBody) body: z.infer<typeof AisleBody>) {
    assertSite(user, (await this.service.aisle(id)).siteId);
    return this.service.preview(this.database.db, id, body);
  }
  @Put('aisles/:id') @Route('Change an aisle', 'manager', { body: AisleBody, returns: AisleDto, command: true })
  async configure(@CurrentUser() user: UserDto, @Param('id') id: string, @ZodBody(AisleBody) body: z.infer<typeof AisleBody>, @IdempotencyKey() key: string | null) {
    const { siteId } = await this.service.aisle(id);
    return this.commands.run({ user, key, action: 'aisle.configure', target: id, siteId, detail: body }, (tx) => this.service.configure(tx, id, body));
  }
}

@Module({ controllers: [StorageController], providers: [StorageService], exports: [StorageService] })
export class StorageModule {}

/** Creates every position. `stock` says which pallet starts where. */
export async function seedStorage(tx: Tx, { stock, faces }: { stock: Map<string, { palletId: string; skuId: string; since: string; expiresAt: string | null; countedAt: string | null }>; faces: Map<string, string> }) {
  await tx.insert(aisles).values(siteIds().flatMap((id) => defaultAisles(id)));
  const rows = siteIds().flatMap((siteId) => sitePlaces(siteId).map((id): typeof places.$inferInsert => {
    const p = parsePlace(id), s = stock.get(id);
    return { id, siteId, kind: p.kind, aisle: p.kind === 'rack' ? p.aisle : null, level: p.kind === 'rack' ? p.level : null, face: faces.get(id) ?? null, ...(s && { status: 'occupied', ...s }) };
  }));
  for (let i = 0; i < rows.length; i += 500) await tx.insert(places).values(rows.slice(i, i + 500));
}
export { rankPlaces, slotFaces, type Goods } from './choose.js';
