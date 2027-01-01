import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Controller, HttpCode, Inject, Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { sql } from 'drizzle-orm';
import type { z } from 'zod';
import { DemoSpeedBody, IncidentBody, SITE_LAYOUTS, type UserDto } from '@warehoused/contracts';
import { CONFIG, type Config } from './config.js';
import { AlertsService } from './modules/alerts/index.js';
import { ControlService } from './modules/control/index.js';
import { DeviceService } from './modules/device/index.js';
import { FleetService, seedFleet } from './modules/fleet/index.js';
import { IdentityService, seedIdentity, type DemoCredentials } from './modules/identity/index.js';
import { seedInventory } from './modules/inventory/index.js';
import { ReceivingService } from './modules/receiving/index.js';
import { seedShipments } from './modules/shipments/index.js';
import { seedSites, SitesService } from './modules/sites/index.js';
import { seedStorage } from './modules/storage/index.js';
import { seedYard, YardService } from './modules/yard/index.js';
import { Clock } from './platform/clock.js';
import { Commands } from './platform/commands.js';
import { DB, type Database, type Tx } from './platform/db.js';
import { DomainError } from './platform/errors.js';
import { command, pruneEvents, UnitOfWork } from './platform/events.js';
import { CurrentUser, IdempotencyKey, Route, ZodBody } from './platform/http.js';

/** Small seeded generator, so every reset produces the same yard. */
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PRUNE_MS = 10 * 60_000;

/** Fills an empty database with the demo network and drives time-based rules. */
@Injectable()
export class DemoService implements OnApplicationBootstrap, OnApplicationShutdown {
  credentials: DemoCredentials | null = null;
  private timer?: NodeJS.Timeout;
  private ticking = false;
  private lastTick = 0;
  private lastPrune = 0;
  private lastReset = Date.now();
  private readonly log = new Logger('Demo');

  constructor(
    @Inject(CONFIG) private readonly config: Config, @Inject(DB) private readonly database: Database, @Inject(UnitOfWork) private readonly uow: UnitOfWork, @Inject(Clock) private readonly clock: Clock,
    @Inject(IdentityService) private readonly identity: IdentityService, @Inject(AlertsService) private readonly alerts: AlertsService, @Inject(YardService) private readonly yard: YardService,
    @Inject(FleetService) private readonly fleet: FleetService, @Inject(DeviceService) private readonly device: DeviceService,
    @Inject(ReceivingService) private readonly receiving: ReceivingService, @Inject(ControlService) private readonly control: ControlService, @Inject(SitesService) private readonly sites: SitesService,
  ) {}

  async onApplicationBootstrap() {
    const seeded = await this.database.db.execute(sql`select 1 from sites.sites limit 1`) as unknown as { rows: unknown[] };
    if (!seeded.rows.length && this.config.demo) {
      await this.uow.run(async (tx) => {
        await this.seed(tx);
        this.credentials = await seedIdentity(tx, this.identity);
      });
      if (this.config.dataDir) {
        const file = join(this.config.dataDir, 'demo-credentials.json');
        await writeFile(file, JSON.stringify(this.credentials, null, 2), { mode: 0o600 });
        this.log.log(`Demo data created. Sign-in details are in ${file}`);
      }
    }
    if (this.config.demoPublic && !this.credentials && this.config.dataDir) {
      this.credentials = await readFile(join(this.config.dataDir, 'demo-credentials.json'), 'utf8').then((text) => JSON.parse(text) as DemoCredentials, () => null);
      if (!this.credentials) this.log.warn('The demo accounts cannot be shown, because demo-credentials.json is missing');
    }
    // Demo data from before buildings were stored describes places that no longer exist, so it is made anew. Accounts stay.
    if (seeded.rows.length && !await this.sites.load()) {
      if (!this.config.demo) throw new Error('This database has warehouses without a layout, which this version cannot use');
      await this.uow.run((tx) => this.reset(tx));
      this.log.log('Demo stock was rebuilt for this version. Accounts and passwords are unchanged');
    }
    this.timer = setInterval(() => void this.upkeep(Date.now()).then(() => this.tick()).catch((err) => this.log.error(err)), 2000);
    this.timer.unref();
  }
  onApplicationShutdown() { clearInterval(this.timer); }

  /** Housekeeping by the wall clock, so it also runs while the yard is paused. */
  async upkeep(now: number) {
    const hours = this.config.demoResetHours;
    if (this.config.demo && hours && now - this.lastReset >= hours * 36e5) {
      this.lastReset = now;
      await this.uow.run((tx) => this.reset(tx));
      this.log.log(`Demo data restored, as every ${hours} hours`);
    }
    if (now - this.lastPrune >= PRUNE_MS) {
      this.lastPrune = now;
      await this.uow.run(async (tx) => { await pruneEvents(tx); await this.device.prune(tx); });
    }
  }

  async tick() {
    if (this.ticking || this.clock.ms() === this.lastTick) return;
    this.ticking = true;
    this.lastTick = this.clock.ms();
    try {
      await this.uow.run(async (tx) => { await this.yard.tick(tx); await this.alerts.tick(tx); await this.receiving.tick(tx); await this.control.tick(tx); });
    } finally { this.ticking = false; }
  }

  private async seed(tx: Tx) {
    const now = Date.now();
    const rand = random(20260105);
    this.clock.set(new Date(now).toISOString());
    await seedSites(tx, this.config.layouts);
    await seedYard(tx);
    await seedFleet(tx, rand);
    await seedStorage(tx, await seedInventory(tx, now, rand));
    await seedShipments(tx, now, SITE_LAYOUTS.map((s) => s.id), rand);
    await this.alerts.checkStock(tx);
  }

  async speed(tx: Tx, body: z.infer<typeof DemoSpeedBody>) {
    await this.device.setSpeed(tx, body.speed ?? this.device.speed, body.paused ?? this.device.paused);
    return { speed: this.device.speed, paused: this.device.paused };
  }
  async incident(tx: Tx, body: z.infer<typeof IncidentBody>, actor: string) {
    if (!SITE_LAYOUTS.some((s) => s.id === body.siteId)) throw new DomainError('not_found', `Site ${body.siteId} does not exist`);
    if (body.kind === 'dock_blocked') return { type: 'dock', id: (await this.yard.block(tx, body.siteId, 15)).id };
    if (body.kind === 'forklift_fault') return { type: 'forklift', id: (await this.fleet.breakDown(tx, body.siteId, 60)).id };
    if (body.kind === 'pallet_damaged') return { type: 'pallet', id: (await this.control.damageSomething(tx, body.siteId, actor)).id };
    if (body.kind === 'lot_expired') return { type: 'pallet', id: await this.control.expireLot(tx, body.siteId) };
    if (body.kind === 'bin_miscounted') return { type: 'count', id: (await this.control.miscount(tx, body.siteId)).id };
    return { type: 'truck', id: (await this.fleet.delayTruck(tx, body.siteId, 45)).id };
  }
  /** Rebuilds the yard. Accounts, device keys and the audit log are kept. */
  async reset(tx: Tx) {
    await tx.execute(sql`truncate sites.sites, yard.docks, yard.visits, fleet.trucks, fleet.forklifts, fleet.people, fleet.tasks, inventory.stock_rules, inventory.pallets, inventory.skus, inventory.ledger, storage.aisles, storage.places, receiving.receipts, control.counts, shipments.shipments, alerts.alerts`);
    await this.seed(tx);
    await this.device.resetState(tx, this.clock.now());
    await command(tx, { type: 'demo.reset' });
    return { ok: true };
  }
}

@ApiTags('demo')
@Controller('api/v1/demo')
export class DemoController {
  constructor(@Inject(DemoService) private readonly demo: DemoService, @Inject(Commands) private readonly commands: Commands) {}

  @Post('speed') @HttpCode(200) @Route('Pause the demo or change its speed', 'manager', { body: DemoSpeedBody, command: true })
  speed(@CurrentUser() user: UserDto, @ZodBody(DemoSpeedBody) body: z.infer<typeof DemoSpeedBody>, @IdempotencyKey() key: string | null) {
    return this.commands.run({ user, key, action: 'demo.speed', target: 'demo', siteId: null, detail: body }, (tx) => this.demo.speed(tx, body));
  }
  @Post('incident') @HttpCode(200) @Route('Cause a problem to see how the yard reacts', 'manager', { body: IncidentBody, command: true })
  incident(@CurrentUser() user: UserDto, @ZodBody(IncidentBody) body: z.infer<typeof IncidentBody>, @IdempotencyKey() key: string | null) {
    return this.commands.run({ user, key, action: `demo.${body.kind}`, target: body.siteId, siteId: body.siteId }, (tx) => this.demo.incident(tx, body, user.email));
  }
  @Post('reset') @HttpCode(200) @Route('Restore the original demo data', 'manager')
  reset(@CurrentUser() user: UserDto) {
    return this.commands.run({ user, key: null, action: 'demo.reset', target: 'demo', siteId: null }, (tx) => this.demo.reset(tx));
  }
}
