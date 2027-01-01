import { randomUUID } from 'node:crypto';
import { Controller, Get, HttpCode, Inject, Injectable, Module, Param, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { and, asc, eq, inArray, lte, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import { AssignDockBody, DockDto, dockHall, dockId, docksOf, parseDockId, SITE_LAYOUTS, siteLayout, Suggestion, VisitDto, YARD, type UserDto } from '@warehoused/contracts';
import { Clock } from '../../platform/clock.js';
import { Commands } from '../../platform/commands.js';
import { DB, type Database, type Tx } from '../../platform/db.js';
import { DeviceEvents } from '../../platform/device-events.js';
import { assertVersion, conflict, notFound } from '../../platform/errors.js';
import { changed, command, emit, EventBus } from '../../platform/events.js';
import { assertSite, canSee, CurrentUser, IdempotencyKey, Route, ZodBody } from '../../platform/http.js';
import { InventoryModule, InventoryService } from '../inventory/index.js';
import { ShipmentsModule, ShipmentsService } from '../shipments/index.js';
import { docks, visits } from './schema.js';
import { suggestDocks } from './suggest.js';

type Visit = typeof visits.$inferSelect;

/** Gates, docks and the trucks between them. */
@Injectable()
export class YardService {
  constructor(
    @Inject(DB) private readonly database: Database, @Inject(Clock) private readonly clock: Clock, @Inject(ShipmentsService) private readonly shipments: ShipmentsService,
    @Inject(InventoryService) private readonly inventory: InventoryService,
    @Inject(EventBus) bus: EventBus, @Inject(DeviceEvents) devices: DeviceEvents,
  ) {
    devices.handle('gate.arrived', (e, tx) => this.arrive(tx, e.truckId, e.siteId, e.at));
    devices.handle('dock.arrived', async (e, tx) => {
      const visit = await this.visitOf(tx, e.truckId);
      if (visit.state !== 'assigned' || visit.dockId !== e.dockId) throw conflict(`${e.truckId} was not sent to ${e.dockId}`);
      await this.saveDock(tx, e.dockId, { status: 'occupied' });
      const saved = await this.saveVisit(tx, visit.id, { state: 'docked', stageSlot: null });
      await emit(tx, 'visit.docked.v1', { visit: saved });
    });
    devices.handle('dock.departed', async (e, tx) => {
      const visit = await this.visitOf(tx, e.truckId);
      if (visit.state !== 'complete' || visit.dockId !== e.dockId) throw conflict(`${e.truckId} has not been cleared to leave ${e.dockId}`);
      const [dock] = await tx.select().from(docks).where(eq(docks.id, e.dockId));
      if (dock?.truckId !== e.truckId) throw conflict(`${e.truckId} already left ${e.dockId}`);
      await this.saveDock(tx, e.dockId, { status: 'available', truckId: null });
      await this.fill(tx, visit.siteId);
    });
    devices.handle('gate.departed', async (e, tx) => {
      const visit = await this.visitOf(tx, e.truckId);
      if (visit.state !== 'complete' || visit.siteId !== e.siteId) throw conflict(`${e.truckId} has not been cleared to leave ${e.siteId}`);
      await this.saveVisit(tx, visit.id, { state: 'departed' });
    });
    bus.on('task.completed.v1', 'yard.task', async ({ task }, tx) => {
      if ((task.kind !== 'load' && task.kind !== 'unload') || !task.truckId) return;
      const visit = await this.visitOf(tx, task.truckId);
      const saved = await this.saveVisit(tx, visit.id, { done: visit.done + 1 });
      if (saved.done >= saved.total && !visit.held) await this.finish(tx, visit.id);
    });
    bus.on('shipment.hold_changed.v1', 'yard.hold', async ({ shipmentId, held }, tx) => {
      const [visit] = await tx.update(visits).set({ held }).where(and(eq(visits.shipmentId, shipmentId), ne(visits.state, 'departed'))).returning();
      if (!visit || held) return;
      if (visit.state === 'docked' && visit.done >= visit.total) await this.finish(tx, visit.id);
      else if (visit.state === 'queued') await this.fill(tx, visit.siteId);
    });
  }

  // ---------------------------------------------------------- state
  private async saveVisit(tx: Tx, id: string, patch: Partial<Visit>) {
    const [row] = await tx.update(visits).set({ ...patch, version: sql`${visits.version} + 1` }).where(eq(visits.id, id)).returning();
    return this.publish(tx, row!);
  }
  private async publish(tx: Tx, row: Visit) {
    const visit = await changed(tx, 'visit', row);
    const nextSiteId = visit.purpose === 'load' ? (await this.shipments.get(tx, visit.shipmentId)).destSiteId : null;
    await emit(tx, 'visit.changed.v1', { visit, nextSiteId });
    return visit;
  }
  private async saveDock(tx: Tx, id: string, patch: Partial<typeof docks.$inferSelect>) {
    const [row] = await tx.update(docks).set({ ...patch, version: sql`${docks.version} + 1` }).where(eq(docks.id, id)).returning();
    if (!row) throw notFound('Dock', id);
    return changed(tx, 'dock', row);
  }
  private async visitOf(tx: Tx, truckId: string) {
    const [row] = await tx.select().from(visits).where(and(eq(visits.truckId, truckId), ne(visits.state, 'departed')));
    if (!row) throw conflict(`${truckId} is not in any yard`);
    return row;
  }
  private async siteDocks(tx: Tx, siteId: string) {
    return (await tx.select().from(docks).where(eq(docks.siteId, siteId)).orderBy(asc(docks.index))).map((d) => DockDto.parse(d));
  }

  // ---------------------------------------------------------- flow
  private async arrive(tx: Tx, truckId: string, siteId: string, at: string) {
    const shipment = await this.shipments.openForTruck(tx, truckId);
    if (!shipment) throw conflict(`${truckId} has no open shipment`);
    const loading = shipment.originSiteId === siteId && shipment.status === 'picked';
    const unloading = shipment.destSiteId === siteId && shipment.status === 'in_transit';
    if (!loading && !unloading) throw conflict(`${shipment.id} is not expected at ${siteId}`);
    const [row] = await tx.insert(visits).values({
      id: randomUUID(), siteId, truckId, shipmentId: shipment.id, purpose: loading ? 'load' : 'unload', state: 'queued', total: shipment.pallets, held: shipment.held, arrivedAt: at,
    }).returning();
    await this.publish(tx, row!);
    await this.fill(tx, siteId);
  }

  /** Gives free docks to the longest-waiting trucks, then free waiting slots to trucks still at the gate. */
  private async fill(tx: Tx, siteId: string) {
    const queue = await tx.select().from(visits).where(and(eq(visits.siteId, siteId), eq(visits.state, 'queued'))).orderBy(asc(visits.arrivedAt));
    for (const visit of queue.filter((v) => !v.held)) {
      const [best] = suggestDocks(await this.siteDocks(tx, siteId), await this.hallOf(tx, visit), visit.stageSlot, await this.goodsAt(tx, visit));
      if (!best) continue;
      await this.sendToDock(tx, visit, best.id);
    }
    const waiting = await tx.select().from(visits).where(and(eq(visits.siteId, siteId), eq(visits.state, 'queued'))).orderBy(asc(visits.arrivedAt));
    const used = new Set(waiting.map((v) => v.stageSlot));
    for (const visit of waiting.filter((v) => v.stageSlot === null)) {
      // Furthest slot first, so a parked truck never blocks the way to a free one.
      const slot = YARD.stageX.map((_, i) => i).reverse().find((i) => !used.has(i));
      if (slot === undefined) break;
      used.add(slot);
      await this.saveVisit(tx, visit.id, { stageSlot: slot });
      await command(tx, { type: 'truck.stage', truckId: visit.truckId, siteId, slot });
    }
  }
  private async sendToDock(tx: Tx, visit: Visit, target: string) {
    if (visit.dockId) await this.saveDock(tx, visit.dockId, { status: 'available', truckId: null });
    await this.saveDock(tx, target, { status: 'reserved', truckId: visit.truckId });
    const saved = await this.saveVisit(tx, visit.id, { state: 'assigned', dockId: target });
    await command(tx, { type: 'truck.dock', truckId: visit.truckId, siteId: visit.siteId, dockId: target });
    return saved;
  }
  private async finish(tx: Tx, visitId: string) {
    const visit = await this.saveVisit(tx, visitId, { state: 'complete' });
    const nextSiteId = visit.purpose === 'load' ? (await this.shipments.get(tx, visit.shipmentId)).destSiteId : null;
    await command(tx, { type: 'truck.depart', truckId: visit.truckId, siteId: visit.siteId, nextSiteId });
  }

  async assignDock(tx: Tx, truckId: string, target: string, expectedVersion: number) {
    const visit = await this.visitOf(tx, truckId);
    assertVersion(visit, expectedVersion);
    if (visit.state !== 'queued' && visit.state !== 'assigned') throw conflict(`${truckId} is already at its dock, so it cannot be moved`);
    if (visit.dockId === target) throw conflict(`${truckId} is already going to that dock`);
    const dock = (await this.siteDocks(tx, visit.siteId)).find((d) => d.id === target);
    if (!dock) throw notFound('Dock', target);
    const hall = await this.hallOf(tx, visit), site = siteLayout(visit.siteId);
    if (visit.purpose === 'unload' && dockHall(site, parseDockId(target).index).hall.code !== hall) throw conflict(`These are ${site.halls.find((h) => h.code === hall)!.area} goods, which come in through hall ${hall}`);
    if (dock.status !== 'available') throw conflict(`${dock.name} is ${dock.status}${dock.truckId ? ` by ${dock.truckId}` : ''}`);
    const saved = await this.sendToDock(tx, visit, target);
    await this.fill(tx, visit.siteId);
    return saved;
  }

  async block(tx: Tx, siteId: string, minutes: number) {
    const dock = (await this.siteDocks(tx, siteId)).find((d) => d.status === 'available');
    if (!dock) throw conflict('Every dock is in use, so none can be blocked right now');
    const saved = await this.saveDock(tx, dock.id, { status: 'blocked', blockedUntil: new Date(this.clock.ms() + minutes * 6e4).toISOString() });
    await emit(tx, 'dock.blocked.v1', { siteId, dockId: dock.id, name: dock.name, blocked: true });
    return saved;
  }
  /** Reopens docks whose blockage has run out. */
  async tick(tx: Tx) {
    const due = await tx.select().from(docks).where(and(eq(docks.status, 'blocked'), lte(docks.blockedUntil, this.clock.now())));
    for (const dock of due) {
      await this.saveDock(tx, dock.id, { status: 'available', blockedUntil: null });
      await emit(tx, 'dock.blocked.v1', { siteId: dock.siteId, dockId: dock.id, name: dock.name, blocked: false });
      await this.fill(tx, dock.siteId);
    }
  }

  // ---------------------------------------------------------- reads
  async docks() { return (await this.database.db.select().from(docks).orderBy(asc(docks.id))).map((d) => DockDto.parse(d)); }
  async openVisits(tx: Tx = this.database.db) { return (await tx.select().from(visits).where(ne(visits.state, 'departed'))).map((v) => VisitDto.parse(v)); }
  async openVisit(truckId: string) { return VisitDto.parse(await this.visitOf(this.database.db, truckId)); }
  async waiting(tx: Tx, siteId: string) {
    return tx.select().from(visits).where(and(eq(visits.siteId, siteId), inArray(visits.state, ['queued']), eq(visits.held, false)));
  }
  private async hallOf(tx: Tx, visit: { shipmentId: string; siteId: string }) { return (await this.shipments.get(tx, visit.shipmentId)).hall ?? siteLayout(visit.siteId).halls[0]!.code; }
  async suggest(truckId: string) {
    const visit = await this.openVisit(truckId);
    return suggestDocks((await this.docks()).filter((d) => d.siteId === visit.siteId), await this.hallOf(this.database.db, visit), visit.stageSlot, await this.goodsAt(this.database.db, visit));
  }
  private async goodsAt(tx: Tx, visit: { purpose: string; shipmentId: string }) { return visit.purpose === 'load' ? this.inventory.stagedAt(tx, visit.shipmentId) : null; }
}

@ApiTags('yard')
@Controller('api/v1')
class YardController {
  constructor(@Inject(YardService) private readonly service: YardService, @Inject(Commands) private readonly commands: Commands) {}

  @Get('docks') @Route('Docks and their state', 'viewer', { returns: z.array(DockDto) })
  async docks(@CurrentUser() user: UserDto) { return (await this.service.docks()).filter((d) => canSee(user, d.siteId)); }

  @Get('trucks/:id/dock-suggestions') @Route('Free docks for a truck, best first, with reasons', 'viewer', { returns: z.array(Suggestion) })
  async suggest(@CurrentUser() user: UserDto, @Param('id') id: string) {
    const visit = await this.service.openVisit(id);
    assertSite(user, visit.siteId);
    return this.service.suggest(id);
  }

  @Post('trucks/:id/dock') @HttpCode(200) @Route('Send a waiting or approaching truck to a dock', 'operator', { body: AssignDockBody, returns: VisitDto, command: true })
  async assign(@CurrentUser() user: UserDto, @Param('id') id: string, @ZodBody(AssignDockBody) body: z.infer<typeof AssignDockBody>, @IdempotencyKey() key: string | null) {
    const visit = await this.service.openVisit(id);
    return this.commands.run({ user, key, action: 'truck.assign_dock', target: id, siteId: visit.siteId, detail: body }, (tx) => this.service.assignDock(tx, id, body.dockId, body.expectedVersion));
  }
}

@Module({ imports: [InventoryModule, ShipmentsModule], controllers: [YardController], providers: [YardService], exports: [YardService] })
export class YardModule {}

export async function seedYard(tx: Tx) {
  await tx.insert(docks).values(SITE_LAYOUTS.flatMap((s) => Array.from({ length: docksOf(s) }, (_, i) => ({ id: dockId(s.id, i), siteId: s.id, index: i, name: `Dock ${i + 1}` }))));
}
export { suggestDocks } from './suggest.js';
