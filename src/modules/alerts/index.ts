import { randomUUID } from 'node:crypto';
import { Controller, Get, HttpCode, Inject, Injectable, Module, Param, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { AlertDto, AREA_INFO, type UserDto } from '@warehoused/contracts';
import { Clock } from '../../platform/clock.js';
import { Commands } from '../../platform/commands.js';
import { DB, type Database, type Tx } from '../../platform/db.js';
import { notFound } from '../../platform/errors.js';
import { changed, EventBus } from '../../platform/events.js';
import { canSee, CurrentUser, IdempotencyKey, Route } from '../../platform/http.js';
import { ShipmentsModule, ShipmentsService } from '../shipments/index.js';
import { InventoryModule, InventoryService } from '../inventory/index.js';
import { StorageModule, StorageService } from '../storage/index.js';
import { YardModule, YardService } from '../yard/index.js';
import { alerts } from './schema.js';

type NewAlert = Pick<AlertDto, 'siteId' | 'kind' | 'severity' | 'title' | 'detail' | 'entity'>;

@Injectable()
export class AlertsService {
  private readonly full = new Set<string>();
  constructor(
    @Inject(DB) private readonly database: Database, @Inject(Clock) private readonly clock: Clock,
    @Inject(ShipmentsService) private readonly shipments: ShipmentsService, @Inject(YardService) private readonly yard: YardService, @Inject(InventoryService) private readonly inventory: InventoryService,
    @Inject(StorageService) private readonly storage: StorageService, @Inject(EventBus) bus: EventBus,
  ) {
    bus.on('stock.level.v1', 'alerts.stock', ({ line }, tx) => this.toggle(tx, `stock:${line.siteId}:${line.skuId}`, line.status !== 'in_stock', {
      siteId: line.siteId, kind: 'low_stock', severity: line.status === 'out' ? 'critical' : 'warning', title: `${line.sku} is running low`,
      detail: `${line.pallets} pallets left, minimum is ${line.minPallets}`, entity: { type: 'site', id: line.siteId },
    }));
    bus.on('forklift.battery.v1', 'alerts.battery', (p, tx) => this.toggle(tx, `battery:${p.forkliftId}`, p.low, {
      siteId: p.siteId, kind: 'low_battery', severity: 'info', title: `${p.forkliftId} battery is low`, detail: `${p.battery}% left. It charges after its current pallet.`, entity: { type: 'forklift', id: p.forkliftId },
    }));
    bus.on('forklift.fault.v1', 'alerts.fault', (p, tx) => this.toggle(tx, `fault:${p.forkliftId}`, p.fault, {
      siteId: p.siteId, kind: 'forklift_fault', severity: 'critical', title: `${p.forkliftId} has broken down`, detail: 'Its pallet was handed to the next free forklift.', entity: { type: 'forklift', id: p.forkliftId },
    }));
    bus.on('dock.blocked.v1', 'alerts.dock', (p, tx) => this.toggle(tx, `dock:${p.dockId}`, p.blocked, {
      siteId: p.siteId, kind: 'dock_blocked', severity: 'warning', title: `${p.name} is blocked`, detail: 'Trucks are being sent to the other bays.', entity: { type: 'dock', id: p.dockId },
    }));
    bus.on('visit.changed.v1', 'alerts.queue', async ({ visit }, tx) => {
      const waiting = await this.yard.waiting(tx, visit.siteId);
      const first = waiting[0];
      await this.toggle(tx, `queue:${visit.siteId}`, waiting.length >= 2, {
        siteId: visit.siteId, kind: 'dock_congestion', severity: 'warning', title: 'Trucks are waiting for a bay',
        detail: `${waiting.length} trucks in the yard, no bay free`, entity: { type: 'truck', id: first?.truckId ?? visit.truckId },
      });
    });
    bus.on('receipt.issues.v1', 'alerts.receipt', (p, tx) => this.toggle(tx, `receipt:${p.receiptId}`, p.open > 0, {
      siteId: p.siteId, kind: 'receipt_issue', severity: 'warning', title: `Delivery ${p.receiptId} does not match`, detail: p.detail, entity: { type: 'receipt', id: p.receiptId },
    }));
    bus.on('count.review.v1', 'alerts.count', (p, tx) => this.toggle(tx, `count:${p.countId}`, p.open, {
      siteId: p.siteId, kind: 'count_review', severity: 'warning', title: `${p.countId} needs a decision`, detail: p.detail, entity: { type: 'count', id: p.countId },
    }));
    bus.on('holds.changed.v1', 'alerts.expired', (p, tx) => this.toggle(tx, `expired:${p.siteId}`, p.expired > 0, {
      siteId: p.siteId, kind: 'stock_expired', severity: 'warning', title: 'Expired stock was blocked', detail: `${p.expired} ${p.expired === 1 ? 'pallet goes' : 'pallets go'} to quarantine and must be written off`, entity: { type: 'site', id: p.siteId },
    }));
    bus.on('face.low.v1', 'alerts.face', (p, tx) => this.toggle(tx, `face:${p.siteId}:${p.skuId}`, p.low, {
      siteId: p.siteId, kind: 'face_low', severity: 'warning', title: `Pick face for ${p.sku} is nearly empty`, detail: 'There is no full pallet left to refill it with', entity: { type: 'site', id: p.siteId },
    }));
    bus.on('shipment.delivered.v1', 'alerts.delivered', ({ shipmentId }, tx) => this.toggle(tx, `late:${shipmentId}`, false));
  }

  private async toggle(tx: Tx, cause: string, open: boolean, alert?: NewAlert) {
    const now = this.clock.now();
    const [existing] = await tx.select().from(alerts).where(and(eq(alerts.cause, cause), isNull(alerts.resolvedAt)));
    if (open && alert) {
      if (existing && existing.detail === alert.detail && existing.severity === alert.severity) return;
      const [row] = existing
        ? await tx.update(alerts).set({ detail: alert.detail, severity: alert.severity, version: existing.version + 1 }).where(eq(alerts.id, existing.id)).returning()
        : await tx.insert(alerts).values({ id: randomUUID(), cause, ...alert, openedAt: now }).returning();
      await changed(tx, 'alert', row);
    } else if (!open && existing) {
      const [row] = await tx.update(alerts).set({ resolvedAt: now, version: existing.version + 1 }).where(eq(alerts.id, existing.id)).returning();
      await changed(tx, 'alert', row);
    }
  }

  /** Checks that depend on time or on many small changes, run every couple of seconds while the yard clock moves. */
  async tick(tx: Tx) {
    const now = this.clock.now();
    for (const { siteId, area, free, total } of await this.storage.space(tx)) {
      const full = free < Math.max(2, total * 0.04), name = AREA_INFO[area].name;
      if (full === this.full.has(`${siteId}:${area}`)) continue;
      if (full) this.full.add(`${siteId}:${area}`); else this.full.delete(`${siteId}:${area}`);
      await this.toggle(tx, `area:${siteId}:${area}`, full, { siteId, kind: 'area_full', severity: 'warning', title: `The ${name.toLowerCase()} area is almost full`, detail: `Fewer than ${Math.max(2, Math.ceil(total * 0.04))} of ${total} positions are free`, entity: { type: 'site', id: siteId } });
    }
    for (const s of await this.shipments.open(tx)) {
      if (s.dueAt > now || s.held) continue;
      const siteId = s.status === 'in_transit' ? s.destSiteId ?? s.originSiteId : s.originSiteId ?? s.destSiteId;
      const [seen] = await tx.select({ id: alerts.id }).from(alerts).where(and(eq(alerts.cause, `late:${s.id}`), isNull(alerts.resolvedAt)));
      if (!seen && siteId) await this.toggle(tx, `late:${s.id}`, true, {
        siteId, kind: 'late_truck', severity: 'warning', title: `${s.id} is running late`, detail: `${s.truckId} for ${s.customer} missed its due time`, entity: { type: 'truck', id: s.truckId },
      });
    }
  }
  /** Opens alerts for conditions that already exist when the data is created. */
  async checkStock(tx: Tx) {
    for (const line of await this.inventory.stock(tx)) if (line.status !== 'in_stock') await this.toggle(tx, `stock:${line.siteId}:${line.skuId}`, true, {
      siteId: line.siteId, kind: 'low_stock', severity: 'warning', title: `${line.sku} is running low`, detail: `${line.pallets} pallets left, minimum is ${line.minPallets}`, entity: { type: 'site', id: line.siteId },
    });
  }

  async ack(tx: Tx, id: string) {
    const [row] = await tx.update(alerts).set({ ackedAt: this.clock.now(), version: sql`${alerts.version} + 1` }).where(and(eq(alerts.id, id), isNull(alerts.ackedAt))).returning();
    if (row) return changed(tx, 'alert', row);
    return this.find(id, tx);
  }
  async find(id: string, tx: Tx = this.database.db) {
    const [row] = await tx.select().from(alerts).where(eq(alerts.id, id));
    if (!row) throw notFound('Alert', id);
    return AlertDto.parse(row);
  }
  async active() { return (await this.database.db.select().from(alerts).where(isNull(alerts.resolvedAt)).orderBy(desc(alerts.openedAt))).map((a) => AlertDto.parse(a)); }
}

@ApiTags('alerts')
@Controller('api/v1/alerts')
class AlertsController {
  constructor(@Inject(AlertsService) private readonly service: AlertsService, @Inject(Commands) private readonly commands: Commands) {}
  @Get() @Route('Open alerts', 'viewer', { returns: z.array(AlertDto) })
  async list(@CurrentUser() user: UserDto) { return (await this.service.active()).filter((a) => canSee(user, a.siteId)); }

  @Post(':id/ack') @HttpCode(200) @Route('Mark an alert as seen', 'operator', { returns: AlertDto, command: true })
  async ack(@CurrentUser() user: UserDto, @Param('id') id: string, @IdempotencyKey() key: string | null) {
    const a = await this.service.find(id);
    return this.commands.run({ user, key, action: 'alert.ack', target: id, siteId: a.siteId, detail: { title: a.title } }, (tx) => this.service.ack(tx, id));
  }
}

@Module({ imports: [ShipmentsModule, YardModule, InventoryModule, StorageModule], controllers: [AlertsController], providers: [AlertsService], exports: [AlertsService] })
export class AlertsModule {}
