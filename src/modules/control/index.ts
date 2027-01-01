import { Controller, Get, HttpCode, Inject, Injectable, Module, Param, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { and, asc, desc, eq, gte, ilike, ne, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  CountBody, CountDecisionBody, CountDto, countTolerance, DamageBody, HOLD_SLOTS, HoldDecisionBody, PalletDto, placeName, ROLE_RANK, siteIds, siteLayout, type UserDto,
} from '@warehoused/contracts';
import { Clock } from '../../platform/clock.js';
import { Commands } from '../../platform/commands.js';
import { DB, type Database, type Tx } from '../../platform/db.js';
import { assertVersion, conflict, DomainError, notFound } from '../../platform/errors.js';
import { changed, command, emit, EventBus, type DomainEvents } from '../../platform/events.js';
import { assertSite, canSee, CurrentUser, IdempotencyKey, Route, ZodBody } from '../../platform/http.js';
import { InventoryModule, InventoryService } from '../inventory/index.js';
import { StorageModule, StorageService } from '../storage/index.js';
import { counts } from './schema.js';

type Row = typeof counts.$inferSelect;
const SYSTEM = 'system';
/** Quarantine spots that stay free for goods arriving damaged. */
const HOLD_SPARE = 2;
/** Counts per site that may wait for a manager before a demo nobody looks after settles the oldest. */
const REVIEWS_WAITING = 5;

/** Keeps the records true: counts, refills, damage, expiry and what happens to goods in quarantine. */
@Injectable()
export class ControlService {
  private readonly expiredAt = new Map<string, number>();
  constructor(
    @Inject(DB) private readonly database: Database, @Inject(Clock) private readonly clock: Clock, @Inject(InventoryService) private readonly inventory: InventoryService,
    @Inject(StorageService) private readonly storage: StorageService, @Inject(EventBus) bus: EventBus,
  ) {
    bus.on('task.completed.v1', 'control.task', async (done, tx) => { await this.follow(tx, done); });
    bus.on('face.changed.v1', 'control.refill', ({ siteId, skuId, urgent }, tx) => this.inventory.refill(tx, siteId, skuId, urgent));
  }

  // ---------------------------------------------------------- counts
  private async save(tx: Tx, row: Row, patch: Partial<Row>) {
    const [saved] = await tx.update(counts).set({ ...patch, version: row.version + 1 }).where(eq(counts.id, row.id)).returning();
    if ((row.status === 'review') !== (saved!.status === 'review')) {
      await emit(tx, 'count.review.v1', { siteId: row.siteId, countId: row.id, open: saved!.status === 'review', detail: `${row.sku} in ${placeName(row.placeId)}: ${saved!.counted} counted, ${saved!.expected} expected` });
    }
    return changed(tx, 'count', saved);
  }
  private async row(tx: Tx, id: string) {
    const [row] = await tx.select().from(counts).where(eq(counts.id, id));
    if (!row) throw notFound('Count', id);
    return row;
  }
  async start(tx: Tx, palletId: string, reason: CountDto['reason']) {
    const p = await this.inventory.lock(tx, palletId), full = (await this.inventory.skus(tx)).find((s) => s.id === p.skuId)!.unitsPerPallet;
    const res = await tx.execute(sql`select nextval('control.count_number') as n`) as unknown as { rows: { n: string }[] };
    const [row] = await tx.insert(counts).values({
      id: `CNT-${res.rows[0]!.n}`, siteId: p.siteId!, placeId: p.placeId!, palletId, skuId: p.skuId, sku: p.sku, unitsPerPallet: full, reason, openedAt: this.clock.now(),
    }).returning();
    const dto = await changed(tx, 'count', row);
    await this.send(tx, p, reason === 'requested');
    return dto;
  }
  private send(tx: Tx, p: PalletDto, first: boolean) {
    return emit(tx, 'task.requested.v1', { task: { siteId: p.siteId!, kind: 'count', palletId: p.id, from: { type: 'place', placeId: p.placeId! }, to: null, look: p.look, units: p.units, priority: first ? 1 : 0 } });
  }
  async request(tx: Tx, placeId: string) {
    const palletId = await this.storage.standing(tx, placeId);
    if (!palletId) throw conflict(`${placeName(placeId)} is empty`);
    return this.start(tx, palletId, 'requested');
  }

  private async follow(tx: Tx, { task, actor, count }: DomainEvents['task.completed.v1']) {
    if (task.kind !== 'count' || count === undefined) return;
    const [row] = await tx.select().from(counts).where(and(eq(counts.palletId, task.palletId), ne(counts.status, 'done')));
    if (!row) return;
    const p = await this.inventory.get(task.palletId, tx), off = Math.abs(count - p.units), seen = { expected: p.units, counted: count, actor };
    if (!off) return this.finish(tx, row, { ...seen, outcome: 'match' });
    if (off <= countTolerance(p.units) && count > 0) {
      await this.inventory.settle(tx, p.id, count, `Counted, ${row.id}`, actor);
      return this.finish(tx, row, { ...seen, outcome: 'adjusted' });
    }
    if (row.status === 'counting') {
      // The second count is blind too, so what was expected stays hidden.
      await this.save(tx, row, { counted: count, actor, status: 'recount' });
      return this.send(tx, p, true);
    }
    return this.save(tx, row, { ...seen, status: 'review' });
  }
  private async finish(tx: Tx, row: Row, patch: Partial<Row>) {
    if ((await this.inventory.get(row.palletId, tx)).status !== 'missing') await this.inventory.unlock(tx, row.palletId);
    return this.save(tx, row, { ...patch, status: 'done', closedAt: this.clock.now() });
  }
  async decide(tx: Tx, id: string, { approve, expectedVersion }: z.infer<typeof CountDecisionBody>, actor: string) {
    const row = await this.row(tx, id);
    assertVersion(row, expectedVersion);
    if (row.status !== 'review') throw conflict(`${id} is not waiting for a decision`);
    if (approve) {
      await this.inventory.settle(tx, row.palletId, row.counted!, `Count approved, ${id}`, actor);
      return this.finish(tx, row, { outcome: 'approved', actor });
    }
    await this.finish(tx, row, { outcome: 'rejected', actor });
    return this.start(tx, row.palletId, 'requested');
  }

  // ---------------------------------------------------------- quarantine
  async resolve(tx: Tx, id: string, action: z.infer<typeof HoldDecisionBody>['action'], actor: string, expectedVersion?: number) {
    if (expectedVersion !== undefined) assertVersion(await this.inventory.get(id, tx), expectedVersion);
    const saved = action === 'release' ? await this.inventory.releaseHold(tx, id, actor) : action === 'return' ? await this.inventory.sendBack(tx, id, 'Returned to the supplier', actor) : await this.inventory.writeOff(tx, id, 'Written off', actor);
    return saved;
  }
  private async expire(tx: Tx) {
    for (const p of await this.inventory.expired(tx)) await this.inventory.block(tx, p.id, 'expired', `Lot ${p.lot} expired`, SYSTEM);
    for (const siteId of siteIds()) {
      const n = await this.inventory.expiredHolds(tx, siteId);
      if (n === (this.expiredAt.get(siteId) ?? -1)) continue;
      this.expiredAt.set(siteId, n);
      await emit(tx, 'holds.changed.v1', { siteId, expired: n });
    }
  }

  /** Rules that depend on time. Every step is recorded as done by the system. */
  async tick(tx: Tx) {
    await this.expire(tx);
    for (const siteId of siteIds()) {
      const [open] = await tx.select({ n: sql<number>`count(*)::int` }).from(counts).where(and(eq(counts.siteId, siteId), eq(counts.reason, 'scheduled'), or(eq(counts.status, 'counting'), eq(counts.status, 'recount'))));
      if (!open!.n) { const due = await this.inventory.dueForCount(tx, siteId); if (due) await this.start(tx, due, 'scheduled'); }
      const waiting = await tx.select().from(counts).where(and(eq(counts.siteId, siteId), eq(counts.status, 'review'))).orderBy(asc(counts.openedAt), asc(counts.id));
      if (waiting.length > REVIEWS_WAITING) await this.decide(tx, waiting[0]!.id, { approve: true, expectedVersion: waiting[0]!.version }, SYSTEM);
      // Nobody may be watching a demo, and deliveries stop when damaged goods have nowhere to go.
      for (const hall of siteLayout(siteId).halls) {
        const held = await this.storage.held(tx, siteId, hall.code);
        if (held.length < HOLD_SLOTS - HOLD_SPARE) continue;
        const oldest = await this.inventory.get(held[0]!, tx);
        if (oldest.hold?.reason === 'expired') await this.inventory.writeOff(tx, oldest.id, 'Quarantine was full, oldest pallet written off', SYSTEM);
        else await this.inventory.sendBack(tx, oldest.id, 'Quarantine was full, oldest pallet returned', SYSTEM);
      }
    }
  }

  // ---------------------------------------------------------- demo incidents
  async damageSomething(tx: Tx, siteId: string, actor: string) {
    const p = await this.inventory.anyStored(tx, siteId);
    return this.inventory.block(tx, p.id, 'damaged', 'Hit by a fork', actor);
  }
  async expireLot(tx: Tx, siteId: string) {
    const { palletId } = await this.inventory.expireLot(tx, siteId);
    await this.expire(tx);
    return palletId;
  }
  /** Takes cases off a pallet without telling the records, then has it counted. */
  async miscount(tx: Tx, siteId: string) {
    const p = await this.inventory.anyStored(tx, siteId);
    await command(tx, { type: 'demo.disturb', palletId: p.id, units: Math.floor(p.units * 0.8) });
    return this.start(tx, p.id, 'requested');
  }

  // ---------------------------------------------------------- reads
  async open() { return (await this.database.db.select().from(counts).where(ne(counts.status, 'done')).orderBy(desc(counts.openedAt))).map((c) => CountDto.parse(c)); }
  async list(siteId: string, since?: string) { return (await this.database.db.select().from(counts).where(and(eq(counts.siteId, siteId), since ? gte(counts.openedAt, since) : undefined)).orderBy(desc(counts.openedAt), desc(counts.id)).limit(50)).map((c) => CountDto.parse(c)); }
  async get(id: string) { return CountDto.parse(await this.row(this.database.db, id)); }
  async search(q: string) { return (await this.database.db.select().from(counts).where(ilike(counts.id, `%${q}%`)).orderBy(desc(counts.id)).limit(6)).map((c) => CountDto.parse(c)); }
}

@ApiTags('control')
@Controller('api/v1')
class ControlController {
  constructor(@Inject(ControlService) private readonly service: ControlService, @Inject(InventoryService) private readonly inventory: InventoryService, @Inject(StorageService) private readonly storage: StorageService, @Inject(Commands) private readonly commands: Commands) {}

  @Get('counts') @Route('Counts: open ones, or the latest 50 of one site', 'viewer', { returns: z.array(CountDto) })
  async list(@CurrentUser() user: UserDto, @Query('siteId') siteId = '') {
    if (!siteId) return (await this.service.open()).filter((c) => canSee(user, c.siteId));
    assertSite(user, siteId);
    return this.service.list(siteId);
  }
  @Get('counts/:id') @Route('One count', 'viewer', { returns: CountDto })
  async one(@CurrentUser() user: UserDto, @Param('id') id: string) {
    const c = await this.service.get(id);
    assertSite(user, c.siteId);
    return c;
  }
  @Post('counts') @HttpCode(200) @Route('Have a position counted', 'operator', { body: CountBody, returns: CountDto, command: true })
  async request(@CurrentUser() user: UserDto, @ZodBody(CountBody) body: z.infer<typeof CountBody>, @IdempotencyKey() key: string | null) {
    const { siteId } = await this.storage.place(body.placeId);
    return this.commands.run({ user, key, action: 'count.request', target: body.placeId, siteId }, (tx) => this.service.request(tx, body.placeId));
  }
  @Post('counts/:id/decide') @HttpCode(200) @Route('Accept what was counted, or have it counted again', 'manager', { body: CountDecisionBody, returns: CountDto, command: true })
  async decide(@CurrentUser() user: UserDto, @Param('id') id: string, @ZodBody(CountDecisionBody) body: z.infer<typeof CountDecisionBody>, @IdempotencyKey() key: string | null) {
    const { siteId } = await this.service.get(id);
    return this.commands.run({ user, key, action: body.approve ? 'count.approve' : 'count.reject', target: id, siteId, detail: body }, (tx) => this.service.decide(tx, id, body, user.email));
  }

  @Post('pallets/:id/damage') @HttpCode(200) @Route('Report a damaged pallet', 'operator', { body: DamageBody, returns: PalletDto, command: true })
  async damage(@CurrentUser() user: UserDto, @Param('id') id: string, @ZodBody(DamageBody) body: z.infer<typeof DamageBody>, @IdempotencyKey() key: string | null) {
    const p = await this.inventory.get(id);
    assertSite(user, p.siteId);
    return this.commands.run({ user, key, action: 'pallet.damage', target: id, siteId: p.siteId, detail: body }, (tx) => this.inventory.block(tx, id, 'damaged', body.note, user.email, body.expectedVersion));
  }
  @Post('pallets/:id/hold') @HttpCode(200) @Route('Release, return or write off a pallet in quarantine. Writing off needs a manager.', 'operator', { body: HoldDecisionBody, returns: PalletDto, command: true })
  async hold(@CurrentUser() user: UserDto, @Param('id') id: string, @ZodBody(HoldDecisionBody) body: z.infer<typeof HoldDecisionBody>, @IdempotencyKey() key: string | null) {
    const p = await this.inventory.get(id);
    assertSite(user, p.siteId);
    if (body.action === 'write_off' && ROLE_RANK[user.role] < ROLE_RANK.manager) throw new DomainError('forbidden', 'Only a manager can write off stock');
    return this.commands.run({ user, key, action: `pallet.${body.action}`, target: id, siteId: p.siteId, detail: body }, (tx) => this.service.resolve(tx, id, body.action, user.email, body.expectedVersion));
  }
}

@Module({ imports: [InventoryModule, StorageModule], controllers: [ControlController], providers: [ControlService], exports: [ControlService] })
export class ControlModule {}
