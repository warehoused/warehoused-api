import { randomUUID } from 'node:crypto';
import { Controller, Get, HttpCode, Inject, Injectable, Module, Param, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  DispatchForkliftBody, dockHall, dockX, docksOf, ForkliftDto, parseDockId, parsePlace, PersonDto, placePoint, siteIds, SITE_LAYOUTS, siteLayout, spotHall, Suggestion, TaskDto, toWorld, TruckDto, VersionBody, YARD,
  type Area, type EquipmentKind, type Hall, type Spot, type TaskKind, type UserDto, type VisitDto,
} from '@warehoused/contracts';
import { Commands } from '../../platform/commands.js';
import { DB, type Database, type Tx } from '../../platform/db.js';
import { DeviceEvents } from '../../platform/device-events.js';
import { assertVersion, conflict, notFound } from '../../platform/errors.js';
import { changed, command, emit, EventBus } from '../../platform/events.js';
import { assertSite, canSee, CurrentUser, IdempotencyKey, Route, ZodBody } from '../../platform/http.js';
import { Positions } from '../../platform/positions.js';
import { InventoryModule, InventoryService } from '../inventory/index.js';
import { StorageModule, StorageService } from '../storage/index.js';
import { ShipmentsModule, ShipmentsService } from '../shipments/index.js';
import { forklifts, people, tasks, trucks } from './schema.js';
import { suggestForklifts } from './suggest.js';

const MAX_PER_DOCK = 2;
/** Which equipment does which work. */
const WORKER: Record<TaskKind, EquipmentKind[]> = { unload: ['dock'], load: ['dock'], move: ['dock'], putaway: ['reach'], pick: ['reach'], quarantine: ['reach'], replenish: ['reach'], check: ['checker'], wrap: ['packer'], case: ['triple', 'jack'], count: ['picker'] };
/** Pallets a selector takes on one trip. */
const FORKS: Partial<Record<EquipmentKind, number>> = { triple: 3 };
/** Who does a task: the team of the hall where it starts, or for a truck, where its dock is. */
const teamOf = (t: { dockId: string | null; from: Spot }): Hall => spotHall(t.dockId ? { type: 'dock', dockId: t.dockId } : t.from);
type Task = typeof tasks.$inferSelect;
const aisleOf = (spot: Spot | null) => { const p = spot?.type === 'place' ? parsePlace(spot.placeId) : null; return p?.kind === 'rack' ? p.aisle : null; };
/** Aisle trucks and counters in one aisle. Two vehicles can pass, but these stop for long. Selectors on their rounds are not counted. */
const PER_AISLE = 2;

/** Trucks, forklifts and the pallet moves they carry out. */
@Injectable()
export class FleetService {
  constructor(
    @Inject(DB) private readonly database: Database, @Inject(Positions) private readonly positions: Positions,
    @Inject(InventoryService) private readonly inventory: InventoryService, @Inject(ShipmentsService) private readonly shipments: ShipmentsService,
    @Inject(StorageService) private readonly storage: StorageService, @Inject(EventBus) bus: EventBus, @Inject(DeviceEvents) devices: DeviceEvents,
  ) {
    devices.handle('truck.inbound', async (e, tx) => {
      const s = await this.shipments.openForTruck(tx, e.truckId);
      const expected = s && (s.status === 'in_transit' ? s.destSiteId : s.originSiteId);
      if (!s || expected !== e.siteId) throw conflict(`${e.truckId} has no business at ${e.siteId}`);
      await this.saveTruck(tx, e.truckId, { status: 'en_route', siteId: e.siteId });
    });
    devices.handle('pallet.scanned', (e, tx) => this.completeTask(tx, e.taskId, e.forkliftId));
    devices.handle('pallet.checked', (e, tx) => this.completeTask(tx, e.taskId, e.forkliftId, { check: { units: e.units, damaged: e.damaged } }));
    devices.handle('pallet.counted', (e, tx) => this.completeTask(tx, e.taskId, e.forkliftId, { count: e.units }));
    devices.handle('pallet.missing', (e, tx) => this.completeTask(tx, e.taskId, e.forkliftId, { missing: true }));
    devices.handle('forklift.charging', async (e, tx) => {
      const f = await this.forklift(tx, e.forkliftId);
      if (f.status !== 'idle' && f.status !== 'recalled') throw conflict(`${f.id} is ${f.status}`);
      await this.saveForklift(tx, f.id, { status: 'charging' });
    });
    devices.handle('forklift.charged', async (e, tx) => {
      const f = await this.forklift(tx, e.forkliftId);
      if (f.status !== 'charging') throw conflict(`${f.id} is ${f.status}`);
      await this.saveForklift(tx, f.id, { status: 'idle' });
      await this.schedule(tx, f.siteId);
    });
    devices.handle('forklift.repaired', async (e, tx) => {
      const f = await this.forklift(tx, e.forkliftId);
      if (f.status !== 'fault') throw conflict(`${f.id} is ${f.status}`);
      await this.saveForklift(tx, f.id, { status: 'idle' });
      await emit(tx, 'forklift.fault.v1', { siteId: f.siteId, forkliftId: f.id, fault: false });
      await this.schedule(tx, f.siteId);
    });
    bus.on('shipment.confirmed.v1', 'fleet.shipment', async ({ shipment }, tx) => { await this.saveTruck(tx, shipment.truckId, { shipmentId: shipment.id }); });
    bus.on('visit.changed.v1', 'fleet.visit', async ({ visit, nextSiteId }, tx) => {
      const status = ({ queued: 'queued', assigned: 'docking', docked: visit.purpose === 'load' ? 'loading' : 'unloading', complete: 'departing', departed: visit.purpose === 'load' ? 'in_transit' : 'off_site' } as const)[visit.state];
      const truck = await this.truck(tx, visit.truckId);
      const siteId = visit.state === 'departed' ? nextSiteId : visit.siteId;
      if (truck.status === status && truck.siteId === siteId) return;
      await this.saveTruck(tx, truck.id, { status, siteId });
    });
    bus.on('shipment.delivered.v1', 'fleet.delivered', async ({ truckId }, tx) => {
      const truck = await this.truck(tx, truckId);
      await this.saveTruck(tx, truckId, truck.status === 'in_transit' ? { shipmentId: null, status: 'off_site', siteId: null } : { shipmentId: null });
    });
    bus.on('visit.docked.v1', 'fleet.docked', ({ visit }, tx) => this.createTasks(tx, visit));
    bus.on('task.requested.v1', 'fleet.request', async ({ task, more }, tx) => {
      const [row] = await tx.insert(tasks).values({ id: randomUUID(), ...task }).returning();
      await changed(tx, 'task', row);
      if (!more) await this.schedule(tx, task.siteId);
    });
    bus.on('work.ready.v1', 'fleet.ready', ({ siteId }, tx) => this.schedule(tx, siteId));
    bus.on('shipment.hold_changed.v1', 'fleet.hold', async ({ shipmentId, held }, tx) => {
      const rows = await tx.update(tasks).set({ held }).where(and(eq(tasks.shipmentId, shipmentId), eq(tasks.status, 'pending'))).returning();
      if (!held && rows[0]) await this.schedule(tx, rows[0].siteId);
    });
  }

  // ---------------------------------------------------------- state
  private async truck(tx: Tx, id: string) {
    const [row] = await tx.select().from(trucks).where(eq(trucks.id, id));
    if (!row) throw notFound('Truck', id);
    return row;
  }
  private async forklift(tx: Tx, id: string) {
    const [row] = await tx.select().from(forklifts).where(eq(forklifts.id, id));
    if (!row) throw notFound('Forklift', id);
    return row;
  }
  private async saveTruck(tx: Tx, id: string, patch: Partial<typeof trucks.$inferSelect>) {
    const [row] = await tx.update(trucks).set({ ...patch, version: sql`${trucks.version} + 1` }).where(eq(trucks.id, id)).returning();
    if (!row) throw notFound('Truck', id);
    await changed(tx, 'truck', row);
  }
  private async saveForklift(tx: Tx, id: string, patch: Partial<typeof forklifts.$inferSelect>) {
    const [row] = await tx.update(forklifts).set({ ...patch, version: sql`${forklifts.version} + 1` }).where(eq(forklifts.id, id)).returning();
    await changed(tx, 'forklift', row);
    return row!;
  }
  private async saveTask(tx: Tx, id: string, patch: Partial<typeof tasks.$inferSelect>) {
    const [row] = await tx.update(tasks).set({ ...patch, version: sql`${tasks.version} + 1` }).where(eq(tasks.id, id)).returning();
    return changed(tx, 'task', row);
  }

  // ---------------------------------------------------------- work
  private async createTasks(tx: Tx, visit: VisitDto) {
    const dock: Spot = { type: 'dock', dockId: visit.dockId! }, loading = visit.purpose === 'load';
    const held = (await this.shipments.get(tx, visit.shipmentId)).held;
    for (const p of await this.inventory.forShipment(tx, visit.shipmentId)) {
      const [row] = await tx.insert(tasks).values({
        id: randomUUID(), siteId: visit.siteId, kind: visit.purpose, held, palletId: p.id, shipmentId: visit.shipmentId, truckId: visit.truckId, dockId: visit.dockId,
        from: loading ? { type: 'place', placeId: p.placeId! } : dock, to: loading ? dock : null, look: p.look, units: p.units,
      }).returning();
      await changed(tx, 'task', row);
    }
    await this.schedule(tx, visit.siteId);
  }

  /** Decides where a pallet goes, as late as possible. Null when there is no room right now. */
  private async destination(tx: Tx, task: Task, busy: ReadonlyMap<string, number>): Promise<Spot | null> {
    if (task.to) return task.to;
    if (task.kind === 'count' || task.kind === 'wrap') return task.from;
    const pallet = await this.inventory.get(task.palletId, tx), hall = teamOf(task);
    const place = (placeId: string): Spot => ({ type: 'place', placeId });
    const keep = async (id: string | null) => (id ? place(await this.storage.reserve(tx, id, pallet)) : null);
    if (task.kind === 'unload') return keep(await this.storage.lane(tx, task.siteId, hall, 'in', parseDockId(task.dockId!).index));
    if (task.kind === 'move') return keep(await this.storage.lane(tx, task.siteId, hall, 'in', null));
    if (task.kind === 'quarantine') return keep(await this.storage.hold(tx, task.siteId, hall.code));
    if (task.kind === 'pick' || task.kind === 'case') {
      // Pallets of one shipment wait together.
      const mates = task.shipmentId ? await tx.select({ to: tasks.to }).from(tasks).where(and(eq(tasks.shipmentId, task.shipmentId), inArray(tasks.kind, ['pick', 'case']), sql`${tasks.to} is not null`)) : [];
      const docks = mates.flatMap((m) => { const p = m.to?.type === 'place' ? parsePlace(m.to.placeId) : null; return p?.kind === 'lane' && dockHall(siteLayout(task.siteId), p.dock).hall === hall ? [p.dock] : []; });
      const lane = await this.storage.lane(tx, task.siteId, hall, 'out', docks[0] ?? null, mates.length > 0);
      // The cases are promised last, when nothing else can stop the task from starting.
      if (task.kind === 'case') { if (!lane || !(task.stops = await this.inventory.planCases(tx, pallet))) return null; }
      return keep(lane);
    }
    // An operator may have chosen the position already.
    const chosen = await this.storage.reserved(tx, pallet.id, 'rack');
    if (chosen) return place(chosen);
    return keep((await this.inventory.positions(tx, pallet, busy))[0]?.id ?? null);
  }

  /** Pairs waiting pallets with free people and equipment of their hall. Dock workers sent to a dock by an operator serve it first. */
  private async schedule(tx: Tx, siteId: string) {
    const pending = await tx.select().from(tasks).where(and(eq(tasks.siteId, siteId), eq(tasks.status, 'pending'), eq(tasks.held, false))).orderBy(desc(tasks.priority), asc(tasks.seq));
    if (!pending.length) return;
    const free = await tx.select().from(forklifts).where(and(eq(forklifts.siteId, siteId), eq(forklifts.status, 'idle'))).orderBy(asc(forklifts.id));
    if (!free.length) return;
    const active = await tx.select().from(tasks).where(and(eq(tasks.siteId, siteId), eq(tasks.status, 'assigned')));
    const load = new Map<string, number>();
    for (const t of active) if (t.dockId) load.set(t.dockId, (load.get(t.dockId) ?? 0) + 1);
    const busy = new Map<string, number>(), enter = (t: { kind: TaskKind; from: Spot; to: Spot | null }) => { if (t.kind !== 'case') for (const a of new Set([aisleOf(t.from), aisleOf(t.to)])) if (a) busy.set(a, (busy.get(a) ?? 0) + 1); };
    active.forEach(enter);
    const queue = (t: Task) => (t.dockId ? load.get(t.dockId) ?? 0 : t.kind === 'case' ? 0 : Math.max(...[t.from, t.to].map((s) => busy.get(aisleOf(s) ?? '') ?? 0)));

    const assign = async (wanted: Task[], forklift: (typeof free)[number]) => {
      const trip: Task[] = [];
      for (const task of wanted) {
        pending.splice(pending.indexOf(task), 1);
        const to = await this.destination(tx, task, busy);
        if (to) trip.push({ ...task, to });
      }
      if (!trip.length) return;
      free.splice(free.indexOf(forklift), 1);
      const orders: TaskDto[] = [];
      for (const [i, task] of trip.entries()) {
        enter(task);
        if (task.dockId) load.set(task.dockId, (load.get(task.dockId) ?? 0) + 1);
        if (task.kind === 'putaway' || task.kind === 'quarantine') await this.inventory.setMoving(tx, task.palletId);
        orders.push(await this.saveTask(tx, task.id, { status: 'assigned', forkliftId: forklift.id, to: task.to, stops: task.stops, trip: i }));
      }
      const [task, ...also] = orders;
      await this.saveForklift(tx, forklift.id, { status: 'working', taskId: task!.id });
      await command(tx, { type: 'forklift.task', forkliftId: forklift.id, task: task!, also });
    };
    for (const f of [...free]) {
      const task = f.dockId && pending.find((t) => t.dockId === f.dockId);
      if (task) await assign([task], f);
    }
    const able = (t: Task) => free.filter((f) => f.hall === teamOf(t).code && WORKER[t.kind].includes(f.kind));
    for (;;) {
      // Trucks nobody serves yet and empty aisles come first, then second helpers.
      const task = pending.filter((t) => able(t).length).map((t) => ({ t, n: queue(t) })).filter((x) => x.n < (x.t.dockId ? MAX_PER_DOCK : PER_AISLE))
        .sort((a, b) => b.t.priority - a.t.priority || a.n - b.n)[0]?.t;
      if (!task) return;
      if (task.kind !== 'case') { await assign([task], this.nearest(able(task), task)); continue; }
      // One round for several pallets: first those of the same order, then whatever waits longest.
      const hall = teamOf(task), others = pending.filter((t) => t !== task && t.kind === 'case' && teamOf(t) === hall), round = [task, ...others.filter((t) => t.shipmentId === task.shipmentId), ...others.filter((t) => t.shipmentId !== task.shipmentId)];
      const crew = able(task), size = (f: (typeof free)[number]) => FORKS[f.kind] ?? 1, large = crew.filter((f) => size(f) > 1), small = crew.filter((f) => size(f) === 1);
      const f = this.nearest(round.length > 1 ? (large.length ? large : small) : small.length ? small : large, task);
      await assign(round.slice(0, size(f)), f);
    }
  }
  /** The closest one, unless its battery is nearly empty and another is free. */
  private nearest<T extends typeof forklifts.$inferSelect>(free: T[], task: Task): T {
    const site = siteLayout(task.siteId);
    const from = toWorld(site, task.from.type === 'dock' ? { x: dockX(site, parseDockId(task.from.dockId).index), z: YARD.dockWallZ } : placePoint(site, parsePlace(task.from.placeId)));
    const cost = (f: T) => { const p = this.positions.get(f.id); return p ? Math.hypot(p.x - from.x, p.z - from.z) + ((p.b ?? 100) < 25 ? 200 : 0) : 100; };
    return [...free].sort((a, b) => cost(a) - cost(b) || a.id.localeCompare(b.id))[0]!;
  }
  private readonly where = (id: string) => {
    const p = this.positions.get(id);
    return p ? { x: p.x, z: p.z, battery: p.b ?? 100 } : undefined;
  };

  private async completeTask(tx: Tx, taskId: string, forkliftId: string, result: { check?: { units: number; damaged: boolean }; count?: number; missing?: true } = {}) {
    const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId));
    if (!task) throw notFound('Task', taskId);
    if (task.status !== 'assigned' || task.forkliftId !== forkliftId) throw conflict(`${forkliftId} is not carrying out that task`);
    if ((task.kind === 'check') !== !!result.check || (task.kind === 'count') !== (result.count !== undefined) || (result.missing && task.kind !== 'unload')) throw conflict(`That report does not fit a ${task.kind} task`);
    const done = await this.saveTask(tx, taskId, { status: 'done' });
    const f = await this.forklift(tx, forkliftId);
    // A selector may still have other pallets of the same trip on the forks.
    const [next] = await tx.select({ id: tasks.id }).from(tasks).where(and(eq(tasks.forkliftId, forkliftId), eq(tasks.status, 'assigned'))).orderBy(asc(tasks.trip)).limit(1);
    await this.saveForklift(tx, forkliftId, { movesToday: f.movesToday + 1, ...(next ? { taskId: next.id } : { taskId: null, status: f.recallNext ? 'recalled' : 'idle', recallNext: false }) });
    await emit(tx, 'task.completed.v1', { task: done, actor: forkliftId, ...result });
    await this.schedule(tx, task.siteId);
  }

  async dispatch(tx: Tx, id: string, dockId: string, expectedVersion: number) {
    const f = await this.forklift(tx, id);
    assertVersion(f, expectedVersion);
    const { siteId, index } = parseDockId(dockId);
    if (siteId !== f.siteId || index < 0 || index >= docksOf(siteLayout(siteId))) throw conflict(`${id} works at ${f.siteId}`);
    if (f.kind !== 'dock') throw conflict(`${id} works inside and cannot serve a dock`);
    if (dockHall(siteLayout(siteId), index).hall.code !== f.hall) throw conflict(`${id} works in hall ${f.hall}`);
    if (f.status === 'fault') throw conflict(`${id} is out of service`);
    const saved = await this.saveForklift(tx, id, { dockId, recallNext: false, status: f.status === 'working' ? 'working' : 'idle' });
    await this.schedule(tx, f.siteId);
    return ForkliftDto.parse(saved);
  }
  async recall(tx: Tx, id: string, expectedVersion: number) {
    const f = await this.forklift(tx, id);
    assertVersion(f, expectedVersion);
    if (f.status === 'recalled' || f.recallNext) throw conflict(`${id} has already been recalled`);
    if (f.status === 'fault' || f.status === 'charging') throw conflict(`${id} is ${f.status === 'fault' ? 'out of service' : 'already charging'}`);
    const busy = f.status === 'working';
    return ForkliftDto.parse(await this.saveForklift(tx, id, { dockId: null, recallNext: busy, status: busy ? 'working' : 'recalled' }));
  }
  async breakDown(tx: Tx, siteId: string, seconds: number) {
    const all = await tx.select().from(forklifts).where(and(eq(forklifts.siteId, siteId), inArray(forklifts.kind, ['dock', 'reach']), inArray(forklifts.status, ['working', 'idle']))).orderBy(asc(forklifts.id));
    const f = all.find((x) => x.status === 'working') ?? all[0];
    if (!f) throw conflict('No equipment is in service here right now');
    if (f.taskId) await this.saveTask(tx, f.taskId, { status: 'pending', forkliftId: null });
    const saved = await this.saveForklift(tx, f.id, { status: 'fault', taskId: null, dockId: null, recallNext: false });
    await command(tx, { type: 'forklift.fault', forkliftId: f.id, seconds });
    await emit(tx, 'forklift.fault.v1', { siteId, forkliftId: f.id, fault: true });
    await this.schedule(tx, siteId);
    return ForkliftDto.parse(saved);
  }
  /** Moves a waiting task to the front. */
  async expedite(tx: Tx, id: string, expectedVersion: number) {
    const task = await this.task(id, tx);
    assertVersion(task, expectedVersion);
    if (task.status !== 'pending') throw conflict('This task has already started');
    const saved = await this.saveTask(tx, id, { priority: 1 });
    await this.schedule(tx, task.siteId);
    return saved;
  }
  async task(id: string, tx: Tx = this.database.db) {
    const [row] = await tx.select().from(tasks).where(eq(tasks.id, id));
    if (!row) throw notFound('Task', id);
    return TaskDto.parse(row);
  }
  async delayTruck(tx: Tx, siteId: string, seconds: number) {
    const [truck] = await tx.select().from(trucks).where(and(eq(trucks.siteId, siteId), eq(trucks.status, 'en_route')));
    if (!truck) throw conflict('No truck is on its way here right now');
    await command(tx, { type: 'truck.delay', truckId: truck.id, seconds });
    return TruckDto.parse(truck);
  }

  // ---------------------------------------------------------- reads
  async trucks() { return (await this.database.db.select().from(trucks).orderBy(asc(trucks.id))).map((t) => TruckDto.parse(t)); }
  async forklifts() { return (await this.database.db.select().from(forklifts).orderBy(asc(forklifts.id))).map((f) => ForkliftDto.parse(f)); }
  async openTasks() { return (await this.database.db.select().from(tasks).where(inArray(tasks.status, ['pending', 'assigned'])).orderBy(asc(tasks.seq))).map((t) => TaskDto.parse(t)); }
  async people() { return (await this.database.db.select().from(people).orderBy(asc(people.id))).map((p) => PersonDto.parse(p)); }
  async findForklift(id: string) { return ForkliftDto.parse(await this.forklift(this.database.db, id)); }
  async suggest(dockId: string) { return suggestForklifts(await this.forklifts(), dockId, this.where); }
}

@ApiTags('fleet')
@Controller('api/v1')
class FleetController {
  constructor(@Inject(FleetService) private readonly service: FleetService, @Inject(Commands) private readonly commands: Commands) {}

  @Get('trucks') @Route('Trucks at or heading to your sites', 'viewer', { returns: z.array(TruckDto) })
  async trucks(@CurrentUser() user: UserDto) { return (await this.service.trucks()).filter((t) => canSee(user, t.siteId)); }
  @Get('forklifts') @Route('Forklifts', 'viewer', { returns: z.array(ForkliftDto) })
  async forklifts(@CurrentUser() user: UserDto) { return (await this.service.forklifts()).filter((f) => canSee(user, f.siteId)); }
  @Get('people') @Route('Who works where, with role and shift', 'viewer', { returns: z.array(PersonDto) })
  async people(@CurrentUser() user: UserDto) { return (await this.service.people()).filter((p) => canSee(user, p.siteId)); }
  @Get('tasks') @Route('Open pallet moves', 'viewer', { returns: z.array(TaskDto) })
  async tasks(@CurrentUser() user: UserDto) { return (await this.service.openTasks()).filter((t) => canSee(user, t.siteId)); }

  @Post('tasks/:id/expedite') @HttpCode(200) @Route('Do a waiting task next', 'operator', { body: VersionBody, returns: TaskDto, command: true })
  async expedite(@CurrentUser() user: UserDto, @Param('id') id: string, @ZodBody(VersionBody) body: z.infer<typeof VersionBody>, @IdempotencyKey() key: string | null) {
    const t = await this.service.task(id);
    return this.commands.run({ user, key, action: 'task.expedite', target: t.palletId, siteId: t.siteId, detail: body }, (tx) => this.service.expedite(tx, id, body.expectedVersion));
  }

  @Get('docks/:id/forklift-suggestions') @Route('Forklifts for a dock, best first, with reasons', 'viewer', { returns: z.array(Suggestion) })
  async suggest(@CurrentUser() user: UserDto, @Param('id') id: string) {
    if (!SITE_LAYOUTS.some((s) => id.startsWith(`${s.id}-D`))) throw notFound('Dock', id);
    assertSite(user, parseDockId(id).siteId);
    return this.service.suggest(id);
  }

  @Post('forklifts/:id/dispatch') @HttpCode(200) @Route('Send a forklift to work at a dock', 'operator', { body: DispatchForkliftBody, returns: ForkliftDto, command: true })
  async dispatch(@CurrentUser() user: UserDto, @Param('id') id: string, @ZodBody(DispatchForkliftBody) body: z.infer<typeof DispatchForkliftBody>, @IdempotencyKey() key: string | null) {
    const f = await this.service.findForklift(id);
    return this.commands.run({ user, key, action: 'forklift.dispatch', target: id, siteId: f.siteId, detail: body }, (tx) => this.service.dispatch(tx, id, body.dockId, body.expectedVersion));
  }
  @Post('forklifts/:id/recall') @HttpCode(200) @Route('Send a forklift back to its park', 'operator', { body: VersionBody, returns: ForkliftDto, command: true })
  async recall(@CurrentUser() user: UserDto, @Param('id') id: string, @ZodBody(VersionBody) body: z.infer<typeof VersionBody>, @IdempotencyKey() key: string | null) {
    const f = await this.service.findForklift(id);
    return this.commands.run({ user, key, action: 'forklift.recall', target: id, siteId: f.siteId, detail: body }, (tx) => this.service.recall(tx, id, body.expectedVersion));
  }
}

@Module({ imports: [InventoryModule, ShipmentsModule, StorageModule], controllers: [FleetController], providers: [FleetService], exports: [FleetService] })
export class FleetModule {}

/** Selectors per area: on triple jacks, and on single jacks for small orders. Every hall also has the rest of a team. */
const SELECTORS: Record<Area, [triple: number, jack: number]> = { dry: [4, 1], cooler: [3, 1], frozen: [2, 1] };
const KIT: Record<EquipmentKind, { prefix: string; model: string; role: PersonDto['role'] }> = {
  reach: { prefix: 'RT', model: 'Atlas Aisle 16', role: 'forklift_driver' }, triple: { prefix: 'TJ', model: 'Volt Triple 36', role: 'selector' }, jack: { prefix: 'PJ', model: 'Volt PJ20', role: 'selector' },
  dock: { prefix: 'DJ', model: 'Volt Dock 25', role: 'dock_worker' }, picker: { prefix: 'OP', model: 'Volt Lift 12', role: 'counter' }, checker: { prefix: 'RC', model: 'On foot', role: 'receiver' },
  packer: { prefix: 'PA', model: 'On foot', role: 'packer' }, supervisor: { prefix: 'SV', model: 'On foot', role: 'supervisor' },
};

export async function seedFleet(tx: Tx, rand: () => number) {
  const carriers = ['Warehoused', 'Fjordline', 'Amberway', 'Greenhaul', 'Kestrel'];
  const first = ['Mara', 'Oskar', 'Lena', 'Idris', 'Tomas', 'Nadia', 'Hugo', 'Priya', 'Sven', 'Ada', 'Luca', 'Rosa'], family = ['Quill', 'Bend', 'Forde', 'Cole', 'Rey', 'Pike', 'Lamb', 'Nair', 'Holt', 'Marsh', 'Finn', 'Vale', 'Okoro'];
  // 12 first names and 13 family names only repeat a pair after 156 people.
  const name = (i: number) => `${first[i % first.length]} ${family[i % family.length]}`;
  const plate = () => `${String.fromCharCode(65 + rand() * 26, 65 + rand() * 26)}${10 + Math.floor(rand() * 89)} ${String.fromCharCode(65 + rand() * 26, 65 + rand() * 26, 65 + rand() * 26)}`;
  await tx.insert(trucks).values(Array.from({ length: 25 }, (_, i) => ({ id: `TRK-${2101 + i * 7}`, carrier: carriers[i % 5]!, driver: name(i + 100), plate: plate() })));
  const staff: (typeof people.$inferInsert)[] = [], fleet: (typeof forklifts.$inferInsert)[] = [], made = new Map<EquipmentKind, number>();
  const hire = (siteId: string, hall: string, kind: EquipmentKind, slot: number) => {
    const n = (made.get(kind) ?? 0) + 1, kit = KIT[kind], id = `EMP-${101 + staff.length}`, operator = name(staff.length);
    made.set(kind, n);
    staff.push({ id, siteId, name: operator, role: kit.role, shift: 'early', hall: kind === 'supervisor' ? null : hall });
    fleet.push({ id: `${kit.prefix}-${String(n).padStart(2, '0')}`, siteId, hall, kind, model: kit.model, operator, personId: id, slot });
  };
  for (const siteId of siteIds()) {
    const { halls } = siteLayout(siteId);
    for (const h of halls) {
      const [triples, jacks] = SELECTORS[h.area];
      for (let i = 0; i < triples + jacks; i++) hire(siteId, h.code, i < triples ? 'triple' : 'jack', i);
      for (const [kind, n] of [['reach', 3], ['dock', 3]] as const) for (let i = 0; i < n; i++) hire(siteId, h.code, kind, i);
      for (const kind of ['checker', 'picker', 'packer'] as const) hire(siteId, h.code, kind, 0);
    }
    hire(siteId, halls[Math.floor(halls.length / 2)]!.code, 'supervisor', 0);
  }
  await tx.insert(people).values(staff);
  await tx.insert(forklifts).values(fleet);
}
export { suggestForklifts } from './suggest.js';
