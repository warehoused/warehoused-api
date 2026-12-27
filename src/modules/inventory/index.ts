import { Controller, Get, Inject, Injectable, Module, Param, Post, HttpCode, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { and, asc, eq, gte, ilike, inArray, isNotNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { MovePalletBody, PalletDto, siteLayout, dockId, StockLineDto, type ShipmentDto, type Spot, type TaskDto, type UserDto } from '@warehoused/contracts';
import { Clock } from '../../platform/clock.js';
import { Commands } from '../../platform/commands.js';
import { DB, type Database, type Tx } from '../../platform/db.js';
import { assertVersion, conflict, DomainError, notFound } from '../../platform/errors.js';
import { changed, emit, EventBus } from '../../platform/events.js';
import { assertSite, canSee, CurrentUser, IdempotencyKey, Route, ZodBody } from '../../platform/http.js';
import { movements, pallets, skus, stockRules } from './schema.js';

const ON_HAND = ['stored', 'staged', 'reserved', 'moving'] as const;
const AISLES = 'ABCDEFGH';
/** Storage address derived from the pallet number, so it is stable without a table of racks. */
export const rackFor = (n: number) => `Aisle ${AISLES[n % 8]} · Rack ${1 + (Math.floor(n / 8) % 24)} · Level ${1 + (Math.floor(n / 192) % 4)}`;
/** How many times over a line meets its minimum. */
const cover = (l: StockLineDto) => l.pallets / Math.max(l.minPallets, 1);
const numberOf = (palletId: string) => Number(palletId.slice(4));

@Injectable()
export class InventoryService {
  constructor(@Inject(DB) private readonly database: Database, @Inject(Clock) private readonly clock: Clock, @Inject(EventBus) bus: EventBus) {
    bus.on('shipment.created.v1', 'inventory.allocate', ({ shipment }, tx) => this.allocate(tx, shipment));
    bus.on('task.completed.v1', 'inventory.task', ({ task }, tx) => this.complete(tx, task));
  }

  private rows(tx: Tx) {
    return tx.select({ p: pallets, sku: skus.name, category: skus.category, look: skus.look }).from(pallets).innerJoin(skus, eq(skus.id, pallets.skuId)).$dynamic();
  }
  private static dto = (r: { p: typeof pallets.$inferSelect; sku: string; category: string; look: string }) => PalletDto.parse({ ...r.p, sku: r.sku, category: r.category, look: r.look });

  async get(id: string, tx: Tx = this.database.db) {
    const [row] = await this.rows(tx).where(eq(pallets.id, id));
    if (!row) throw notFound('Pallet', id);
    return InventoryService.dto(row);
  }
  async forShipment(tx: Tx, shipmentId: string) {
    return (await this.rows(tx).where(eq(pallets.shipmentId, shipmentId)).orderBy(asc(pallets.id))).map(InventoryService.dto);
  }
  /** Pallets standing in the yard, plus those belonging to open shipments. */
  async visible(openShipments: string[]) {
    const open = openShipments.length ? inArray(pallets.shipmentId, openShipments) : undefined;
    return (await this.rows(this.database.db).where(or(isNotNull(pallets.slot), eq(pallets.status, 'moving'), open))).map(InventoryService.dto);
  }

  private async update(tx: Tx, id: string, patch: Partial<typeof pallets.$inferInsert>) {
    await tx.update(pallets).set({ ...patch, version: sql`${pallets.version} + 1` }).where(eq(pallets.id, id));
    const dto = await this.get(id, tx);
    await changed(tx, 'pallet', dto);
    return dto;
  }

  private async allocate(tx: Tx, s: ShipmentDto) {
    let chosen: { id: string; weightKg: number }[] = [];
    if (s.originSiteId) {
      // Ship what this site holds most of, relative to its minimum.
      const lines = (await this.stock(tx, s.originSiteId)).sort((a, b) => cover(b) - cover(a));
      const mix = lines.slice(0, 5).filter((_, i) => (numberOf(s.id) + i) % 2 === 0).slice(0, 2);
      for (const [i, line] of mix.entries()) {
        const want = i === mix.length - 1 ? s.pallets - chosen.length : Math.ceil(s.pallets / 2);
        chosen.push(...await tx.select({ id: pallets.id, weightKg: pallets.weightKg }).from(pallets)
          .where(and(eq(pallets.siteId, s.originSiteId), eq(pallets.skuId, line.skuId), eq(pallets.status, 'stored')))
          .orderBy(asc(pallets.receivedAt), asc(pallets.id)).limit(want));
      }
      if (chosen.length) await tx.update(pallets).set({ status: 'reserved', shipmentId: s.id, version: sql`${pallets.version} + 1` }).where(inArray(pallets.id, chosen.map((c) => c.id)));
    } else if (s.destSiteId) {
      // Replenish the lines closest to their minimum.
      const lines = (await this.stock(tx, s.destSiteId)).sort((a, b) => cover(a) - cover(b)).slice(0, 2);
      const catalog = await tx.select().from(skus).where(inArray(skus.id, lines.map((l) => l.skuId)));
      for (let i = 0; i < s.pallets; i++) {
        const sku = catalog.find((c) => c.id === lines[i % 2 && lines.length > 1 ? 1 : 0]!.skuId)!;
        const res = await tx.execute(sql`select nextval('inventory.pallet_number') as n`) as unknown as { rows: { n: string }[] };
        const n = Number(res.rows[0]!.n);
        const row = { id: `PAL-${n}`, siteId: null, skuId: sku.id, units: sku.unitsPerPallet, weightKg: Math.round(sku.unitsPerPallet * sku.unitKg), lot: `L${s.id.slice(-4)}-${i + 1}`, status: 'in_transit' as const, location: 'On the truck', shipmentId: s.id };
        await tx.insert(pallets).values(row);
        chosen.push(row);
      }
    }
    chosen = chosen.slice(0, s.pallets);
    for (const c of chosen) await changed(tx, 'pallet', await this.get(c.id, tx));
    await emit(tx, 'shipment.allocated.v1', { shipmentId: s.id, truckId: s.truckId, pallets: chosen.length, weightKg: chosen.reduce((n, c) => n + c.weightKg, 0) });
  }

  private async complete(tx: Tx, task: TaskDto) {
    const at = this.clock.now();
    const before = await this.get(task.palletId, tx);
    const move = async (delta: number) => { await tx.insert(movements).values({ palletId: task.palletId, siteId: task.siteId, delta, at, source: { from: task.from, to: task.to } }); };
    if (task.kind === 'load') {
      await this.update(tx, task.palletId, { status: 'shipped', siteId: null, slot: null, location: `On ${task.truckId}` });
      await move(-1);
    } else if (task.kind === 'unload') {
      // A transfer can bring a product this site has not held before.
      await tx.insert(stockRules).values({ siteId: task.siteId, skuId: before.skuId, minPallets: 0 }).onConflictDoNothing();
      await this.update(tx, task.palletId, { status: 'stored', siteId: task.siteId, receivedAt: at, shipmentId: null, location: rackFor(numberOf(task.palletId)) });
      await move(1);
    } else if (task.to.type === 'slot') {
      await this.update(tx, task.palletId, { status: 'staged', location: `Yard slot S${task.to.slot + 1}` });
    } else {
      await this.update(tx, task.palletId, { status: 'stored', slot: null, location: rackFor(numberOf(task.palletId)) });
    }
    if (task.kind !== 'move') {
      const line = (await this.stock(tx, task.siteId)).find((l) => l.skuId === before.skuId);
      if (line) {
        await changed(tx, 'stock', line);
        await emit(tx, 'stock.level.v1', { line });
      }
    }
  }

  async requestMove(tx: Tx, id: string, to: 'storage' | number, expectedVersion: number) {
    const pallet = await this.get(id, tx);
    assertVersion(pallet, expectedVersion);
    if (!pallet.siteId || (pallet.status !== 'stored' && pallet.status !== 'staged')) throw conflict('Only pallets that are stored or staged can be moved');
    if (to === 'storage' ? pallet.status === 'stored' : pallet.slot === to) throw conflict('The pallet is already there');
    if (to !== 'storage') {
      const [taken] = await tx.select({ id: pallets.id }).from(pallets).where(and(eq(pallets.siteId, pallet.siteId), eq(pallets.slot, to)));
      if (taken) throw conflict(`Yard slot S${to + 1} is taken by ${taken.id}`);
    }
    const layout = siteLayout(pallet.siteId);
    const door: Spot = { type: 'door', dockId: dockId(layout.id, layout.docks - 1) };
    const from: Spot = pallet.slot === null ? door : { type: 'slot', slot: pallet.slot };
    const dest: Spot = to === 'storage' ? door : { type: 'slot', slot: to };
    // The target slot is taken now, so nobody else can be sent there.
    const saved = await this.update(tx, id, { status: 'moving', slot: to === 'storage' ? null : to, location: 'Waiting for a forklift' });
    await emit(tx, 'pallet.move_requested.v1', { task: { siteId: pallet.siteId, palletId: id, from, to: dest, look: pallet.look } });
    return saved;
  }

  async stock(tx: Tx = this.database.db, siteId?: string): Promise<StockLineDto[]> {
    const rows = await tx.select({
      siteId: stockRules.siteId, skuId: stockRules.skuId, sku: skus.name, category: skus.category, look: skus.look, minPallets: stockRules.minPallets,
      pallets: sql<number>`count(${pallets.id})::int`, units: sql<number>`coalesce(sum(${pallets.units}), 0)::int`,
    }).from(stockRules).innerJoin(skus, eq(skus.id, stockRules.skuId))
      .leftJoin(pallets, and(eq(pallets.siteId, stockRules.siteId), eq(pallets.skuId, stockRules.skuId), inArray(pallets.status, [...ON_HAND])))
      .where(siteId ? eq(stockRules.siteId, siteId) : undefined)
      .groupBy(stockRules.siteId, stockRules.skuId, skus.name, skus.category, skus.look, stockRules.minPallets).orderBy(stockRules.siteId, skus.name);
    return rows.map((r) => ({ ...r, status: r.pallets === 0 && r.minPallets > 0 ? 'out' : r.pallets < r.minPallets ? 'low' : 'in_stock' }));
  }
  async onHand(siteId: string) {
    const db = this.database.db;
    const [count] = await db.select({ n: sql<number>`count(*)::int` }).from(pallets).where(and(eq(pallets.siteId, siteId), inArray(pallets.status, [...ON_HAND])));
    const since = new Date(this.clock.ms() - 864e5).toISOString();
    const [delta] = await db.select({ n: sql<number>`coalesce(sum(${movements.delta}), 0)::int` }).from(movements).where(and(eq(movements.siteId, siteId), gte(movements.at, since)));
    return { pallets: count?.n ?? 0, delta: delta?.n ?? 0 };
  }
  async search(q: string, siteId?: string, limit = 12) {
    const like = `%${q}%`;
    return (await this.rows(this.database.db)
      .where(and(siteId ? eq(pallets.siteId, siteId) : isNotNull(pallets.siteId), or(ilike(pallets.id, like), ilike(skus.name, like), ilike(pallets.lot, like))))
      .orderBy(sql`${pallets.slot} is null`, asc(pallets.id)).limit(limit)).map(InventoryService.dto);
  }
}

@ApiTags('inventory')
@Controller('api/v1')
class InventoryController {
  constructor(@Inject(InventoryService) private readonly service: InventoryService, @Inject(Commands) private readonly commands: Commands) {}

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

@Module({ controllers: [InventoryController], providers: [InventoryService], exports: [InventoryService] })
export class InventoryModule {}
export { seedInventory } from './seed.js';
