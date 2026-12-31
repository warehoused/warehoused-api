import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { Inject, Injectable, Logger, Module, OnApplicationShutdown } from '@nestjs/common';
import { WebSocket, WebSocketServer } from 'ws';
import { ClientMessage, type EntityMap, type EntityType, type ServerMessage, type Snapshot, type UserDto } from '@warehoused/contracts';
import { CONFIG, type Config } from '../../config.js';
import { Clock } from '../../platform/clock.js';
import { EventBus, UnitOfWork } from '../../platform/events.js';
import { canSee } from '../../platform/http.js';
import { Positions } from '../../platform/positions.js';
import { AlertsModule, AlertsService } from '../alerts/index.js';
import { ControlModule, ControlService } from '../control/index.js';
import { DeviceModule, DeviceService } from '../device/index.js';
import { FleetModule, FleetService } from '../fleet/index.js';
import { ACCESS_COOKIE, IdentityService } from '../identity/index.js';
import { InsightsModule, InsightsService } from '../insights/index.js';
import { InventoryModule, InventoryService } from '../inventory/index.js';
import { ReceivingModule, ReceivingService } from '../receiving/index.js';
import { ShipmentsModule, ShipmentsService } from '../shipments/index.js';
import { SitesModule, SitesService } from '../sites/index.js';
import { StorageModule, StorageService } from '../storage/index.js';
import { YardModule, YardService } from '../yard/index.js';

interface Client { socket: WebSocket; user: UserDto; sessionId: string; seq: number; alive: boolean; ready: boolean; seen: Set<string>; /** Building whose positions they are looking at. */ view: string | null }
const RECHECK_MS = 15_000;
const MAX_BUFFERED = 4 * 1024 * 1024;

/** Which sites an entity belongs to. An empty list means nobody with limited access sees it. */
export function sitesOf(entity: EntityType, data: EntityMap[EntityType]): string[] {
  if (entity === 'shipment') { const s = data as EntityMap['shipment']; return [s.originSiteId, s.destSiteId].filter((x) => x !== null); }
  const siteId = (data as { siteId: string | null }).siteId;
  return siteId ? [siteId] : [];
}

@Injectable()
export class RealtimeService implements OnApplicationShutdown {
  private readonly clients = new Set<Client>();
  private readonly users = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  private readonly devices = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  private readonly log = new Logger('Realtime');
  private timer?: NodeJS.Timeout;

  constructor(
    @Inject(CONFIG) private readonly config: Config, @Inject(IdentityService) private readonly identity: IdentityService, @Inject(UnitOfWork) private readonly uow: UnitOfWork,
    @Inject(Clock) private readonly clock: Clock, @Inject(Positions) private readonly positions: Positions, @Inject(DeviceService) private readonly device: DeviceService,
    @Inject(SitesService) private readonly sites: SitesService, @Inject(FleetService) private readonly fleet: FleetService, @Inject(YardService) private readonly yard: YardService,
    @Inject(ShipmentsService) private readonly shipments: ShipmentsService, @Inject(InventoryService) private readonly inventory: InventoryService,
    @Inject(AlertsService) private readonly alerts: AlertsService, @Inject(InsightsService) private readonly insights: InsightsService,
    @Inject(StorageService) private readonly storage: StorageService, @Inject(ReceivingService) private readonly receiving: ReceivingService, @Inject(ControlService) private readonly control: ControlService, @Inject(EventBus) bus: EventBus,
  ) {
    bus.on('entity.changed.v1', 'realtime.broadcast', async ({ entity, data }) => this.upsert(entity, data), { memory: true });
    this.insights.signals.on('kpi', (kpi) => this.upsert('kpi', kpi));
    this.device.signals.on('telemetry', ({ clock, positions, routes }) => {
      for (const c of this.clients) {
        const mine = c.user.sites ? new Set(c.seen) : null;
        this.sendVolatile(c, { t: 'positions', clock, positions: mine ? positions.filter((p) => mine.has(p.id)) : positions, routes: mine ? routes.filter((r) => mine.has(r.id)) : routes });
      }
    });
    this.device.signals.on('status', () => {
      for (const c of this.clients) this.send(c, { t: 'status', seq: 0, ...this.status() });
    });
  }

  attach(server: Server) {
    server.on('upgrade', (req, socket, head) => void this.upgrade(req, socket, head).catch((err) => { this.log.error(err); socket.destroy(); }));
    this.timer = setInterval(() => void this.recheck(), RECHECK_MS);
    this.timer.unref();
  }
  onApplicationShutdown() {
    clearInterval(this.timer);
    for (const s of [...this.users.clients, ...this.devices.clients]) s.close(1001, 'Server is restarting');
  }

  private async upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const refuse = (status: string) => { socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`); };
    socket.on('error', () => socket.destroy());
    const path = (req.url ?? '').split('?')[0];
    if (path === '/device/ws') {
      const device = await this.identity.authenticateDevice(req.headers.authorization);
      if (!device || device.sites) return refuse('401 Unauthorized');
      return this.devices.handleUpgrade(req, socket, head, (ws) => {
        const push = (command: unknown) => ws.send(JSON.stringify(command));
        this.device.signals.on('command', push);
        ws.on('close', () => this.device.signals.off('command', push));
        ws.on('error', () => ws.terminate());
      });
    }
    if (path !== '/ws') return refuse('404 Not Found');
    if (!this.config.webOrigins.includes(req.headers.origin ?? '')) return refuse('403 Forbidden');
    const token = new RegExp(`(?:^|;\\s*)${ACCESS_COOKIE}=([^;]+)`).exec(req.headers.cookie ?? '')?.[1];
    const auth = token ? await this.identity.authenticate(token) : null;
    if (!auth || !token) return refuse('401 Unauthorized');
    this.users.handleUpgrade(req, socket, head, (ws) => {
      const client: Client = { socket: ws, user: auth.user, sessionId: auth.sessionId, seq: 0, alive: true, ready: false, seen: new Set(), view: null };
      this.clients.add(client);
      ws.on('close', () => this.clients.delete(client));
      ws.on('error', () => ws.terminate());
      ws.on('pong', () => { client.alive = true; });
      ws.on('message', (raw) => {
        let body: unknown;
        try { body = JSON.parse(String(raw)); } catch { return ws.close(1007, 'Invalid message'); }
        const message = ClientMessage.safeParse(body);
        if (!message.success) return ws.close(1008, 'Unknown message');
        if (message.data.t === 'view') { client.view = message.data.siteId; return; }
        void this.sync(client).catch((err) => { this.log.error(err); ws.close(1011, 'Snapshot failed'); });
      });
    });
  }

  /** Drops clients that signed out, expired or lost access, even if their socket stays open. */
  private async recheck() {
    for (const c of this.clients) {
      if (!c.alive) { c.socket.terminate(); continue; }
      c.alive = false;
      c.socket.ping();
      const user = await this.identity.sessionUser(c.sessionId).catch(() => null);
      if (!user || JSON.stringify(user) !== JSON.stringify(c.user)) c.socket.close(4401, 'Session ended');
    }
  }

  private status() { return { speed: this.device.speed, paused: this.device.paused, simulatorOnline: this.device.simulatorOnline }; }

  private async sync(client: Client) {
    // Built while no change is running, so no update falls between the snapshot and the stream.
    await this.uow.exclusive(async () => {
      const data = await this.snapshot(client.user);
      client.seq = 0;
      client.ready = true;
      client.seen = new Set([...data.entities.truck, ...data.entities.forklift].map((v) => v.id));
      client.socket.send(JSON.stringify({ t: 'snapshot', seq: 0, data } satisfies ServerMessage));
    });
  }
  async snapshot(user: UserDto): Promise<Snapshot> {
    const shipment = (await this.shipments.open()).filter((s) => this.shipments.visible(user, s));
    const see = <T extends { siteId: string | null }>(rows: T[]) => rows.filter((r) => canSee(user, r.siteId));
    const [sites, dock, visit, truck, forklift, task, pallet, stock, alert, kpi, receipt, aisle, count] = await Promise.all([
      this.sites.list(), this.yard.docks(), this.yard.openVisits(), this.fleet.trucks(), this.fleet.forklifts(), this.fleet.openTasks(),
      this.inventory.visible(shipment.map((s) => s.id)), this.inventory.stock(), this.alerts.active(), this.insights.kpis(), this.receiving.open(), this.storage.aisles(), this.control.open(),
    ]);
    const entities = {
      dock: see(dock), visit: see(visit), truck: see(truck), forklift: see(forklift), task: see(task), shipment,
      pallet: pallet.filter((p) => canSee(user, p.siteId) || shipment.some((s) => s.id === p.shipmentId)), stock: see(stock), alert: see(alert), kpi: see(kpi), receipt: see(receipt), aisle: see(aisle), count: see(count),
    };
    const vehicles = new Set([...entities.truck, ...entities.forklift].map((v) => v.id));
    return {
      clock: this.clock.now(), ...this.status(), sites: sites.filter((s) => canSee(user, s.id)),
      positions: this.positions.all().filter((p) => vehicles.has(p.id)), routes: this.positions.allRoutes().filter((r) => vehicles.has(r.id)), entities,
    };
  }

  private upsert<K extends EntityType>(entity: K, data: EntityMap[K]) {
    const sites = sitesOf(entity, data);
    for (const c of this.clients) {
      if (entity === 'place' && c.view !== sites[0]) continue;
      const allowed = !c.user.sites || sites.some((s) => c.user.sites!.includes(s));
      const vehicle = entity === 'truck' || entity === 'forklift';
      const id = (data as { id?: string }).id ?? '';
      if (!allowed) {
        // A truck that leaves their sites is reported gone once, without saying where it went.
        if (vehicle && c.seen.delete(id)) this.send(c, { t: 'upsert', seq: 0, entity: 'truck', data: { ...(data as EntityMap['truck']), siteId: null, shipmentId: null, status: 'off_site' } });
        continue;
      }
      if (vehicle) c.seen.add(id);
      this.send(c, { t: 'upsert', seq: 0, entity, data } as ServerMessage);
    }
  }
  private send(c: Client, message: ServerMessage) {
    if (!c.ready || c.socket.readyState !== WebSocket.OPEN) return;
    if (c.socket.bufferedAmount > MAX_BUFFERED) return c.socket.close(1013, 'Too slow');
    c.socket.send(JSON.stringify({ ...message, seq: ++c.seq }));
  }
  /** Positions are replaced within a moment, so a slow client skips them instead of queueing. */
  private sendVolatile(c: Client, message: ServerMessage) {
    if (c.ready && c.socket.readyState === WebSocket.OPEN && c.socket.bufferedAmount < 256 * 1024) c.socket.send(JSON.stringify(message));
  }
}

@Module({
  imports: [AlertsModule, ControlModule, DeviceModule, FleetModule, InsightsModule, InventoryModule, ReceivingModule, ShipmentsModule, SitesModule, StorageModule, YardModule],
  providers: [RealtimeService], exports: [RealtimeService],
})
export class RealtimeModule {}
