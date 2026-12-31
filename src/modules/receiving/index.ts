import { Controller, Get, HttpCode, Inject, Injectable, Module, Param, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { and, desc, eq, gt, ilike, lt, ne, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { ReceiptDto, ResolveBody, type ReceiptLineDto, type ShipmentDto, type UserDto } from '@warehoused/contracts';
import { Clock } from '../../platform/clock.js';
import { Commands } from '../../platform/commands.js';
import { DB, type Database, type Tx } from '../../platform/db.js';
import { conflict, notFound } from '../../platform/errors.js';
import { changed, emit, EventBus, type DomainEvents } from '../../platform/events.js';
import { assertSite, canSee, CurrentUser, IdempotencyKey, Route, ZodBody } from '../../platform/http.js';
import { InventoryModule, InventoryService } from '../inventory/index.js';
import { StorageModule, StorageService } from '../storage/index.js';
import { receipts } from './schema.js';

type Row = typeof receipts.$inferSelect;
const DONE: ReceiptLineDto['state'][] = ['stored', 'quarantined', 'missing', 'returned'];
/** Yard hours after which a quantity difference nobody looked at counts as accepted. */
const AUTO_ACCEPT_HOURS = 12;
const SYSTEM = 'system';

/** What was expected on a delivery, what really came, and what was decided about the difference. */
@Injectable()
export class ReceivingService {
  constructor(
    @Inject(DB) private readonly database: Database, @Inject(Clock) private readonly clock: Clock, @Inject(InventoryService) private readonly inventory: InventoryService,
    @Inject(StorageService) private readonly storage: StorageService, @Inject(EventBus) bus: EventBus,
  ) {
    bus.on('shipment.confirmed.v1', 'receiving.expect', ({ shipment }, tx) => this.expect(tx, shipment));
    bus.on('visit.docked.v1', 'receiving.docked', async ({ visit }, tx) => {
      if (visit.purpose !== 'unload') return;
      const [row] = await tx.select().from(receipts).where(eq(receipts.shipmentId, visit.shipmentId));
      if (row) await this.save(tx, row, { status: 'unloading', arrivedAt: this.clock.now() });
    });
    bus.on('hold.resolved.v1', 'receiving.hold', (decision, tx) => this.decided(tx, decision));
    bus.on('task.completed.v1', 'receiving.task', (done, tx) => this.follow(tx, done));
  }

  private async expect(tx: Tx, s: ShipmentDto) {
    if (!s.destSiteId) return;
    const lines = (await this.inventory.forShipment(tx, s.id)).map((p): ReceiptLineDto => ({ palletId: p.id, skuId: p.skuId, sku: p.sku, look: p.look, expected: p.units, counted: null, state: 'expected', issue: null, resolution: null }));
    const [row] = await tx.insert(receipts).values({ id: s.id.replace('SHP', 'RCP'), siteId: s.destSiteId, shipmentId: s.id, truckId: s.truckId, supplier: s.originSiteId ?? s.customer, lines, createdAt: this.clock.now() }).returning();
    await changed(tx, 'receipt', row);
  }

  private async save(tx: Tx, row: Row, patch: Partial<Row>) {
    const lines = patch.lines ?? row.lines, openIssues = lines.filter((l) => l.issue && !l.resolution).length;
    const [saved] = await tx.update(receipts).set({ ...patch, openIssues, version: row.version + 1 }).where(eq(receipts.id, row.id)).returning();
    const dto = await changed(tx, 'receipt', saved);
    if (openIssues !== row.openIssues) {
      const names = { short: 'short', over: 'over', damaged: 'damaged', missing: 'missing' };
      const detail = lines.filter((l) => l.issue && !l.resolution).map((l) => `${l.sku}: ${names[l.issue!]}`).join(', ');
      await emit(tx, 'receipt.issues.v1', { siteId: row.siteId, receiptId: row.id, open: openIssues, detail });
    }
    return dto;
  }
  private async line(tx: Tx, siteId: string, palletId: string) {
    const [row] = await tx.select().from(receipts).where(and(eq(receipts.siteId, siteId), ne(receipts.status, 'closed'), sql`${receipts.lines} @> ${JSON.stringify([{ palletId }])}::jsonb`));
    return row ?? null;
  }
  private async change(tx: Tx, row: Row, palletId: string, patch: Partial<ReceiptLineDto>) {
    const lines = row.lines.map((l) => (l.palletId === palletId ? { ...l, ...patch } : l)), at = this.clock.now();
    const all = (...states: ReceiptLineDto['state'][]) => lines.every((l) => states.includes(l.state) || DONE.includes(l.state));
    const status = all() ? 'closed' : all('checked') ? 'putaway' : all('checked', 'unloaded') ? 'checking' : 'unloading';
    return this.save(tx, row, { lines, status, ...((status === 'putaway' || status === 'closed') && !row.checkedAt && { checkedAt: at }), ...(status === 'closed' && { closedAt: at }) });
  }

  private async follow(tx: Tx, { task, actor, check, missing }: DomainEvents['task.completed.v1']) {
    if (!['unload', 'check', 'putaway', 'quarantine'].includes(task.kind)) return;
    const row = await this.line(tx, task.siteId, task.palletId);
    const request = (kind: 'check' | 'putaway' | 'quarantine') => {
      const from = task.kind === 'check' ? task.from : task.to!;
      return emit(tx, 'task.requested.v1', { task: { siteId: task.siteId, kind, palletId: task.palletId, from, to: kind === 'check' ? from : null, look: task.look, units: task.units } });
    };
    if (missing) { if (row) await this.change(tx, row, task.palletId, { state: 'missing', counted: 0, issue: 'missing' }); return; }
    if (task.kind === 'unload') { if (row) await this.change(tx, row, task.palletId, { state: 'unloaded' }); return request('check'); }
    if (task.kind === 'putaway') { if (row) await this.change(tx, row, task.palletId, { state: 'stored' }); return; }
    if (task.kind === 'quarantine') { if (row) await this.change(tx, row, task.palletId, { state: 'quarantined' }); return; }
    const p = await this.inventory.get(task.palletId, tx), { units, damaged } = check!;
    if (units !== p.units) await this.inventory.adjust(tx, p.id, units, `Counted on arrival, ${row?.id ?? 'delivery'}`, actor);
    if (row) await this.change(tx, row, p.id, { state: 'checked', counted: units, issue: damaged ? 'damaged' : units < p.units ? 'short' : units > p.units ? 'over' : null });
    await request(damaged ? 'quarantine' : 'putaway');
  }

  async resolve(tx: Tx, id: string, { palletId, action }: z.infer<typeof ResolveBody>, actor: string) {
    const row = await this.row(tx, id);
    const line = row.lines.find((l) => l.palletId === palletId);
    if (!line?.issue || line.resolution) throw conflict(`${palletId} has nothing left to decide`);
    if (line.issue === 'damaged') {
      if (action === 'accept') throw conflict('A damaged pallet is either released to stock or returned');
      if (line.state !== 'quarantined') throw conflict(`${palletId} is still on its way to quarantine`);
      if (action === 'release') await this.inventory.releaseHold(tx, palletId, actor); else await this.inventory.sendBack(tx, palletId, 'Returned to the supplier', actor);
    } else if (action !== 'accept') throw conflict('A quantity difference can only be accepted');
    const lines = row.lines.map((l) => (l === line ? { ...l, state: action === 'return' ? 'returned' as const : l.state, resolution: ({ accept: 'accepted', release: 'released', return: 'returned' } as const)[action] } : l));
    return this.save(tx, row, { lines });
  }

  /** Keeps things moving when nobody decides. Every step is recorded as done by the system. */
  async tick(tx: Tx) {
    const old = new Date(this.clock.ms() - AUTO_ACCEPT_HOURS * 36e5).toISOString();
    for (const row of await tx.select().from(receipts).where(and(gt(receipts.openIssues, 0), lt(receipts.checkedAt, old)))) {
      for (const l of row.lines) if (l.issue && l.issue !== 'damaged' && !l.resolution) await this.resolve(tx, row.id, { palletId: l.palletId, action: 'accept' }, SYSTEM);
    }
  }
  /** Quarantined goods can also be decided about on the pallet itself. */
  private async decided(tx: Tx, { palletId, action }: DomainEvents['hold.resolved.v1']) {
    const [row] = await tx.select().from(receipts).where(and(gt(receipts.openIssues, 0), sql`${receipts.lines} @> ${JSON.stringify([{ palletId, issue: 'damaged', resolution: null }])}::jsonb`));
    if (row) await this.save(tx, row, { lines: row.lines.map((l) => (l.palletId === palletId ? { ...l, state: action === 'returned' ? 'returned' as const : l.state, resolution: action } : l)) });
  }

  private async row(tx: Tx, id: string) {
    const [row] = await tx.select().from(receipts).where(eq(receipts.id, id));
    if (!row) throw notFound('Receipt', id);
    return row;
  }
  async get(id: string) { return ReceiptDto.parse(await this.row(this.database.db, id)); }
  async open() { return (await this.database.db.select().from(receipts).where(or(ne(receipts.status, 'closed'), gt(receipts.openIssues, 0))).orderBy(desc(receipts.id))).map((r) => ReceiptDto.parse(r)); }
  async list(siteId: string) { return (await this.database.db.select().from(receipts).where(eq(receipts.siteId, siteId)).orderBy(desc(receipts.id)).limit(50)).map((r) => ReceiptDto.parse(r)); }
  async search(q: string) { return (await this.database.db.select().from(receipts).where(or(ilike(receipts.id, `%${q}%`), ilike(receipts.supplier, `%${q}%`))).orderBy(desc(receipts.id)).limit(6)).map((r) => ReceiptDto.parse(r)); }
}

@ApiTags('receiving')
@Controller('api/v1/receipts')
class ReceivingController {
  constructor(@Inject(ReceivingService) private readonly service: ReceivingService, @Inject(Commands) private readonly commands: Commands) {}

  @Get() @Route('Deliveries: open ones, or the latest 50 of one site', 'viewer', { returns: z.array(ReceiptDto) })
  async list(@CurrentUser() user: UserDto, @Query('siteId') siteId = '') {
    if (!siteId) return (await this.service.open()).filter((r) => canSee(user, r.siteId));
    assertSite(user, siteId);
    return this.service.list(siteId);
  }
  @Get(':id') @Route('One delivery', 'viewer', { returns: ReceiptDto })
  async one(@CurrentUser() user: UserDto, @Param('id') id: string) {
    const r = await this.service.get(id);
    assertSite(user, r.siteId);
    return r;
  }
  @Post(':id/resolve') @HttpCode(200) @Route('Decide about a difference or a damaged pallet', 'operator', { body: ResolveBody, returns: ReceiptDto, command: true })
  async resolve(@CurrentUser() user: UserDto, @Param('id') id: string, @ZodBody(ResolveBody) body: z.infer<typeof ResolveBody>, @IdempotencyKey() key: string | null) {
    const { siteId } = await this.service.get(id);
    return this.commands.run({ user, key, action: `receipt.${body.action}`, target: id, siteId, detail: body }, (tx) => this.service.resolve(tx, id, body, user.email));
  }
}

@Module({ imports: [InventoryModule, StorageModule], controllers: [ReceivingController], providers: [ReceivingService], exports: [ReceivingService] })
export class ReceivingModule {}
