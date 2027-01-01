import { Controller, Get, HttpCode, Inject, Injectable, Module, Param, Patch } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { and, desc, eq, gte, ilike, ne, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { HoldBody, ShipmentDto, siteLayout, type DeviceEvent, type ShipmentStatus, type UserDto } from '@warehoused/contracts';
import { Clock } from '../../platform/clock.js';
import { Commands } from '../../platform/commands.js';
import { DB, type Database, type Tx } from '../../platform/db.js';
import { DeviceEvents } from '../../platform/device-events.js';
import { assertVersion, conflict, DomainError, notFound } from '../../platform/errors.js';
import { changed, command, emit, EventBus } from '../../platform/events.js';
import { canSee, CurrentUser, IdempotencyKey, Route, ZodBody } from '../../platform/http.js';
import { shipments } from './schema.js';

type Row = typeof shipments.$inferSelect;
type Event<T extends DeviceEvent['type']> = Extract<DeviceEvent, { type: T }>;

/** The only moves a shipment can make. */
export const NEXT: Record<ShipmentStatus, ShipmentStatus | null> = {
  confirmed: 'picked', picked: 'loaded', loaded: 'in_transit', in_transit: 'delivered', delivered: null,
};
const STAMP = { confirmed: 'confirmedAt', picked: 'pickedAt', loaded: 'loadedAt', in_transit: 'departedAt', delivered: 'deliveredAt' } as const;

@Injectable()
export class ShipmentsService {
  constructor(@Inject(DB) private readonly database: Database, @Inject(Clock) private readonly clock: Clock, @Inject(EventBus) bus: EventBus, @Inject(DeviceEvents) devices: DeviceEvents) {
    devices.handle('order.received', (e, tx) => this.receive(tx, e));
    devices.handle('shipment.picked', async (e, tx) => {
      if ((await this.get(tx, e.shipmentId)).originSiteId) throw conflict('Our own sites report picking pallet by pallet');
      await this.advance(tx, e.shipmentId, 'picked', e.at);
    });
    bus.on('shipment.staged.v1', 'shipments.staged', async ({ shipmentId }, tx) => {
      const s = await this.advance(tx, shipmentId, 'picked', this.clock.now());
      await command(tx, { type: 'truck.collect', truckId: s.truckId, siteId: s.originSiteId! });
    });
    devices.handle('shipment.collected', async (e, tx) => {
      const s = await this.get(tx, e.shipmentId);
      if (s.originSiteId) throw conflict('This shipment is loaded at one of our own sites');
      await this.advance(tx, s.id, 'loaded', e.at);
      await this.advance(tx, s.id, 'in_transit', e.at);
    });
    devices.handle('truck.delivered', async (e, tx) => {
      const s = await this.get(tx, e.shipmentId);
      if (s.destSiteId || s.truckId !== e.truckId) throw conflict('This truck cannot deliver that shipment outside the network');
      await this.advance(tx, s.id, 'delivered', e.at);
    });
    bus.on('shipment.allocated.v1', 'shipments.allocated', async (p, tx) => {
      if (!p.pallets) {
        await tx.delete(shipments).where(eq(shipments.id, p.shipmentId));
        return command(tx, { type: 'order.rejected', truckId: p.truckId, reason: 'No stock available to allocate' });
      }
      const row = await this.save(tx, p.shipmentId, { pallets: p.pallets, weightKg: p.weightKg });
      await emit(tx, 'shipment.confirmed.v1', { shipment: ShipmentDto.parse(row) });
      await command(tx, { type: 'order.accepted', truckId: row.truckId, shipmentId: row.id, originSiteId: row.originSiteId, destSiteId: row.destSiteId, pallets: row.pallets });
    });
    bus.on('visit.changed.v1', 'shipments.visit', async ({ visit }, tx) => {
      const at = this.clock.now();
      if (visit.state === 'complete' && visit.purpose === 'load') await this.advance(tx, visit.shipmentId, 'loaded', at);
      if (visit.state === 'complete' && visit.purpose === 'unload') await this.advance(tx, visit.shipmentId, 'delivered', at);
      if (visit.state === 'departed' && visit.purpose === 'load') await this.advance(tx, visit.shipmentId, 'in_transit', at);
    });
  }

  private async receive(tx: Tx, e: Event<'order.received'>) {
    if (!e.originSiteId && !e.destSiteId) throw new DomainError('invalid', 'An order needs one of our sites as origin or destination');
    if (e.originSiteId === e.destSiteId) throw new DomainError('invalid', 'Origin and destination are the same');
    if (await this.openForTruck(tx, e.truckId)) throw conflict(`${e.truckId} already has an open shipment`);
    const site = siteLayout((e.originSiteId ?? e.destSiteId)!), hall = e.hall ?? site.halls[0]!.code;
    if (!site.halls.some((h) => h.code === hall)) throw new DomainError('invalid', `${site.name} has no hall ${hall}`);
    const seq = await tx.execute(sql`select nextval('shipments.shipment_number') as n`) as unknown as { rows: { n: string }[] };
    const [row] = await tx.insert(shipments).values({
      id: `SHP-${seq.rows[0]!.n}`, customer: e.customer, carrier: e.carrier, truckId: e.truckId, originSiteId: e.originSiteId, destSiteId: e.destSiteId,
      origin: e.origin, destination: e.destination, hall, status: 'confirmed', pallets: e.pallets, dueAt: e.dueAt, confirmedAt: e.at,
    }).returning();
    await emit(tx, 'shipment.created.v1', { shipment: ShipmentDto.parse(row) });
  }

  private async save(tx: Tx, id: string, patch: Partial<Row>) {
    const [row] = await tx.update(shipments).set({ ...patch, version: sql`${shipments.version} + 1` }).where(eq(shipments.id, id)).returning();
    if (!row) throw notFound('Shipment', id);
    await changed(tx, 'shipment', row);
    return row;
  }

  async advance(tx: Tx, id: string, to: ShipmentStatus, at: string) {
    const row = await this.get(tx, id);
    if (NEXT[row.status] !== to) throw conflict(`${id} is ${row.status} and cannot become ${to}`);
    if (row.held && to !== 'picked') throw conflict(`${id} is on hold`);
    const saved = await this.save(tx, id, { status: to, [STAMP[to]]: at });
    if (to === 'delivered') await emit(tx, 'shipment.delivered.v1', { shipmentId: id, truckId: row.truckId });
    return saved;
  }

  async get(tx: Tx, id: string) {
    const [row] = await tx.select().from(shipments).where(eq(shipments.id, id));
    if (!row) throw notFound('Shipment', id);
    return row;
  }
  async openForTruck(tx: Tx, truckId: string) {
    const [row] = await tx.select().from(shipments).where(and(eq(shipments.truckId, truckId), ne(shipments.status, 'delivered')));
    return row ? ShipmentDto.parse(row) : null;
  }
  async open(tx: Tx = this.database.db) {
    return (await tx.select().from(shipments).where(ne(shipments.status, 'delivered'))).map((s) => ShipmentDto.parse(s));
  }

  async hold(tx: Tx, id: string, held: boolean, expectedVersion: number) {
    const row = await this.get(tx, id);
    assertVersion(row, expectedVersion);
    if (row.held === held) throw conflict(held ? `${id} is already on hold` : `${id} is not on hold`);
    if (!row.originSiteId || row.status === 'in_transit' || row.status === 'delivered') throw conflict('Only shipments that have not left our site can be held');
    const saved = await this.save(tx, id, { held });
    await emit(tx, 'shipment.hold_changed.v1', { shipmentId: id, held });
    return ShipmentDto.parse(saved);
  }

  /** Share of deliveries made by their due time. */
  async onTime(siteId: string, from: string, to: string) {
    const [r] = await this.database.db.select({
      total: sql<number>`count(*)::int`, onTime: sql<number>`count(*) filter (where ${shipments.deliveredAt} <= ${shipments.dueAt})::int`,
    }).from(shipments).where(and(sql`(${shipments.originSiteId} = ${siteId} or ${shipments.destSiteId} = ${siteId})`, sql`${shipments.deliveredAt} >= ${from} and ${shipments.deliveredAt} < ${to}`));
    return { total: r?.total ?? 0, pct: r?.total ? (r.onTime / r.total) * 100 : 100 };
  }

  async list(user: UserDto, limit: number) {
    const rows = await this.database.db.select().from(shipments).orderBy(desc(shipments.confirmedAt)).limit(limit * (user.sites ? 4 : 1));
    return rows.map((r) => ShipmentDto.parse(r)).filter((s) => this.visible(user, s)).slice(0, limit);
  }
  visible = (user: UserDto, s: ShipmentDto) => !user.sites || canSee(user, s.originSiteId) || canSee(user, s.destSiteId);
  async find(id: string) { return ShipmentDto.parse(await this.get(this.database.db, id)); }
  async search(q: string) {
    const like = `%${q}%`;
    const since = new Date(this.clock.ms() - 7 * 864e5).toISOString();
    const rows = await this.database.db.select().from(shipments)
      .where(and(gte(shipments.confirmedAt, since), or(ilike(shipments.id, like), ilike(shipments.customer, like), ilike(shipments.destination, like))))
      .orderBy(desc(shipments.confirmedAt)).limit(12);
    return rows.map((r) => ShipmentDto.parse(r));
  }
}

@ApiTags('shipments')
@Controller('api/v1/shipments')
class ShipmentsController {
  constructor(@Inject(ShipmentsService) private readonly service: ShipmentsService, @Inject(Commands) private readonly commands: Commands) {}

  @Get() @Route('Latest shipments', 'viewer', { returns: z.array(ShipmentDto) })
  list(@CurrentUser() user: UserDto) { return this.service.list(user, 100); }

  @Get(':id') @Route('One shipment', 'viewer', { returns: ShipmentDto })
  async one(@CurrentUser() user: UserDto, @Param('id') id: string) {
    const s = await this.service.find(id);
    if (!this.service.visible(user, s)) throw new DomainError('forbidden', 'You do not have access to this shipment');
    return s;
  }

  @Patch(':id/hold') @HttpCode(200) @Route('Hold or release a shipment', 'operator', { body: HoldBody, returns: ShipmentDto, command: true })
  async hold(@CurrentUser() user: UserDto, @Param('id') id: string, @ZodBody(HoldBody) body: z.infer<typeof HoldBody>, @IdempotencyKey() key: string | null) {
    const s = await this.service.find(id);
    return this.commands.run({ user, key, action: body.held ? 'shipment.hold' : 'shipment.release', target: id, siteId: s.originSiteId ?? s.destSiteId, detail: body },
      (tx) => this.service.hold(tx, id, body.held, body.expectedVersion));
  }
}

@Module({ controllers: [ShipmentsController], providers: [ShipmentsService], exports: [ShipmentsService] })
export class ShipmentsModule {}
export { seedShipments } from './seed.js';
