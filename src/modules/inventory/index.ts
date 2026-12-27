import { Controller, Get, Inject, Injectable, Module, Param, Post, HttpCode, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { and, asc, count, desc, eq, gte, ilike, inArray, isNotNull, lt, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  AREA_INFO, InteriorDto, MovementDto, MovePalletBody, PalletDto, parsePlace, placeName, PutawayBody, SkuDto, StockLineDto, Suggestion, yardId,
  type Area, type ShipmentDto, type Spot, type UserDto,
} from '@warehoused/contracts';
import { Clock } from '../../platform/clock.js';
import { Commands } from '../../platform/commands.js';
import { DB, type Database, type Tx } from '../../platform/db.js';
import { assertVersion, conflict, DomainError, notFound } from '../../platform/errors.js';
import { changed, emit, EventBus, type DomainEvents } from '../../platform/events.js';
import { assertSite, canSee, CurrentUser, IdempotencyKey, Route, ZodBody } from '../../platform/http.js';
import { StorageModule, StorageService } from '../storage/index.js';
import { ledger, pallets, skus, stockRules } from './schema.js';

const ON_HAND = ['received', 'stored', 'reserved', 'ready', 'staged', 'moving'] as const;
/** Positions kept free in every area, so a pallet coming back from the yard still finds one. */
const SPARE = 3;
/** How many times over a line meets its minimum. */
const cover = (l: StockLineDto) => l.pallets / Math.max(l.minPallets, 1);
const numberOf = (id: string) => Number(id.slice(4));
type Ledger = typeof ledger.$inferInsert;

@Injectable()
export class InventoryService {
  constructor(@Inject(DB) private readonly database: Database, @Inject(Clock) private readonly clock: Clock, @Inject(StorageService) private readonly storage: StorageService, @Inject(EventBus) bus: EventBus) {
    bus.on('shipment.created.v1', 'inventory.allocate', ({ shipment }, tx) => this.allocate(tx, shipment));
    bus.on('task.completed.v1', 'inventory.task', (done, tx) => this.complete(tx, done));
  }

  private rows(tx: Tx) {
    return tx.select({ p: pallets, sku: skus.name, category: skus.category, look: skus.look, area: skus.area, speed: skus.speed }).from(pallets).innerJoin(skus, eq(skus.id, pallets.skuId)).$dynamic();
  }
  private static dto = ({ p, ...sku }: { p: typeof pallets.$inferSelect; sku: string; category: string; look: string; area: string; speed: string }) => PalletDto.parse({ ...p, ...sku });

  async get(id: string, tx: Tx = this.database.db) {
    const [row] = await this.rows(tx).where(eq(pallets.id, id));
    if (!row) throw notFound('Pallet', id);
    return InventoryService.dto(row);
  }
  async forShipment(tx: Tx, shipmentId: string) {
    return (await this.rows(tx).where(eq(pallets.shipmentId, shipmentId)).orderBy(asc(pallets.id))).map(InventoryService.dto);
  }
  /** The bay whose lanes hold most of a shipment's goods. */
  async stagedAt(tx: Tx, shipmentId: string) {
    const n = new Map<number, number>();
    for (const p of await this.forShipment(tx, shipmentId)) {
      const at = p.placeId ? parsePlace(p.placeId) : null;
      if (at?.kind === 'lane') n.set(at.dock, (n.get(at.dock) ?? 0) + 1);
    }
    return [...n].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  }
  /** Pallets that are not simply standing in a rack, plus those belonging to open shipments. */
  async visible(openShipments: string[]) {
    const open = openShipments.length ? inArray(pallets.shipmentId, openShipments) : undefined;
    return (await this.rows(this.database.db).where(or(inArray(pallets.status, ['received', 'ready', 'staged', 'moving', 'quarantine']), open))).map(InventoryService.dto);
  }
  async skus() { return (await this.database.db.select().from(skus).orderBy(asc(skus.name))).map((s) => SkuDto.parse(s)); }

  private async update(tx: Tx, id: string, patch: Partial<typeof pallets.$inferInsert>) {
    await tx.update(pallets).set({ ...patch, version: sql`${pallets.version} + 1` }).where(eq(pallets.id, id));
    const dto = await this.get(id, tx);
    await changed(tx, 'pallet', dto);
    return dto;
  }
  /** The only way stock changes. Announces the new level when the amount on hand moved. */
  private async record(tx: Tx, p: PalletDto, siteId: string, row: Pick<Ledger, 'kind' | 'from' | 'to' | 'reason' | 'actor'> & { units?: number; pallets?: number; unitDelta?: number }) {
    const { pallets: palletDelta = 0, units = p.units, unitDelta = palletDelta * units, ...rest } = row;
    await tx.insert(ledger).values({ ...rest, at: this.clock.now(), siteId, palletId: p.id, skuId: p.skuId, lot: p.lot, units, palletDelta, unitDelta });
    if (!palletDelta && !unitDelta) return;
    const line = (await this.stock(tx, siteId, p.skuId))[0];
    if (!line) return;
    await changed(tx, 'stock', line);
    await emit(tx, 'stock.level.v1', { line });
  }

  // ---------------------------------------------------------- orders
  /** Free positions per area that nothing is already heading for. */
  private async room(tx: Tx, siteId: string) {
    const space = new Map((await this.storage.space(tx, siteId)).map((s) => [s.area, s.free]));
    const coming = await tx.select({ area: skus.area, n: count() }).from(pallets).innerJoin(skus, eq(skus.id, pallets.skuId)).where(eq(pallets.boundFor, siteId)).groupBy(skus.area);
    return (area: Area) => (space.get(area) ?? 0) - (coming.find((c) => c.area === area)?.n ?? 0) - SPARE;
  }
  private async allocate(tx: Tx, s: ShipmentDto) {
    let chosen: { id: string; weightKg: number }[] = [];
    const room = s.destSiteId ? await this.room(tx, s.destSiteId) : null;
    const fits = (l: StockLineDto) => !room || room(l.area) >= s.pallets;
    if (s.originSiteId) {
      // Ship what this site holds most of, relative to its minimum, if the other end can store it.
      const closed = await this.storage.closedAisles(tx, s.originSiteId);
      const lines = (await this.stock(tx, s.originSiteId)).filter(fits).sort((a, b) => cover(b) - cover(a));
      const mix = lines.slice(0, 5).filter((_, i) => (numberOf(s.id) + i) % 2 === 0).slice(0, 2);
      for (const [i, line] of mix.entries()) {
        const want = i === mix.length - 1 ? s.pallets - chosen.length : Math.ceil(s.pallets / 2);
        chosen.push(...await tx.select({ id: pallets.id, weightKg: pallets.weightKg }).from(pallets)
          .where(and(eq(pallets.siteId, s.originSiteId), eq(pallets.skuId, line.skuId), eq(pallets.status, 'stored'), ...closed.map((a) => sql`${pallets.placeId} not like ${`${a}%`}`)))
          .orderBy(asc(pallets.receivedAt), asc(pallets.id)).limit(want));
      }
      if (chosen.length) await tx.update(pallets).set({ status: 'reserved', shipmentId: s.id, boundFor: s.destSiteId, version: sql`${pallets.version} + 1` }).where(inArray(pallets.id, chosen.map((c) => c.id)));
    } else if (s.destSiteId) {
      // Replenish the lines closest to their minimum that there is room for.
      const lines = (await this.stock(tx, s.destSiteId)).filter(fits).sort((a, b) => cover(a) - cover(b)).slice(0, 2);
      const catalog = lines.length ? await tx.select().from(skus).where(inArray(skus.id, lines.map((l) => l.skuId))) : [];
      for (let i = 0; i < s.pallets && lines.length; i++) {
        const sku = catalog.find((c) => c.id === lines[i % 2 && lines.length > 1 ? 1 : 0]!.skuId)!;
        const res = await tx.execute(sql`select nextval('inventory.pallet_number') as n`) as unknown as { rows: { n: string }[] };
        const row = {
          id: `PAL-${res.rows[0]!.n}`, siteId: null, skuId: sku.id, units: sku.unitsPerPallet, weightKg: Math.round(sku.unitsPerPallet * sku.unitKg), lot: `L${s.id.slice(-4)}-${i + 1}`,
          status: 'in_transit' as const, location: 'On the truck', shipmentId: s.id, boundFor: s.destSiteId,
        };
        await tx.insert(pallets).values(row);
        chosen.push(row);
      }
    }
    chosen = chosen.slice(0, s.pallets);
    for (const c of chosen) {
      const p = await this.get(c.id, tx);
      await changed(tx, 'pallet', p);
      if (s.originSiteId) await emit(tx, 'task.requested.v1', { task: { siteId: s.originSiteId, kind: 'pick', palletId: p.id, shipmentId: s.id, from: { type: 'place', placeId: p.placeId! }, to: null, look: p.look, units: p.units } });
    }
    await emit(tx, 'shipment.allocated.v1', { shipmentId: s.id, truckId: s.truckId, pallets: chosen.length, weightKg: chosen.reduce((n, c) => n + c.weightKg, 0) });
  }

  // ---------------------------------------------------------- physical work
  /** Called when equipment sets off with a task, so nobody else can plan with the pallet. */
  async setMoving(tx: Tx, id: string) { return this.update(tx, id, { status: 'moving' }); }

  private async complete(tx: Tx, { task, actor, missing }: DomainEvents['task.completed.v1']) {
    if (task.kind === 'check') return;
    const at = this.clock.now(), p = await this.get(task.palletId, tx), target = task.to?.type === 'place' ? task.to.placeId : null, from = p.placeId ?? '';
    if (missing) {
      await this.storage.release(tx, p.id);
      await this.update(tx, p.id, { status: 'missing', shipmentId: null, boundFor: null, location: 'Not on the truck' });
      return;
    }
    if (target) await this.storage.arrive(tx, target, p.id); else await this.storage.leave(tx, p.id);
    const stand = target && { placeId: target, location: placeName(target) };
    const next = (kind: 'move' | 'putaway', to: string | null) => emit(tx, 'task.requested.v1', { task: { siteId: task.siteId, kind, palletId: p.id, from: { type: 'place', placeId: target! }, to: to ? { type: 'place', placeId: to } : null, look: p.look, units: p.units } });
    if (task.kind === 'unload') {
      // A transfer can bring a product this site has not held before.
      await tx.insert(stockRules).values({ siteId: task.siteId, skuId: p.skuId, minPallets: 0 }).onConflictDoNothing();
      const now = await this.update(tx, p.id, { status: 'received', siteId: task.siteId, receivedAt: at, shipmentId: null, ...stand });
      await this.record(tx, now, task.siteId, { kind: 'receive', from: task.truckId ?? '', to: target!, pallets: 1, reason: 'Unloaded', actor });
    } else if (task.kind === 'load') {
      await this.record(tx, await this.update(tx, p.id, { status: 'shipped', siteId: null, placeId: null, location: `On ${task.truckId}` }), task.siteId, { kind: 'ship', from, to: task.truckId ?? '', pallets: -1, reason: 'Loaded', actor });
    } else if (task.kind === 'putaway') {
      await this.record(tx, await this.update(tx, p.id, { status: 'stored', boundFor: null, slot: null, ...stand }), task.siteId, { kind: 'putaway', from, to: target!, reason: 'Put away', actor });
    } else if (task.kind === 'quarantine') {
      await this.record(tx, await this.update(tx, p.id, { status: 'quarantine', boundFor: null, ...stand }), task.siteId, { kind: 'quarantine', from, to: target!, pallets: -1, reason: 'Arrived damaged', actor });
    } else if (task.kind === 'pick') {
      await this.record(tx, await this.update(tx, p.id, { status: p.shipmentId ? 'ready' : 'moving', ...stand }), task.siteId, { kind: 'pick', from, to: target!, reason: p.shipmentId ? `Picked for ${p.shipmentId}` : 'On its way to the yard', actor });
      if (!p.shipmentId) await next('move', yardId(task.siteId, p.slot!));
      else if ((await this.forShipment(tx, p.shipmentId)).every((x) => x.status === 'ready')) await emit(tx, 'shipment.staged.v1', { shipmentId: p.shipmentId });
    } else {
      const yard = parsePlace(target!).kind === 'yard';
      await this.record(tx, await this.update(tx, p.id, { status: yard ? 'staged' : 'moving', ...stand }), task.siteId, { kind: 'move', from, to: target!, reason: yard ? 'Moved to the yard' : 'Brought in from the yard', actor });
      if (!yard) await next('putaway', null);
    }
  }

  /** Corrects a pallet to what was counted. */
  async adjust(tx: Tx, id: string, units: number, reason: string, actor: string) {
    const p = await this.get(id, tx);
    if (p.units === units) return p;
    const saved = await this.update(tx, id, { units, weightKg: Math.round((p.weightKg / Math.max(1, p.units)) * units) });
    await this.record(tx, saved, p.siteId!, { kind: 'adjust', from: p.placeId ?? '', to: p.placeId ?? '', units: Math.abs(units - p.units), unitDelta: units - p.units, reason, actor });
    return saved;
  }
  /** Lets a quarantined pallet into stock. */
  async releaseHold(tx: Tx, id: string, actor: string) {
    const p = await this.get(id, tx), siteId = p.siteId!;
    if (p.status !== 'quarantine') throw conflict(`${id} is not in quarantine`);
    const saved = await this.update(tx, id, { status: 'received' });
    await this.record(tx, saved, siteId, { kind: 'release', from: p.placeId!, to: p.placeId!, pallets: 1, reason: 'Released from quarantine', actor });
    await emit(tx, 'task.requested.v1', { task: { siteId, kind: 'putaway', palletId: id, from: { type: 'place', placeId: p.placeId! }, to: null, look: p.look, units: p.units } });
  }
  async sendBack(tx: Tx, id: string, reason: string, actor: string) {
    const p = await this.get(id, tx), siteId = p.siteId!;
    if (p.status !== 'quarantine') throw conflict(`${id} is not in quarantine`);
    await this.storage.leave(tx, id);
    await this.record(tx, await this.update(tx, id, { status: 'returned', siteId: null, placeId: null, location: 'Returned to the supplier' }), siteId, { kind: 'return', from: p.placeId!, to: 'Supplier', reason, actor });
  }

  // ---------------------------------------------------------- operator moves
  async requestMove(tx: Tx, id: string, to: 'storage' | number, expectedVersion: number) {
    const pallet = await this.get(id, tx);
    assertVersion(pallet, expectedVersion);
    if (!pallet.siteId || (pallet.status !== 'stored' && pallet.status !== 'staged')) throw conflict('Only pallets that are stored or staged can be moved');
    if (to === 'storage' ? pallet.status === 'stored' : pallet.slot === to) throw conflict('The pallet is already there');
    if (to !== 'storage' && pallet.area !== 'dry') throw conflict(`${pallet.sku} has to stay in the ${AREA_INFO[pallet.area].name.toLowerCase()} area`);
    // The target slot is taken now, so nobody else can be sent there.
    if (to !== 'storage') await this.storage.reserve(tx, yardId(pallet.siteId, to), pallet);
    const kind = pallet.status === 'stored' ? 'pick' : 'move';
    const dest: Spot | null = kind === 'move' && to !== 'storage' ? { type: 'place', placeId: yardId(pallet.siteId, to) } : null;
    const saved = await this.update(tx, id, { status: 'moving', slot: to === 'storage' ? null : to, location: 'Waiting for a forklift' });
    await emit(tx, 'task.requested.v1', { task: { siteId: pallet.siteId, kind, palletId: id, from: { type: 'place', placeId: pallet.placeId! }, to: dest, look: pallet.look, units: pallet.units } });
    return saved;
  }
  async suggestPlaces(tx: Tx, id: string) {
    const p = await this.get(id, tx);
    if (!p.siteId || !['received', 'stored'].includes(p.status)) return [];
    return (await this.storage.suggest(tx, p.siteId, p, p.placeId)).slice(0, 5);
  }
  /** Chooses the rack position by hand, for a pallet waiting in a lane or already in the racks. */
  async choosePlace(tx: Tx, id: string, placeId: string, expectedVersion: number) {
    const p = await this.get(id, tx);
    assertVersion(p, expectedVersion);
    if (!p.siteId || !['received', 'stored'].includes(p.status)) throw conflict(`${id} cannot be moved right now`);
    const ok = (await this.storage.suggest(tx, p.siteId, p, p.placeId)).some((s) => s.id === placeId);
    if (!ok) throw conflict(`${id} cannot go there: it needs a free position in an open ${AREA_INFO[p.area].name.toLowerCase()} aisle that can carry ${p.weightKg} kg`);
    await this.storage.release(tx, id, 'rack');
    await this.storage.reserve(tx, placeId, p);
    if (p.status === 'received') return this.update(tx, id, { location: `${placeName(p.placeId!)}, going to ${placeName(placeId)}` });
    const saved = await this.update(tx, id, { status: 'moving' });
    await emit(tx, 'task.requested.v1', { task: { siteId: p.siteId, kind: 'putaway', palletId: id, from: { type: 'place', placeId: p.placeId! }, to: { type: 'place', placeId }, look: p.look, units: p.units } });
    return saved;
  }

  // ---------------------------------------------------------- reads
  async stock(tx: Tx = this.database.db, siteId?: string, skuId?: string): Promise<StockLineDto[]> {
    const rows = await tx.select({
      siteId: stockRules.siteId, skuId: stockRules.skuId, sku: skus.name, category: skus.category, look: skus.look, area: skus.area, speed: skus.speed, minPallets: stockRules.minPallets,
      pallets: sql<number>`count(${pallets.id})::int`, units: sql<number>`coalesce(sum(${pallets.units}), 0)::int`,
    }).from(stockRules).innerJoin(skus, eq(skus.id, stockRules.skuId))
      .leftJoin(pallets, and(eq(pallets.siteId, stockRules.siteId), eq(pallets.skuId, stockRules.skuId), inArray(pallets.status, [...ON_HAND])))
      .where(and(siteId ? eq(stockRules.siteId, siteId) : undefined, skuId ? eq(stockRules.skuId, skuId) : undefined))
      .groupBy(stockRules.siteId, stockRules.skuId, skus.name, skus.category, skus.look, skus.area, skus.speed, stockRules.minPallets).orderBy(stockRules.siteId, skus.name);
    return rows.map((r) => ({ ...r, status: r.pallets === 0 && r.minPallets > 0 ? 'out' : r.pallets < r.minPallets ? 'low' : 'in_stock' }));
  }
  async onHand(siteId: string) {
    const db = this.database.db;
    const [n] = await db.select({ n: count() }).from(pallets).where(and(eq(pallets.siteId, siteId), inArray(pallets.status, [...ON_HAND])));
    const since = new Date(this.clock.ms() - 864e5).toISOString();
    const [delta] = await db.select({ n: sql<number>`coalesce(sum(${ledger.palletDelta}), 0)::int` }).from(ledger).where(and(eq(ledger.siteId, siteId), gte(ledger.at, since)));
    return { pallets: n?.n ?? 0, delta: delta?.n ?? 0 };
  }
  async search(q: string, siteId?: string, limit = 12) {
    const like = `%${q}%`;
    return (await this.rows(this.database.db)
      .where(and(siteId ? eq(pallets.siteId, siteId) : isNotNull(pallets.siteId), or(ilike(pallets.id, like), ilike(skus.name, like), ilike(pallets.lot, like))))
      .orderBy(sql`${pallets.slot} is null`, asc(pallets.id)).limit(limit)).map(InventoryService.dto);
  }
  async movements(f: { siteId: string; palletId?: string; placeId?: string; q?: string; before?: number }) {
    const like = `%${f.q}%`;
    const rows = await this.database.db.select({ row: ledger, sku: skus.name }).from(ledger).innerJoin(skus, eq(skus.id, ledger.skuId)).where(and(
      eq(ledger.siteId, f.siteId), f.palletId ? eq(ledger.palletId, f.palletId) : undefined, f.placeId ? or(eq(ledger.from, f.placeId), eq(ledger.to, f.placeId)) : undefined,
      f.q ? or(ilike(skus.name, like), ilike(ledger.lot, like), ilike(ledger.palletId, like), ilike(ledger.from, like), ilike(ledger.to, like)) : undefined, f.before ? lt(ledger.id, f.before) : undefined,
    )).orderBy(desc(ledger.id)).limit(50);
    return rows.map((r) => MovementDto.parse({ ...r.row, sku: r.sku }));
  }
}

@ApiTags('inventory')
@Controller('api/v1')
class InventoryController {
  constructor(@Inject(InventoryService) private readonly service: InventoryService, @Inject(StorageService) private readonly storage: StorageService, @Inject(Commands) private readonly commands: Commands, @Inject(DB) private readonly database: Database) {}

  @Get('sites/:id/interior') @Route('Aisles, positions and products inside a building', 'viewer', { returns: InteriorDto })
  async interior(@CurrentUser() user: UserDto, @Param('id') id: string) {
    assertSite(user, id);
    return { ...await this.storage.interior(id), skus: await this.service.skus() };
  }
  @Get('movements') @Route('Stock movements at a site, newest first', 'viewer', { returns: z.array(MovementDto) })
  movements(@CurrentUser() user: UserDto, @Query('siteId') siteId = '', @Query('palletId') palletId = '', @Query('placeId') placeId = '', @Query('q') q = '', @Query('before') before = '') {
    assertSite(user, siteId);
    return this.service.movements({ siteId, palletId: String(palletId), placeId: String(placeId), q: String(q).trim().slice(0, 60).replace(/[%_\\]/g, '\\$&'), before: Number(before) || 0 });
  }
  @Get('pallets/:id/places') @Route('Best rack positions for a pallet, with reasons', 'viewer', { returns: z.array(Suggestion) })
  async places(@CurrentUser() user: UserDto, @Param('id') id: string) {
    assertSite(user, (await this.service.get(id)).siteId);
    return this.service.suggestPlaces(this.database.db, id);
  }
  @Post('pallets/:id/putaway') @HttpCode(200) @Route('Choose the rack position for a pallet', 'operator', { body: PutawayBody, returns: PalletDto, command: true })
  async putaway(@CurrentUser() user: UserDto, @Param('id') id: string, @ZodBody(PutawayBody) body: z.infer<typeof PutawayBody>, @IdempotencyKey() key: string | null) {
    const p = await this.service.get(id);
    assertSite(user, p.siteId);
    return this.commands.run({ user, key, action: 'pallet.putaway', target: id, siteId: p.siteId, detail: body }, (tx) => this.service.choosePlace(tx, id, body.placeId, body.expectedVersion));
  }

  @Get('inventory') @Route('Stock per site and SKU', 'viewer', { returns: z.array(StockLineDto) })
  async stock(@CurrentUser() user: UserDto) { return (await this.service.stock()).filter((l) => canSee(user, l.siteId)); }

  @Get('pallets') @Route('Find pallets at a site by number, product or lot', 'viewer', { returns: z.array(PalletDto) })
  list(@CurrentUser() user: UserDto, @Query('siteId') siteId = '', @Query('q') q = '') {
    assertSite(user, siteId);
    return this.service.search(String(q).slice(0, 60), siteId, 50);
  }

  @Get('pallets/:id') @Route('One pallet', 'viewer', { returns: PalletDto })
  async one(@CurrentUser() user: UserDto, @Param('id') id: string) {
    const p = await this.service.get(id);
    if (user.sites && !canSee(user, p.siteId)) throw new DomainError('forbidden', 'You do not have access to this pallet');
    return p;
  }

  @Post('pallets/:id/move') @HttpCode(200) @Route('Send a forklift to move a pallet', 'operator', { body: MovePalletBody, returns: PalletDto, command: true })
  async move(@CurrentUser() user: UserDto, @Param('id') id: string, @ZodBody(MovePalletBody) body: z.infer<typeof MovePalletBody>, @IdempotencyKey() key: string | null) {
    const p = await this.service.get(id);
    assertSite(user, p.siteId);
    return this.commands.run({ user, key, action: 'pallet.move', target: id, siteId: p.siteId, detail: body }, (tx) => this.service.requestMove(tx, id, body.to, body.expectedVersion));
  }
}

@Module({ imports: [StorageModule], controllers: [InventoryController], providers: [InventoryService], exports: [InventoryService] })
export class InventoryModule {}
export { seedInventory } from './seed.js';
