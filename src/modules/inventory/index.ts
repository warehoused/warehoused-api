import { Controller, Get, Inject, Injectable, Module, Param, Post, HttpCode, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { and, asc, count, desc, eq, gt, gte, ilike, inArray, isNotNull, isNull, lt, lte, ne, notInArray, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  AREA_INFO, InteriorDto, MIXED, MovementDto, MovePalletBody, PalletDto, parsePlace, placeName, PutawayBody, siteLayout, SkuDto, StockLineDto, Suggestion, yardId,
  type Area, type CaseLine, type HoldReason, type ShipmentDto, type Speed, type Spot, type TaskDto, type TaskStop, type Traits, type UserDto,
} from '@warehoused/contracts';
import { Clock } from '../../platform/clock.js';
import { Commands } from '../../platform/commands.js';
import { DB, type Database, type Tx } from '../../platform/db.js';
import { assertVersion, conflict, DomainError, notFound } from '../../platform/errors.js';
import { changed, emit, EventBus, type DomainEvents } from '../../platform/events.js';
import { assertSite, canSee, CurrentUser, IdempotencyKey, Route, ZodBody } from '../../platform/http.js';
import { StorageModule, StorageService } from '../storage/index.js';
import { ledger, pallets, skus, stockRules } from './schema.js';

const ON_HAND = ['received', 'stored', 'reserved', 'ready', 'staged', 'moving', 'picking'] as const;
/** Yard days between counts of the same position. Fast movers go wrong more often. */
const COUNT_DAYS: Record<Speed, number> = { fast: 5, medium: 10, slow: 20 };
/** Every this many large orders also asks for goods from another area. */
const ACROSS_EVERY = 5;
/** Products on a mixed pallet. With half of an order's pallets mixed, four of five order lines are loose cases. */
const LINES = 4;
const DAY = 864e5;
/** Part of every area that is kept free, so that a pallet still finds a position that suits it. */
const SPARE = 0.04;
/** How many times over a line meets its minimum. */
const cover = (l: StockLineDto) => l.pallets / Math.max(l.minPallets, 1);
const numberOf = (id: string) => Number(id.slice(4));
type Ledger = typeof ledger.$inferInsert;
/** What expires first leaves first, then what arrived first. */
const FIRST_OUT = [sql`${pallets.expiresAt} asc nulls last`, asc(pallets.receivedAt), asc(pallets.id)];
/** Share of a full pallet below which a pick face is refilled. */
const REFILL_BELOW = 0.4;
const outside = (aisles: string[]) => aisles.map((a) => sql`${pallets.placeId} not like ${`${a}%`}`);

@Injectable()
export class InventoryService {
  constructor(@Inject(DB) private readonly database: Database, @Inject(Clock) private readonly clock: Clock, @Inject(StorageService) private readonly storage: StorageService, @Inject(EventBus) bus: EventBus) {
    bus.on('shipment.created.v1', 'inventory.allocate', ({ shipment }, tx) => this.allocate(tx, shipment));
    bus.on('task.completed.v1', 'inventory.task', (done, tx) => this.complete(tx, done));
    bus.on('storage.faces.v1', 'inventory.faces', ({ siteId }, tx) => this.setFaces(tx, siteId));
  }

  private rows(tx: Tx) {
    return tx.select({ p: pallets, sku: skus.name, category: skus.category, look: skus.look, area: skus.area, speed: skus.speed }).from(pallets).innerJoin(skus, eq(skus.id, pallets.skuId)).$dynamic();
  }
  private static dto = ({ p, ...sku }: { p: typeof pallets.$inferSelect; sku: string; category: string; look: string; area: string; speed: string }) => PalletDto.parse({ ...p, ...sku, area: p.area ?? sku.area });

  async get(id: string, tx: Tx = this.database.db) {
    const [row] = await this.rows(tx).where(eq(pallets.id, id));
    if (!row) throw notFound('Pallet', id);
    return InventoryService.dto(row);
  }
  async forShipment(tx: Tx, shipmentId: string) {
    return (await this.rows(tx).where(eq(pallets.shipmentId, shipmentId)).orderBy(asc(pallets.id))).map(InventoryService.dto);
  }
  /** What is known about goods that may not stand near each other. */
  private async traits(tx: Tx) { return new Map((await tx.select({ id: skus.id, allergens: skus.allergens, odour: skus.odour }).from(skus)).map((s): [string, Traits] => [s.id, s])); }
  /** Rack positions for a pallet, best first. */
  async positions(tx: Tx, p: PalletDto, busy?: ReadonlyMap<string, number>) {
    const traits = await this.traits(tx);
    return this.storage.suggest(tx, p.siteId!, { ...p, ...traits.get(p.skuId)! }, p.placeId, traits, busy);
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
    return (await this.rows(this.database.db).where(or(inArray(pallets.status, ['received', 'packing', 'ready', 'staged', 'moving', 'blocked', 'quarantine']), open))).map(InventoryService.dto);
  }
  async skus(tx: Tx = this.database.db) { return (await tx.select().from(skus).orderBy(asc(skus.name))).map((s) => SkuDto.parse({ ...s, caseKg: s.unitKg })); }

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
    const space = new Map((await this.storage.space(tx, siteId)).map((s) => [s.area, s.free - Math.max(3, Math.ceil(s.total * SPARE))]));
    const coming = await tx.select({ area: skus.area, n: count() }).from(pallets).innerJoin(skus, eq(skus.id, pallets.skuId)).where(eq(pallets.boundFor, siteId)).groupBy(skus.area);
    return (area: Area) => (space.get(area) ?? 0) - (coming.find((c) => c.area === area)?.n ?? 0);
  }
  private async allocate(tx: Tx, s: ShipmentDto) {
    let chosen: { id: string; weightKg: number }[] = [];
    const mixed = s.originSiteId && !s.destSiteId ? await this.mixedPallets(tx, s) : [];
    const full = s.pallets - mixed.length, area = siteLayout((s.originSiteId ?? s.destSiteId)!).halls.find((h) => h.code === s.hall)!.area;
    const room = s.destSiteId ? await this.room(tx, s.destSiteId) : null;
    const fits = (l: StockLineDto) => l.area === area && (!room || room(l.area) >= s.pallets);
    if (s.originSiteId) {
      // Ship what this site holds most of, relative to its minimum, if the other end can store it.
      const closed = await this.storage.closedAisles(tx, s.originSiteId);
      const life = await this.shelfLife(tx), lines = (await this.stock(tx, s.originSiteId)).filter(fits).sort((a, b) => cover(b) - cover(a));
      const mix = lines.slice(0, 5).filter((_, i) => (numberOf(s.id) + i) % 2 === 0).slice(0, 2);
      for (const [i, line] of mix.entries()) {
        const want = i === mix.length - 1 ? full - chosen.length : Math.ceil(full / 2);
        chosen.push(...await tx.select({ id: pallets.id, weightKg: pallets.weightKg }).from(pallets)
          .where(and(eq(pallets.siteId, s.originSiteId), eq(pallets.skuId, line.skuId), this.usable(closed, life.get(line.skuId)!), eq(pallets.units, sql`(select units_per_pallet from inventory.skus k where k.id = ${line.skuId})`)))
          .orderBy(...FIRST_OUT).limit(want));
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
          id: `PAL-${res.rows[0]!.n}`, siteId: null, skuId: sku.id, units: sku.unitsPerPallet, weightKg: Math.round(sku.unitsPerPallet * sku.unitKg), lot: `L${s.id.slice(-4)}-${sku.id === lines[0]!.skuId ? 'A' : 'B'}`, expiresAt: sku.shelfDays === null ? null : new Date(this.clock.ms() + sku.shelfDays * DAY).toISOString(),
          status: 'in_transit' as const, location: 'On the truck', shipmentId: s.id, boundFor: s.destSiteId,
        };
        await tx.insert(pallets).values(row);
        chosen.push(row);
      }
    }
    chosen = chosen.slice(0, full);
    for (const m of mixed) {
      await emit(tx, 'task.requested.v1', { task: { siteId: s.originSiteId!, kind: 'case', palletId: m.id, shipmentId: s.id, from: { type: 'place', placeId: m.start }, to: null, look: 'carton', units: m.units }, more: true });
      await changed(tx, 'pallet', await this.get(m.id, tx));
    }
    if (mixed.length) await emit(tx, 'work.ready.v1', { siteId: s.originSiteId! });
    for (const c of chosen) {
      const p = await this.get(c.id, tx);
      await changed(tx, 'pallet', p);
      if (s.originSiteId) await emit(tx, 'task.requested.v1', { task: { siteId: s.originSiteId, kind: 'pick', palletId: p.id, shipmentId: s.id, from: { type: 'place', placeId: p.placeId! }, to: null, look: p.look, units: p.units } });
    }
    await emit(tx, 'shipment.allocated.v1', { shipmentId: s.id, truckId: s.truckId, pallets: chosen.length + mixed.length, weightKg: [...chosen, ...mixed].reduce((n, c) => n + c.weightKg, 0) });
  }

  // ---------------------------------------------------------- physical work
  /** Called when equipment sets off with a task, so nobody else can plan with the pallet. */
  async setMoving(tx: Tx, id: string) {
    const p = await this.get(id, tx);
    // A blocked pallet stays blocked while it is carried, so it is never counted as stock.
    return p.status === 'blocked' ? p : this.update(tx, id, { status: 'moving' });
  }

  private async complete(tx: Tx, { task, actor, missing }: DomainEvents['task.completed.v1']) {
    if (task.kind === 'check' || task.kind === 'count') return;
    if (task.kind === 'case') return this.casesPicked(tx, task, actor);
    if (task.kind === 'wrap') return this.wrapped(tx, task.palletId);
    const at = this.clock.now(), p = await this.get(task.palletId, tx), target = task.to?.type === 'place' ? task.to.placeId : null, from = p.placeId ?? '';
    if (missing) {
      await this.storage.release(tx, p.id);
      await this.update(tx, p.id, { status: 'missing', shipmentId: null, boundFor: null, location: 'Not on the truck' });
      return;
    }
    if (target) await this.storage.arrive(tx, target, p.id); else await this.storage.leave(tx, p.id);
    const stand = target && { placeId: target, location: placeName(target) };
    const next = (kind: 'move' | 'putaway' | 'quarantine', to: string | null) => emit(tx, 'task.requested.v1', { task: { siteId: task.siteId, kind, palletId: p.id, from: { type: 'place', placeId: target! }, to: to ? { type: 'place', placeId: to } : null, look: p.look, units: p.units } });
    if (task.kind === 'unload') {
      // A transfer can bring a product this site has not held before.
      await tx.insert(stockRules).values({ siteId: task.siteId, skuId: p.skuId, minPallets: 0 }).onConflictDoNothing();
      const now = await this.update(tx, p.id, { status: 'received', siteId: task.siteId, receivedAt: at, shipmentId: null, ...stand });
      await this.record(tx, now, task.siteId, { kind: 'receive', from: task.truckId ?? '', to: target!, pallets: 1, reason: 'Unloaded', actor });
    } else if (task.kind === 'load') {
      await this.record(tx, await this.update(tx, p.id, { status: 'shipped', siteId: null, placeId: null, location: `On ${task.truckId}` }), task.siteId, { kind: 'ship', from, to: task.truckId ?? '', pallets: p.contents ? 0 : -1, reason: 'Loaded', actor });
    } else if (task.kind === 'putaway') {
      await this.record(tx, await this.update(tx, p.id, { status: 'stored', boundFor: null, slot: null, ...stand }), task.siteId, { kind: 'putaway', from, to: target!, reason: 'Put away', actor });
    } else if (task.kind === 'quarantine') {
      // Goods blocked in storage left the stock at that moment. Goods damaged on arrival leave it now.
      const hold = p.hold ?? { reason: 'damaged' as const, note: 'Arrived damaged', since: at };
      await this.record(tx, await this.update(tx, p.id, { status: 'quarantine', boundFor: null, slot: null, hold, ...stand }), task.siteId, { kind: 'quarantine', from, to: target!, pallets: p.hold ? 0 : -1, reason: hold.note || 'Damaged', actor });
      await emit(tx, 'face.changed.v1', { siteId: task.siteId, skuId: p.skuId, urgent: false });
    } else if (task.kind === 'replenish') {
      await this.record(tx, await this.update(tx, p.id, { status: 'picking', ...stand }), task.siteId, { kind: 'replenish', from, to: target!, reason: 'Refilled the pick face', actor });
      await emit(tx, 'work.ready.v1', { siteId: task.siteId });
      await emit(tx, 'face.low.v1', { siteId: task.siteId, skuId: p.skuId, sku: p.sku, low: false });
    } else if (task.kind === 'pick') {
      await this.record(tx, await this.update(tx, p.id, { status: p.shipmentId ? 'ready' : 'moving', ...stand }), task.siteId, { kind: 'pick', from, to: target!, reason: p.shipmentId ? `Picked for ${p.shipmentId}` : 'On its way to the yard', actor });
      if (!p.shipmentId) await next('move', yardId(task.siteId, p.slot!));
      else if ((await this.forShipment(tx, p.shipmentId)).every((x) => x.status === 'ready')) await emit(tx, 'shipment.staged.v1', { shipmentId: p.shipmentId });
    } else {
      const yard = parsePlace(target!).kind === 'yard';
      await this.record(tx, await this.update(tx, p.id, { status: p.hold ? 'blocked' : yard ? 'staged' : 'moving', ...stand }), task.siteId, { kind: 'move', from, to: target!, reason: yard ? 'Moved to the yard' : 'Brought in from the yard', actor });
      if (!yard) await next(p.hold ? 'quarantine' : 'putaway', null);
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
    if (p.hold?.reason === 'expired') throw conflict(`${id} has expired and can only be written off`);
    const saved = await this.update(tx, id, { status: 'received', hold: null });
    await this.record(tx, saved, siteId, { kind: 'release', from: p.placeId!, to: p.placeId!, pallets: 1, reason: 'Released from quarantine', actor });
    await emit(tx, 'task.requested.v1', { task: { siteId, kind: 'putaway', palletId: id, from: { type: 'place', placeId: p.placeId! }, to: null, look: p.look, units: p.units } });
    await emit(tx, 'hold.resolved.v1', { palletId: id, siteId, action: 'released' });
    return saved;
  }
  async sendBack(tx: Tx, id: string, reason: string, actor: string) {
    const p = await this.get(id, tx);
    if (p.status !== 'quarantine') throw conflict(`${id} is not in quarantine`);
    if (p.hold?.reason === 'expired') throw conflict(`${id} has expired and can only be written off`);
    return this.discard(tx, p, 'returned', reason, actor);
  }
  /** Ends the life of a quarantined pallet that is worth nothing any more. */
  async writeOff(tx: Tx, id: string, reason: string, actor: string) {
    const p = await this.get(id, tx);
    if (p.status !== 'quarantine') throw conflict(`${id} is not in quarantine`);
    return this.discard(tx, p, 'written_off', reason, actor);
  }
  private async discard(tx: Tx, p: PalletDto, action: 'returned' | 'written_off', reason: string, actor: string) {
    const siteId = p.siteId!, back = action === 'returned';
    await this.storage.leave(tx, p.id);
    const saved = await this.update(tx, p.id, { status: action, siteId: null, placeId: null, location: back ? 'Returned to the supplier' : 'Written off' });
    await this.record(tx, saved, siteId, { kind: back ? 'return' : 'write_off', from: p.placeId!, to: back ? 'Supplier' : 'Waste', reason, actor });
    await emit(tx, 'hold.resolved.v1', { palletId: p.id, siteId, action });
    // A quarantine spot is free again.
    await emit(tx, 'work.ready.v1', { siteId });
    return saved;
  }

  // ---------------------------------------------------------- stock control
  /** Takes a pallet out of the available stock at once, and sends it to quarantine. */
  async block(tx: Tx, id: string, reason: HoldReason, note: string, actor: string, expectedVersion?: number) {
    const p = await this.get(id, tx), siteId = p.siteId;
    if (expectedVersion !== undefined) assertVersion(p, expectedVersion);
    if (!siteId || !p.placeId || !['stored', 'picking', 'staged'].includes(p.status)) throw conflict(`${id} is being worked on. Report it once it stands still`);
    if (await this.busy(tx, p)) throw conflict(`${id} is being ${p.counting ? 'counted' : 'picked from'}. Report it in a moment`);
    const saved = await this.update(tx, id, { status: 'blocked', slot: null, hold: { reason, note, since: this.clock.now() } });
    await this.record(tx, saved, siteId, { kind: 'block', from: p.placeId, to: p.placeId, pallets: -1, reason: note || (reason === 'expired' ? 'Expired' : 'Damaged'), actor });
    await emit(tx, 'task.requested.v1', { task: { siteId, kind: p.status === 'staged' ? 'move' : 'quarantine', palletId: id, from: { type: 'place', placeId: p.placeId }, to: null, look: p.look, units: p.units } });
    return saved;
  }
  private async busy(tx: Tx, p: PalletDto) {
    const [row] = await tx.select({ n: pallets.promised }).from(pallets).where(eq(pallets.id, p.id));
    return p.counting || !!row?.n;
  }
  /** Expired pallets that stand still. Those on the move are caught once they stop. */
  async expired(tx: Tx) {
    return tx.select({ id: pallets.id, siteId: pallets.siteId, lot: pallets.lot }).from(pallets)
      .where(and(inArray(pallets.status, ['stored', 'picking', 'staged']), lte(pallets.expiresAt, this.clock.now()), eq(pallets.counting, false), eq(pallets.promised, 0))).limit(50);
  }
  async expiredHolds(tx: Tx, siteId: string) {
    const [row] = await tx.select({ n: count() }).from(pallets).where(and(eq(pallets.siteId, siteId), inArray(pallets.status, ['blocked', 'quarantine']), sql`${pallets.hold}->>'reason' = 'expired'`));
    return row!.n;
  }
  /** Keeps everyone else away from a pallet while it is counted. */
  async lock(tx: Tx, id: string) {
    const p = await this.get(id, tx);
    if (!['stored', 'picking'].includes(p.status)) throw conflict(`${id} is being moved. Count it once it stands still`);
    if (await this.busy(tx, p)) throw conflict(`${id} is already being ${p.counting ? 'counted' : 'picked from'}`);
    return this.update(tx, id, { counting: true });
  }
  async unlock(tx: Tx, id: string) {
    const countedAt = this.clock.now();
    await this.storage.dates(tx, id, { countedAt });
    await this.update(tx, id, { counting: false, countedAt });
    await emit(tx, 'work.ready.v1', { siteId: (await this.get(id, tx)).siteId! });
  }
  /** Corrects a counted pallet. When nothing was there, the pallet is gone and its position free. */
  async settle(tx: Tx, id: string, units: number, reason: string, actor: string) {
    if (units > 0) return this.adjust(tx, id, units, reason, actor);
    const p = await this.get(id, tx), siteId = p.siteId!;
    await this.storage.leave(tx, id);
    const saved = await this.update(tx, id, { status: 'missing', siteId: null, placeId: null, counting: false, location: 'Not found when counted' });
    await this.record(tx, { ...saved, units: p.units }, siteId, { kind: 'adjust', from: p.placeId!, to: 'Missing', pallets: -1, reason, actor });
    await emit(tx, 'face.changed.v1', { siteId, skuId: p.skuId, urgent: false });
    return saved;
  }
  /** The position whose last count is longest overdue, for how fast its product moves. */
  async dueForCount(tx: Tx, siteId: string) {
    const closed = await this.storage.closedAisles(tx, siteId), now = this.clock.now();
    const days = sql`case ${skus.speed} when 'fast' then ${COUNT_DAYS.fast}::int when 'medium' then ${COUNT_DAYS.medium}::int else ${COUNT_DAYS.slow}::int end`;
    const ratio = sql<number>`extract(epoch from ${now}::timestamptz - coalesce(${pallets.countedAt}, ${pallets.receivedAt})) / 86400 / ${days}`;
    const [row] = await tx.select({ id: pallets.id }).from(pallets).innerJoin(skus, eq(skus.id, pallets.skuId))
      .where(and(eq(pallets.siteId, siteId), inArray(pallets.status, ['stored', 'picking']), eq(pallets.counting, false), eq(pallets.promised, 0), ...outside(closed), sql`${ratio} >= 1`)).orderBy(sql`${ratio} desc`, asc(pallets.id)).limit(1);
    return row?.id ?? null;
  }
  /** A stored pallet for the demo incidents, a different one each time. */
  async anyStored(tx: Tx, siteId: string) {
    const [row] = await tx.select({ id: pallets.id }).from(pallets).where(and(eq(pallets.siteId, siteId), eq(pallets.status, 'stored'), eq(pallets.counting, false), gt(pallets.units, 20))).orderBy(sql`md5(${pallets.id} || ${this.clock.now()}::text)`).limit(1);
    if (!row) throw conflict('No stored pallet is free here right now');
    return this.get(row.id, tx);
  }
  /** Moves the date of one lot to now, as if a supplier had recalled it. */
  async expireLot(tx: Tx, siteId: string) {
    const [lot] = await tx.select({ lot: pallets.lot, skuId: pallets.skuId, n: count() }).from(pallets).where(and(eq(pallets.siteId, siteId), eq(pallets.status, 'stored'), eq(pallets.counting, false), isNotNull(pallets.expiresAt)))
      .groupBy(pallets.lot, pallets.skuId).orderBy(desc(count()), asc(pallets.lot)).limit(1);
    if (!lot) throw conflict('Nothing here has an expiry date');
    const expiresAt = this.clock.now(), rows = await tx.update(pallets).set({ expiresAt }).where(and(eq(pallets.siteId, siteId), eq(pallets.lot, lot.lot), eq(pallets.skuId, lot.skuId), inArray(pallets.status, ['stored', 'picking']))).returning({ id: pallets.id });
    for (const r of rows) await this.storage.dates(tx, r.id, { expiresAt });
    return { lot: lot.lot, palletId: rows[0]!.id };
  }

  // ---------------------------------------------------------- loose cases
  private async shelfLife(tx: Tx) { return new Map((await tx.select().from(skus)).map((s) => [s.id, s.minDays])); }
  /** Pallets that may be planned: standing in an open aisle, not being counted, and fresh enough to sell. */
  private usable(closed: string[], minDays: number, status: PalletDto['status'] = 'stored') {
    const until = new Date(this.clock.ms() + minDays * DAY).toISOString();
    return and(eq(pallets.status, status), eq(pallets.counting, false), or(isNull(pallets.expiresAt), gt(pallets.expiresAt, until)), ...outside(closed));
  }
  /** Starts the mixed pallets of an order: half of its pallets, each with a few cases of several products. */
  private async mixedPallets(tx: Tx, s: ShipmentDto) {
    const siteId = s.originSiteId!, site = siteLayout(siteId), n = numberOf(s.id), own = site.halls.find((h) => h.code === s.hall)!, catalog = (await tx.select().from(skus)).filter((x) => x.id !== MIXED);
    const names = new Map(catalog.map((x) => [x.id, x])), faces = (await this.storage.faces(tx, siteId)).filter((f) => names.has(f.face!)), out: { id: string; units: number; weightKg: number; start: string }[] = [];
    for (let k = 0; k < Math.ceil(s.pallets / 2); k++) {
      // Some large orders want goods from another area. Those go on a pallet of their own.
      const other = k === 1 && n % ACROSS_EVERY === 0 ? site.halls[(site.halls.indexOf(own) + 1 + (n % 2)) % site.halls.length]! : own, hall = other.area === own.area ? own : other;
      const products = [...new Set(faces.filter((f) => names.get(f.face!)!.area === hall.area).map((f) => f.face!))].sort();
      if (products.length < 2) continue;
      const start = n * 7 + k * 11, lines = Array.from({ length: Math.min(products.length, LINES - 1 + ((n + k) % 3)) }, (_, i): CaseLine => {
        const sku = names.get(products[(start + i * (1 + (n % 3) * 2)) % products.length]!)!;
        return { skuId: sku.id, sku: sku.name, units: Math.max(1, Math.round(sku.unitsPerPallet * (0.04 + 0.03 * ((n + i + k) % 4)))), lot: null };
      }).filter((l, i, all) => all.findIndex((x) => x.skuId === l.skuId) === i);
      const res = await tx.execute(sql`select nextval('inventory.pallet_number') as n`) as unknown as { rows: { n: string }[] };
      const id = `PAL-${res.rows[0]!.n}`, units = lines.reduce((t, l) => t + l.units, 0), weightKg = Math.round(lines.reduce((t, l) => t + l.units * names.get(l.skuId)!.unitKg, 0));
      await tx.insert(pallets).values({ id, siteId, skuId: MIXED, area: hall.area, units, weightKg, lot: s.id, status: 'reserved', location: 'Waiting to be picked', shipmentId: s.id, contents: lines });
      out.push({ id, units, weightKg, start: faces.find((f) => f.face === lines[0]!.skuId)!.id });
    }
    return out;
  }
  /** Decides which pick faces the cases come from. Null while a face has to be refilled first. */
  async planCases(tx: Tx, pallet: PalletDto): Promise<TaskStop[] | null> {
    const siteId = pallet.siteId!, stops: TaskStop[] = [], closed = await this.storage.closedAisles(tx, siteId), life = await this.shelfLife(tx), faces = await this.storage.faces(tx, siteId);
    let wait = false;
    for (const line of pallet.contents ?? []) {
      const open = await tx.select({ id: pallets.id, placeId: pallets.placeId, left: sql<number>`${pallets.units} - ${pallets.promised}` }).from(pallets)
        .where(and(eq(pallets.siteId, siteId), eq(pallets.skuId, line.skuId), this.usable(closed, life.get(line.skuId)!, 'picking'))).orderBy(...FIRST_OUT);
      let need = line.units;
      for (const p of open) {
        const take = Math.min(need, p.left);
        if (take > 0) { stops.push({ placeId: p.placeId!, palletId: p.id, skuId: line.skuId, units: take }); need -= take; }
      }
      const mine = faces.filter((f) => f.face === line.skuId);
      if (need > 0 && (mine.some((f) => f.status === 'reserved') || (mine.some((f) => f.status === 'free') && await this.reserveStock(tx, siteId, line.skuId)))) {
        wait = true;
        await emit(tx, 'face.changed.v1', { siteId, skuId: line.skuId, urgent: true });
      }
    }
    // With nothing left to refill from, the customer gets what there is.
    if (wait) return null;
    for (const s of stops) await tx.update(pallets).set({ promised: sql`${pallets.promised} + ${s.units}` }).where(eq(pallets.id, s.palletId));
    return stops.sort((a, b) => a.placeId.localeCompare(b.placeId));
  }
  private async casesPicked(tx: Tx, task: TaskDto, actor: string) {
    const lines: CaseLine[] = [], target = (task.to as { placeId: string }).placeId;
    let weightKg = 0;
    for (const s of task.stops ?? []) {
      const p = await this.get(s.palletId, tx), units = p.units - s.units, kg = p.weightKg / p.units, from = p.placeId!;
      lines.push({ skuId: s.skuId, sku: p.sku, units: s.units, lot: p.lot });
      weightKg += kg * s.units;
      if (!units) await this.storage.leave(tx, p.id);
      await tx.update(pallets).set({ promised: sql`${pallets.promised} - ${s.units}` }).where(eq(pallets.id, p.id));
      const saved = await this.update(tx, p.id, { units, weightKg: Math.round(kg * units), ...(!units && { status: 'used', placeId: null, location: 'All cases picked' }) });
      await this.record(tx, saved, task.siteId, { kind: 'case', from, to: task.palletId, units: s.units, pallets: units ? 0 : -1, unitDelta: -s.units, reason: `Cases for ${task.shipmentId}`, actor });
      await emit(tx, 'face.changed.v1', { siteId: task.siteId, skuId: s.skuId, urgent: false });
    }
    await this.storage.arrive(tx, target, task.palletId);
    const done = await this.update(tx, task.palletId, { status: 'packing', contents: lines, units: lines.reduce((n, l) => n + l.units, 0), weightKg: Math.round(weightKg), placeId: target, location: `${placeName(target)}, waiting to be wrapped` });
    await this.record(tx, done, task.siteId, { kind: 'pick', from: 'Pick faces', to: target, reason: `Picked for ${task.shipmentId}`, actor });
    await emit(tx, 'task.requested.v1', { task: { siteId: task.siteId, kind: 'wrap', palletId: task.palletId, shipmentId: task.shipmentId!, from: task.to!, to: null, look: task.look, units: done.units } });
  }
  private async wrapped(tx: Tx, id: string) {
    const p = await this.get(id, tx);
    await this.update(tx, id, { status: 'ready', location: placeName(p.placeId!) });
    if ((await this.forShipment(tx, p.shipmentId!)).every((x) => x.status === 'ready')) await emit(tx, 'shipment.staged.v1', { shipmentId: p.shipmentId! });
  }
  private async reserveStock(tx: Tx, siteId: string, skuId: string) {
    const life = await this.shelfLife(tx);
    const [row] = await tx.select({ id: pallets.id }).from(pallets).where(and(eq(pallets.siteId, siteId), eq(pallets.skuId, skuId), this.usable(await this.storage.closedAisles(tx, siteId), life.get(skuId)!))).orderBy(...FIRST_OUT).limit(1);
    return row?.id ?? null;
  }
  /** Sends a pallet to a pick face that has room and is running low. */
  async refill(tx: Tx, siteId: string, skuId: string, urgent: boolean) {
    const faces = (await this.storage.faces(tx, siteId)).filter((f) => f.face === skuId), free = faces.find((f) => f.status === 'free');
    if (!free || faces.some((f) => f.status === 'reserved')) return;
    const [sku] = await tx.select().from(skus).where(eq(skus.id, skuId));
    const [open] = await tx.select({ n: sql<number>`coalesce(sum(${pallets.units}), 0)::int` }).from(pallets).where(and(eq(pallets.siteId, siteId), eq(pallets.skuId, skuId), eq(pallets.status, 'picking')));
    if (!urgent && open!.n >= sku!.unitsPerPallet * Math.max(REFILL_BELOW, faces.length - 1 - (1 - REFILL_BELOW))) return;
    const id = await this.reserveStock(tx, siteId, skuId);
    if (!id) return emit(tx, 'face.low.v1', { siteId, skuId, sku: sku!.name, low: true });
    const p = await this.get(id, tx);
    await this.storage.reserve(tx, free.id, p);
    await this.update(tx, id, { status: 'moving', location: `${placeName(p.placeId!)}, going to the pick face` });
    await emit(tx, 'task.requested.v1', { task: { siteId, kind: 'replenish', palletId: id, from: { type: 'place', placeId: p.placeId! }, to: { type: 'place', placeId: free.id }, look: p.look, units: p.units, ...(urgent && { priority: 1 }) } });
  }
  /** Follows a change to the pick aisles: opened pallets elsewhere become normal stock, new faces get products. */
  private async setFaces(tx: Tx, siteId: string) {
    const goods = await tx.select({ skuId: skus.id, area: skus.area, speed: skus.speed, allergens: skus.allergens, odour: skus.odour, kg: sql<number>`${skus.unitKg} * ${skus.unitsPerPallet}` }).from(stockRules).innerJoin(skus, eq(skus.id, stockRules.skuId)).where(eq(stockRules.siteId, siteId)).orderBy(asc(skus.id));
    await this.storage.assignFaces(tx, siteId, goods, await this.traits(tx));
    const faces = (await this.storage.faces(tx, siteId)).map((f) => f.id);
    const loose = await tx.select({ id: pallets.id }).from(pallets).where(and(eq(pallets.siteId, siteId), eq(pallets.status, 'picking'), faces.length ? notInArray(pallets.placeId, faces) : undefined));
    for (const p of loose) await this.update(tx, p.id, { status: 'stored' });
    for (const g of goods) await emit(tx, 'face.changed.v1', { siteId, skuId: g.skuId, urgent: false });
  }

  // ---------------------------------------------------------- operator moves
  async requestMove(tx: Tx, id: string, to: 'storage' | number, expectedVersion: number) {
    const pallet = await this.get(id, tx);
    assertVersion(pallet, expectedVersion);
    if (!pallet.siteId || (pallet.status !== 'stored' && pallet.status !== 'staged')) throw conflict('Only pallets that are stored or staged can be moved');
    if (pallet.counting) throw conflict(`${id} is being counted. Move it in a moment`);
    if (to === 'storage' ? pallet.status === 'stored' : pallet.slot === to) throw conflict('The pallet is already there');
    if (to !== 'storage' && pallet.area !== 'dry') throw conflict(`${pallet.sku} has to stay in the ${AREA_INFO[pallet.area].name.toLowerCase()} area`);
    // The target slot is taken now, so nobody else can be sent there.
    if (to !== 'storage') await this.storage.reserve(tx, yardId(pallet.siteId, to), pallet);
    const kind = pallet.status === 'stored' ? 'pick' : 'move';
    const dest: Spot | null = kind === 'move' && to !== 'storage' ? { type: 'place', placeId: yardId(pallet.siteId, to) } : null;
    const saved = await this.update(tx, id, { status: 'moving', slot: to === 'storage' ? null : to, location: 'Waiting to be moved' });
    await emit(tx, 'task.requested.v1', { task: { siteId: pallet.siteId, kind, palletId: id, from: { type: 'place', placeId: pallet.placeId! }, to: dest, look: pallet.look, units: pallet.units } });
    return saved;
  }
  async suggestPlaces(tx: Tx, id: string) {
    const p = await this.get(id, tx);
    if (!p.siteId || !['received', 'stored'].includes(p.status)) return [];
    return (await this.positions(tx, p)).slice(0, 5);
  }
  /** Chooses the rack position by hand, for a pallet waiting in a lane or already in the racks. */
  async choosePlace(tx: Tx, id: string, placeId: string, expectedVersion: number) {
    const p = await this.get(id, tx);
    assertVersion(p, expectedVersion);
    if (!p.siteId || !['received', 'stored'].includes(p.status)) throw conflict(`${id} cannot be moved right now`);
    if (p.counting) throw conflict(`${id} is being counted. Move it in a moment`);
    const ok = (await this.positions(tx, p)).some((s) => s.id === placeId);
    if (!ok) throw conflict(`${id} cannot go there: it needs a free position in an open ${AREA_INFO[p.area].name.toLowerCase()} aisle that can carry ${p.weightKg} kg, away from goods it may not stand near`);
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
    const [n] = await db.select({ n: count() }).from(pallets).where(and(eq(pallets.siteId, siteId), ne(pallets.skuId, MIXED), inArray(pallets.status, [...ON_HAND])));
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
