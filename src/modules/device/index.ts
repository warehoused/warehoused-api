import { EventEmitter } from 'node:events';
import { Controller, Get, HttpCode, Inject, Injectable, Logger, Module, OnApplicationBootstrap, OnApplicationShutdown, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { asc, eq, gt, lte, sql } from 'drizzle-orm';
import type { z } from 'zod';
import {
  CONTRACT_VERSION, SITE_LAYOUTS, DeviceBootstrap, DeviceEventBatch, DeviceEventReply, TelemetryBatch, type DeviceCommand, type DeviceEvent, type Position, type Route as RouteLine,
} from '@warehoused/contracts';
import { Clock } from '../../platform/clock.js';
import { DB, type Database, type Tx } from '../../platform/db.js';
import { DeviceEvents } from '../../platform/device-events.js';
import { conflict, DomainError } from '../../platform/errors.js';
import { emit, EventBus, UnitOfWork } from '../../platform/events.js';
import { type AuthedRequest, type DevicePrincipal, Route, ZodBody } from '../../platform/http.js';
import { Positions } from '../../platform/positions.js';
import { FleetModule, FleetService } from '../fleet/index.js';
import { ShipmentsModule, ShipmentsService } from '../shipments/index.js';
import { YardModule, YardService } from '../yard/index.js';
import { commands, cursors, receipts, state } from './schema.js';

const LOW_BATTERY = 20;

export interface TelemetryUpdate { clock: string; positions: Position[]; routes: RouteLine[] }
interface Signals { telemetry: [TelemetryUpdate]; command: [DeviceCommand]; status: [] }

/** The edge of the system: devices report here and receive their orders here. */
@Injectable()
export class DeviceService implements OnApplicationBootstrap, OnApplicationShutdown {
  readonly signals = new EventEmitter<Signals>();
  speed = 1;
  paused = false;
  private lastSeen = 0;
  private online = false;
  private readonly low = new Set<string>();
  private timer?: NodeJS.Timeout;
  private readonly log = new Logger('Device');

  constructor(
    @Inject(DB) private readonly database: Database, @Inject(UnitOfWork) private readonly uow: UnitOfWork, @Inject(Clock) private readonly clock: Clock,
    @Inject(Positions) private readonly positions: Positions, @Inject(DeviceEvents) private readonly events: DeviceEvents,
    @Inject(FleetService) private readonly fleet: FleetService, @Inject(YardService) private readonly yard: YardService, @Inject(ShipmentsService) private readonly shipments: ShipmentsService,
    @Inject(EventBus) bus: EventBus,
  ) {
    this.signals.setMaxListeners(50);
    bus.on('device.command.v1', 'device.commands', async (body, tx) => {
      const [row] = await tx.insert(commands).values({ body }).returning();
      this.signals.emit('command', row!);
    });
  }

  get simulatorOnline() { return this.online; }

  async onApplicationBootstrap() {
    const [row] = await this.database.db.select().from(state);
    if (row) {
      this.clock.set(row.clock);
      this.speed = row.speed;
      this.paused = row.paused;
      row.positions.forEach((p) => this.positions.set(p));
    }
    this.timer = setInterval(() => {
      const online = Date.now() - this.lastSeen < 5000;
      if (online !== this.online) { this.online = online; this.signals.emit('status'); }
      if (online) void this.persist().catch((err) => this.log.error(err));
    }, 3000);
    this.timer.unref();
  }
  async onApplicationShutdown() {
    clearInterval(this.timer);
    await this.persist().catch(() => undefined);
  }
  private async persist(tx: Tx = this.database.db) {
    const row = { clock: this.clock.now(), speed: this.speed, paused: this.paused, positions: this.positions.all() };
    await tx.insert(state).values({ id: 'state', ...row }).onConflictDoUpdate({ target: state.id, set: row });
  }

  async setSpeed(tx: Tx, speed: number, paused: boolean) {
    this.speed = speed;
    this.paused = paused;
    await this.persist(tx);
    await emit(tx, 'device.command.v1', { type: 'demo.speed', speed, paused });
    this.signals.emit('status');
  }
  /** Devices ask for recent commands only, or start again from the bootstrap. */
  async prune(tx: Tx, keep = 5_000) {
    await tx.delete(commands).where(lte(commands.id, sql`(select max(id) from ${commands}) - ${keep}`));
  }
  async resetState(tx: Tx, clock: string) {
    // Those events happened in a yard that no longer exists.
    await tx.delete(receipts);
    this.clock.set(clock);
    this.positions.clear();
    this.low.clear();
    this.speed = 1;
    this.paused = false;
    await this.persist(tx);
  }

  // ---------------------------------------------------------- telemetry
  async telemetry(device: DevicePrincipal, batch: TelemetryBatch) {
    // A sequence that does not grow is a replay, or an old request arriving late.
    const accepted = await this.database.db.insert(cursors).values({ keyId: device.id, seq: batch.seq })
      .onConflictDoUpdate({ target: cursors.keyId, set: { seq: batch.seq }, setWhere: sql`${cursors.seq} < ${batch.seq}` }).returning();
    if (!accepted.length) throw conflict('Telemetry sequence must increase');
    const sites = device.sites && new Set(device.sites);
    const allowed = sites ? await this.vehiclesAt(sites) : null;
    const positions = batch.positions.filter((p) => !allowed || allowed.has(p.id));
    const routes = (batch.routes ?? []).filter((r) => !allowed || allowed.has(r.id));
    this.clock.advance(batch.clock);
    this.lastSeen = Date.now();
    if (!this.online) { this.online = true; this.signals.emit('status'); }
    for (const p of positions) this.positions.set(p);
    for (const r of routes) this.positions.setRoute(r);
    this.signals.emit('telemetry', { clock: this.clock.now(), positions, routes });
    await this.checkBatteries(positions);
  }
  private async vehiclesAt(sites: Set<string>) {
    const all = [...await this.fleet.trucks(), ...await this.fleet.forklifts()];
    return new Set(all.filter((v) => v.siteId && sites.has(v.siteId)).map((v) => v.id));
  }
  private async checkBatteries(positions: Position[]) {
    for (const p of positions) {
      if (p.kind === 'truck' || p.b === undefined) continue;
      const low = this.low.has(p.id) ? p.b < LOW_BATTERY + 15 : p.b < LOW_BATTERY;
      if (low === this.low.has(p.id)) continue;
      if (low) this.low.add(p.id); else this.low.delete(p.id);
      const { siteId } = await this.fleet.findForklift(p.id);
      await this.uow.run((tx) => emit(tx, 'forklift.battery.v1', { siteId, forkliftId: p.id, battery: Math.round(p.b!), low }));
    }
  }

  // ---------------------------------------------------------- events
  async ingest(device: DevicePrincipal, events: DeviceEvent[]): Promise<DeviceEventReply> {
    const [last] = await this.database.db.select({ id: sql<number>`coalesce(max(${commands.id}), 0)::int` }).from(commands);
    const results: DeviceEventReply['results'] = [];
    for (const event of events) results.push(await this.ingestOne(device, event));
    // Answering with the commands these events caused lets a device react without waiting for a push.
    return { results, commands: await this.commandsAfter(last?.id ?? 0) };
  }
  private async ingestOne(device: DevicePrincipal, event: DeviceEvent) {
    const { db } = this.database;
    this.clock.advance(event.at);
    const reject = async (reason: string) => {
      await db.insert(receipts).values({ id: event.id, type: event.type, rejected: reason, at: event.at }).onConflictDoNothing();
      return { id: event.id, status: 'rejected' as const, reason };
    };
    if (device.sites && !(await this.concerns(event, device.sites))) return reject('This device key does not cover that site');
    try {
      const fresh = await this.uow.run(async (tx) => {
        const first = await tx.insert(receipts).values({ id: event.id, type: event.type, at: event.at }).onConflictDoNothing().returning();
        if (first.length) await this.events.dispatch(event, tx);
        return first.length > 0;
      });
      return { id: event.id, status: fresh ? 'accepted' as const : 'duplicate' as const };
    } catch (err) {
      if (err instanceof DomainError) return reject(err.message);
      throw err;
    }
  }
  /** Works out which site an event is about, for keys limited to some sites. */
  private async concerns(event: DeviceEvent, sites: string[]) {
    const has = (id: string | null | undefined) => !!id && sites.includes(id);
    if ('siteId' in event) return has(event.siteId);
    if ('dockId' in event) return sites.some((s) => event.dockId.startsWith(`${s}-D`));
    if ('forkliftId' in event) return has((await this.fleet.findForklift(event.forkliftId).catch(() => null))?.siteId);
    if (event.type === 'order.received') return has(event.originSiteId ?? event.destSiteId);
    const s = await this.shipments.find(event.shipmentId).catch(() => null);
    return has(s?.originSiteId) || has(s?.destSiteId);
  }

  async commandsAfter(id: number): Promise<DeviceCommand[]> {
    return this.database.db.select().from(commands).where(gt(commands.id, id)).orderBy(asc(commands.id)).limit(500);
  }
  async bootstrap(device: DevicePrincipal): Promise<DeviceBootstrap> {
    return this.uow.exclusive(async () => {
      const [last] = await this.database.db.select({ id: sql<number>`coalesce(max(${commands.id}), 0)::int` }).from(commands);
      return {
        contractVersion: CONTRACT_VERSION, clock: this.clock.now(), speed: this.speed, paused: this.paused, lastCommandId: last?.id ?? 0,
        layouts: [...SITE_LAYOUTS], trucks: await this.fleet.trucks(), forklifts: await this.fleet.forklifts(), visits: await this.yard.openVisits(),
        tasks: await this.fleet.openTasks(), shipments: await this.shipments.open(), positions: this.positions.all(), telemetrySeq: await this.seqOf(device),
      };
    });
  }
  async seqOf(device: DevicePrincipal) {
    const [row] = await this.database.db.select().from(cursors).where(eq(cursors.keyId, device.id));
    return row?.seq ?? 0;
  }
}

/** Keys that see every site only. Used where a reply would reveal other sites. */
const requireNetworkKey = (device: DevicePrincipal) => {
  if (device.sites) throw new DomainError('forbidden', 'This needs a device key that covers every site');
};

@ApiTags('device')
@ApiBearerAuth()
@Controller('device/v1')
class DeviceController {
  constructor(@Inject(DeviceService) private readonly service: DeviceService) {}

  @Post('telemetry') @HttpCode(204) @Route('Report positions', { kind: 'device' }, { body: TelemetryBatch })
  telemetry(@Req() req: AuthedRequest, @ZodBody(TelemetryBatch) body: z.infer<typeof TelemetryBatch>) { return this.service.telemetry(req.device!, body); }

  @Post('events') @HttpCode(200) @Route('Report scans, arrivals and departures', { kind: 'device' }, { body: DeviceEventBatch, returns: DeviceEventReply })
  async events(@Req() req: AuthedRequest, @ZodBody(DeviceEventBatch) body: z.infer<typeof DeviceEventBatch>) {
    const out = await this.service.ingest(req.device!, body.events);
    return req.device!.sites ? { results: out.results, commands: [] } : out;
  }

  @Get('commands') @Route('Commands after a given id, for devices without a socket', { kind: 'device' })
  commands(@Req() req: AuthedRequest, @Query('after') after = '0') {
    requireNetworkKey(req.device!);
    return this.service.commandsAfter(Number(after) || 0);
  }
  @Get('bootstrap') @Route('Current state, for a device that starts or reconnects', { kind: 'device' }, { returns: DeviceBootstrap })
  async bootstrap(@Req() req: AuthedRequest) {
    requireNetworkKey(req.device!);
    return this.service.bootstrap(req.device!);
  }
}

@Module({ imports: [FleetModule, YardModule, ShipmentsModule], controllers: [DeviceController], providers: [DeviceService], exports: [DeviceService] })
export class DeviceModule {}
