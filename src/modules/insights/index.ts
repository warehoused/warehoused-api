import { EventEmitter } from 'node:events';
import { Controller, Get, Inject, Injectable, Logger, Module, OnApplicationBootstrap, OnApplicationShutdown, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { KpiDto, placeName, SearchHit, type UserDto } from '@warehoused/contracts';
import { Clock } from '../../platform/clock.js';
import { EventBus } from '../../platform/events.js';
import { canSee, CurrentUser, Route } from '../../platform/http.js';
import { ControlModule, ControlService } from '../control/index.js';
import { FleetModule, FleetService } from '../fleet/index.js';
import { InventoryModule, InventoryService } from '../inventory/index.js';
import { ReceivingModule, ReceivingService } from '../receiving/index.js';
import { ShipmentsModule, ShipmentsService } from '../shipments/index.js';
import { SitesModule, SitesService } from '../sites/index.js';
import { StorageModule, StorageService } from '../storage/index.js';
import { YardModule, YardService } from '../yard/index.js';

const DAY = 864e5;
const round1 = (n: number) => Math.round(n * 10) / 10;

/** Read-only answers that combine several modules: KPIs and search. */
@Injectable()
export class InsightsService implements OnApplicationBootstrap, OnApplicationShutdown {
  readonly signals = new EventEmitter<{ kpi: [KpiDto] }>();
  private readonly dirty = new Set<string>();
  private readonly last = new Map<string, string>();
  private timer?: NodeJS.Timeout;
  private readonly log = new Logger('Insights');

  constructor(
    @Inject(SitesService) private readonly sites: SitesService, @Inject(InventoryService) private readonly inventory: InventoryService, @Inject(ShipmentsService) private readonly shipments: ShipmentsService,
    @Inject(YardService) private readonly yard: YardService, @Inject(FleetService) private readonly fleet: FleetService, @Inject(Clock) private readonly clock: Clock,
    @Inject(StorageService) private readonly storage: StorageService, @Inject(ReceivingService) private readonly receiving: ReceivingService, @Inject(ControlService) private readonly control: ControlService, @Inject(EventBus) bus: EventBus,
  ) {
    bus.on('entity.changed.v1', 'insights.dirty', async ({ entity, data }) => {
      if (entity === 'shipment') { if (data.originSiteId) this.dirty.add(data.originSiteId); if (data.destSiteId) this.dirty.add(data.destSiteId); }
      if (entity === 'visit' || entity === 'stock') this.dirty.add(data.siteId);
      if (entity === 'truck' && data.siteId) this.dirty.add(data.siteId);
      if (entity === 'aisle') this.dirty.add(data.siteId);
    }, { memory: true });
  }
  onApplicationBootstrap() {
    this.timer = setInterval(() => void this.flush().catch((err) => this.log.error(err)), 1000);
    this.timer.unref();
  }
  onApplicationShutdown() { clearInterval(this.timer); }

  private async flush() {
    const ids = [...this.dirty];
    this.dirty.clear();
    for (const id of ids) {
      const kpi = await this.kpi(id);
      const key = JSON.stringify(kpi);
      if (this.last.get(id) === key) continue;
      this.last.set(id, key);
      this.signals.emit('kpi', kpi);
    }
  }

  async kpi(siteId: string): Promise<KpiDto> {
    const now = this.clock.ms();
    const at = (days: number) => new Date(now - days * DAY).toISOString();
    const tomorrow = at(-1);
    const [site, stock, recent, before, visits, trucks, open, today] = await Promise.all([
      this.sites.list().then((s) => s.find((x) => x.id === siteId)), this.inventory.onHand(siteId),
      this.shipments.onTime(siteId, at(30), tomorrow), this.shipments.onTime(siteId, at(60), at(30)),
      this.yard.openVisits(), this.fleet.trucks(), this.shipments.open(), this.shipments.onTime(siteId, at(1), tomorrow),
    ]);
    return {
      siteId, stockOnHand: stock.pallets, stockDelta: stock.delta, capacity: site?.capacity ?? 0,
      trucksOnSite: visits.filter((v) => v.siteId === siteId).length,
      trucksInbound: trucks.filter((t) => t.siteId === siteId && (t.status === 'en_route' || t.status === 'in_transit')).length,
      onTimePct: round1(recent.pct), onTimeDelta: round1(recent.pct - before.pct),
      openShipments: open.filter((s) => s.originSiteId === siteId || s.destSiteId === siteId).length, deliveredToday: today.total,
    };
  }
  async kpis() { return Promise.all((await this.sites.list()).map((s) => this.kpi(s.id))); }

  async search(user: UserDto, raw: string): Promise<SearchHit[]> {
    const q = raw.trim().slice(0, 60).replace(/[%_\\]/g, '\\$&');
    if (q.length < 2) return [];
    const has = (...parts: (string | null)[]) => parts.some((p) => p?.toLowerCase().includes(raw.trim().toLowerCase()));
    const [sites, trucks, forklifts, docks, shipments, pallets, places, receipts, counts] = await Promise.all([
      this.sites.list(), this.fleet.trucks(), this.fleet.forklifts(), this.yard.docks(), this.shipments.search(q), this.inventory.search(q), this.storage.search(q), this.receiving.search(q), this.control.search(q),
    ]);
    const label = (s: string) => s.replaceAll('_', ' ');
    const hits: SearchHit[] = [
      ...sites.filter((s) => has(s.id, s.name, s.address)).map((s) => ({ type: 'site' as const, id: s.id, title: s.name, subtitle: `${s.id} · ${s.address}`, siteId: s.id })),
      ...trucks.filter((t) => has(t.id, t.carrier, t.driver, t.plate)).map((t) => ({ type: 'truck' as const, id: t.id, title: t.id, subtitle: `${t.carrier} · ${t.driver} · ${label(t.status)}`, siteId: t.siteId })),
      ...forklifts.filter((f) => has(f.id, f.operator, f.model)).map((f) => ({ type: 'forklift' as const, id: f.id, title: f.id, subtitle: `${f.operator} · ${f.siteId} · ${f.status}`, siteId: f.siteId })),
      ...docks.filter((d) => has(d.id, `${d.name} ${d.siteId}`)).map((d) => ({ type: 'dock' as const, id: d.id, title: `${d.name}, ${d.siteId}`, subtitle: d.status, siteId: d.siteId })),
      ...shipments.filter((s) => this.shipments.visible(user, s)).map((s) => ({ type: 'shipment' as const, id: s.id, title: s.id, subtitle: `${s.customer} · ${s.origin} to ${s.destination} · ${label(s.status)}`, siteId: s.destSiteId && canSee(user, s.destSiteId) ? s.destSiteId : s.originSiteId })),
      ...places.map((p) => ({ type: 'place' as const, id: p.id, title: placeName(p.id), subtitle: `${p.siteId} · ${p.palletId ?? 'empty'}`, siteId: p.siteId })),
      ...receipts.map((r) => ({ type: 'receipt' as const, id: r.id, title: r.id, subtitle: `Delivery from ${r.supplier} · ${r.siteId} · ${r.status}`, siteId: r.siteId })),
      ...counts.map((c) => ({ type: 'count' as const, id: c.id, title: c.id, subtitle: `Count of ${c.sku} · ${placeName(c.placeId)} · ${c.siteId}`, siteId: c.siteId })),
      ...pallets.map((p) => ({ type: 'pallet' as const, id: p.id, title: p.sku, subtitle: `${p.id} · ${p.siteId} · ${p.location}`, siteId: p.siteId })),
    ];
    return hits.filter((h) => canSee(user, h.siteId)).slice(0, 20);
  }
}

@ApiTags('insights')
@Controller('api/v1')
class InsightsController {
  constructor(@Inject(InsightsService) private readonly service: InsightsService) {}
  @Get('kpis') @Route('Key figures per site', 'viewer', { returns: z.array(KpiDto) })
  async kpis(@CurrentUser() user: UserDto) { return (await this.service.kpis()).filter((k) => canSee(user, k.siteId)); }
  @Get('search') @Route('Search sites, trucks, forklifts, docks, positions, deliveries, counts, shipments and pallets', 'viewer', { returns: z.array(SearchHit) })
  search(@CurrentUser() user: UserDto, @Query('q') q = '') { return this.service.search(user, String(q)); }
}

@Module({ imports: [SitesModule, InventoryModule, ShipmentsModule, YardModule, FleetModule, StorageModule, ReceivingModule, ControlModule], controllers: [InsightsController], providers: [InsightsService], exports: [InsightsService] })
export class InsightsModule {}
