import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { countTolerance, freshness, parsePlace, PICK_FACES, type AisleDto, type AlertDto, type CountDto, type InteriorDto, type MovementDto, type PalletDto, type PlaceDto, type ReceiptDto, type StockLineDto, type TaskDto } from '@warehoused/contracts';
import { DemoService } from '../src/demo.js';
import { InventoryService } from '../src/modules/inventory/index.js';
import { UnitOfWork } from '../src/platform/events.js';
import { start, type Harness } from './helpers.js';

let h: Harness, manager: string, operator: string;
beforeAll(async () => { h = await start(); manager = await h.login('manager'); operator = await h.login('operator'); });
afterAll(() => h.close());

type Report = Parameters<Harness['work']>[1];
const get = async <T>(path: string, cookie = manager) => (await h.request('GET', `/api/v1/${path}`, { cookie })).body as T;
const send = (path: string, body: unknown, cookie = manager, method = 'POST') => h.request(method, `/api/v1/${path}`, { cookie, body });
const pallet = (id: string) => get<PalletDto>(`pallets/${id}`);
const interior = (id: string) => get<InteriorDto>(`sites/${id}/interior`);
const stored = async (siteId: string, q: string) => (await get<PalletDto[]>(`pallets?siteId=${siteId}&q=${q}`)).filter((p) => p.status === 'stored' && !p.counting);
const line = async (siteId: string, skuId: string) => (await get<StockLineDto[]>('inventory')).find((l) => l.siteId === siteId && l.skuId === skuId)!;
const rows = async <T>(q: ReturnType<typeof sql>) => (await h.database.db.execute(q) as unknown as { rows: T[] }).rows;
const lastCommand = async () => (await h.bootstrap()).lastCommandId;
/** Does all the work ordered since a moment. */
const workSince = async (id: number, report?: Report) => h.work({ results: [], commands: (await h.request('GET', `/device/v1/commands?after=${id}`, { headers: h.auth })).body }, report);
const only = (palletId: string, result: ReturnType<NonNullable<Report>>): Report => (t) => (t.palletId === palletId ? result : undefined);

async function consistent() {
  expect(await rows(sql`select p.id from inventory.pallets p left join storage.places s on s.id = p.place_id and s.pallet_id = p.id and s.status = 'occupied' where p.place_id is not null and s.id is null`)).toEqual([]);
  expect(await rows(sql`select s.id from storage.places s left join inventory.pallets p on p.id = s.pallet_id where s.status <> 'free' and p.id is null`)).toEqual([]);
  expect(await rows(sql`select id from inventory.pallets where units < promised or promised < 0`)).toEqual([]);
  expect(await rows(sql`select error from platform.outbox where error is not null`)).toEqual([]);
}

describe('cycle counts', () => {
  const count = async (palletId: string, cookie = operator) => { const p = await pallet(palletId), last = await lastCommand(), res = await send('counts', { placeId: p.placeId }, cookie); return { p, last, res, c: res.body as CountDto }; };
  it('are blind, and lock the pallet until they are done', async () => {
    const [target] = await stored('WH-01', 'Cola'), { p, last, c } = await count(target!.id);
    expect(c).toMatchObject({ status: 'counting', expected: null, counted: null });
    const locked = await pallet(p.id);
    expect(locked.counting).toBe(true);
    expect((await send(`pallets/${p.id}/putaway`, { placeId: 'WH-01-DA0102', expectedVersion: locked.version })).status).toBe(409);
    expect((await send(`pallets/${p.id}/move`, { to: 7, expectedVersion: locked.version })).status).toBe(409);
    expect((await send(`pallets/${p.id}/damage`, { note: '', expectedVersion: locked.version })).status).toBe(409);
    expect((await send('counts', { placeId: p.placeId })).status).toBe(409);
    await workSince(last);
    expect(await get(`counts/${c.id}`)).toMatchObject({ status: 'done', outcome: 'match', expected: p.units, counted: p.units });
    expect(await pallet(p.id)).toMatchObject({ counting: false, units: p.units });
    await consistent();
  });
  it('correct a small difference and record why', async () => {
    const [target] = await stored('WH-01', 'Cola'), { p, last, c } = await count(target!.id), units = p.units - countTolerance(p.units), before = await line('WH-01', p.skuId);
    await workSince(last, only(p.id, { units }));
    expect(await get(`counts/${c.id}`)).toMatchObject({ outcome: 'adjusted' });
    expect((await pallet(p.id)).units).toBe(units);
    expect((await line('WH-01', p.skuId)).units).toBe(before.units - countTolerance(p.units));
    expect((await get<MovementDto[]>(`movements?siteId=WH-01&palletId=${p.id}`))[0]).toMatchObject({ kind: 'adjust', unitDelta: units - p.units, reason: `Counted, ${c.id}` });
  });
  it('ask for a second count and a manager when the difference is large', async () => {
    const [target] = await stored('WH-02', 'Rice'), { p, last, c } = await count(target!.id), units = Math.floor(p.units / 2);
    let seen = 0;
    await workSince(last, (t) => (t.palletId === p.id ? (seen++ ? { skip: true } : { units }) : undefined));
    const hidden = await get<CountDto>(`counts/${c.id}`);
    expect(hidden).toMatchObject({ status: 'recount', expected: null, counted: units });
    expect((await pallet(p.id)).units).toBe(p.units);
    const again = (await h.bootstrap()).tasks.find((t) => t.palletId === p.id)!;
    await h.device({ type: 'pallet.counted', taskId: again.id, forkliftId: again.forkliftId!, units });
    const review = await get<CountDto>(`counts/${c.id}`);
    expect(review).toMatchObject({ status: 'review', expected: p.units, counted: units });
    expect((await get<AlertDto[]>('alerts')).some((a) => a.kind === 'count_review' && a.entity.id === c.id)).toBe(true);
    expect((await send(`counts/${c.id}/decide`, { approve: true, expectedVersion: review.version }, operator)).status).toBe(403);
    expect((await send(`counts/${c.id}/decide`, { approve: true, expectedVersion: review.version })).body).toMatchObject({ status: 'done', outcome: 'approved' });
    expect(await pallet(p.id)).toMatchObject({ units, counting: false });
    expect((await get<AlertDto[]>('alerts')).some((a) => a.entity.id === c.id)).toBe(false);
    await consistent();
  });
  it('count again when the manager does not believe it, and free the position when nothing is there', async () => {
    const [target] = await stored('WH-02', 'Rice'), { p, last, c } = await count(target!.id), before = await line('WH-02', p.skuId);
    await workSince(last, only(p.id, { units: 0 }));
    const next = await lastCommand(), again = (await send(`counts/${c.id}/decide`, { approve: false, expectedVersion: (await get<CountDto>(`counts/${c.id}`)).version })).body as CountDto;
    expect(again.id).not.toBe(c.id);
    await workSince(next, only(p.id, { units: 0 }));
    expect((await send(`counts/${again.id}/decide`, { approve: true, expectedVersion: (await get<CountDto>(`counts/${again.id}`)).version })).status).toBe(200);
    expect(await pallet(p.id)).toMatchObject({ status: 'missing', placeId: null });
    expect(await line('WH-02', p.skuId)).toMatchObject({ pallets: before.pallets - 1, units: before.units - p.units });
    await consistent();
  });
  it('do not pile up when no manager is there', async () => {
    const targets = (await stored('WH-05', 'Rice')).slice(0, 6), ids: string[] = [];
    for (const t of targets) ids.push(((await send('counts', { placeId: t.placeId })).body as CountDto).id);
    const wrong = new Set(targets.map((t) => t.id));
    await h.settle('WH-05', (t) => (wrong.has(t.palletId) ? { units: 1 } : undefined));
    expect((await Promise.all(ids.map((id) => get<CountDto>(`counts/${id}`)))).every((c) => c.status === 'review')).toBe(true);
    await h.device({ type: 'order.received', truckId: 'TRK-2255', carrier: 'T', customer: 'C', originSiteId: 'WH-04', destSiteId: null, origin: 'x', destination: 'y', pallets: 1, dueAt: new Date(Date.now() + 36e5).toISOString() });
    await h.app.get(DemoService).tick();
    expect(await get(`counts/${ids[0]}`)).toMatchObject({ status: 'done', outcome: 'approved', actor: 'system' });
    expect(await get(`counts/${ids[1]}`)).toMatchObject({ status: 'review' });
    await consistent();
  });
  it('start by themselves for positions that are due', async () => {
    await h.database.db.execute(sql`update inventory.pallets set counted_at = now() - interval '90 days' where id = (select id from inventory.pallets where site_id = 'WH-04' and status = 'stored' order by id limit 1)`);
    await h.device({ type: 'order.received', truckId: 'TRK-2269', carrier: 'T', customer: 'C', originSiteId: 'WH-05', destSiteId: null, origin: 'x', destination: 'y', pallets: 1, dueAt: new Date(Date.now() + 36e5).toISOString() });
    await h.app.get(DemoService).tick();
    expect((await get<CountDto[]>('counts?siteId=WH-04')).filter((c) => c.reason === 'scheduled').length).toBeGreaterThan(0);
  });
});

describe('damage and quarantine', () => {
  it('takes a reported pallet out of stock at once, then a manager writes it off', async () => {
    const p = (await stored('WH-01', 'Pasta'))[0]!, before = await line('WH-01', p.skuId), last = await lastCommand();
    expect((await send(`pallets/${p.id}/damage`, { note: 'Wrap torn', expectedVersion: p.version }, operator)).body).toMatchObject({ status: 'blocked', hold: { reason: 'damaged', note: 'Wrap torn' } });
    expect((await line('WH-01', p.skuId)).pallets).toBe(before.pallets - 1);
    await workSince(last);
    const held = await pallet(p.id);
    expect(held.status).toBe('quarantine');
    expect(parsePlace(held.placeId!).kind).toBe('hold');
    expect((await line('WH-01', p.skuId)).pallets).toBe(before.pallets - 1);
    expect((await send(`pallets/${p.id}/hold`, { action: 'write_off', expectedVersion: held.version }, operator)).status).toBe(403);
    expect((await send(`pallets/${p.id}/hold`, { action: 'write_off', expectedVersion: held.version })).body).toMatchObject({ status: 'written_off', placeId: null });
    expect((await get<MovementDto[]>(`movements?siteId=WH-01&palletId=${p.id}`)).map((m) => m.kind)).toEqual(['write_off', 'quarantine', 'block']);
    await consistent();
  });
  it('releases a pallet that turns out to be fine', async () => {
    const p = (await stored('WH-01', 'Pasta'))[0]!, before = await line('WH-01', p.skuId), last = await lastCommand();
    await send(`pallets/${p.id}/damage`, { note: '', expectedVersion: p.version }, operator);
    await workSince(last);
    const next = await lastCommand();
    expect((await send(`pallets/${p.id}/hold`, { action: 'release', expectedVersion: (await pallet(p.id)).version }, operator)).status).toBe(200);
    await workSince(next);
    expect(await pallet(p.id)).toMatchObject({ status: 'stored', hold: null });
    expect((await line('WH-01', p.skuId)).pallets).toBe(before.pallets);
  });
  it('fetches a damaged pallet from the yard too', async () => {
    const p = (await get<PalletDto[]>('pallets?siteId=WH-02&q=PAL')).find((x) => x.status === 'staged')!, last = await lastCommand();
    expect((await send(`pallets/${p.id}/damage`, { note: 'Rain', expectedVersion: p.version })).status).toBe(200);
    await workSince(last);
    expect(await pallet(p.id)).toMatchObject({ status: 'quarantine', slot: null });
    await consistent();
  });
  it('settles the delivery when goods that arrived damaged are written off', async () => {
    const d = await h.deliver('TRK-2101', 'WH-05', 1);
    await h.work(d.docked, (t) => (t.kind === 'check' ? { damaged: true } : undefined));
    const id = (await get<ReceiptDto>(`receipts/${d.receiptId}`)).lines[0]!.palletId;
    expect((await send(`pallets/${id}/hold`, { action: 'write_off', expectedVersion: (await pallet(id)).version })).status).toBe(200);
    expect(await get(`receipts/${d.receiptId}`)).toMatchObject({ openIssues: 0, lines: [{ resolution: 'written_off' }] });
  });
});

describe('expiry', () => {
  it('blocks an expired lot, never ships it, and lets only a manager write it off', async () => {
    const last = await lastCommand(), { id } = (await send('demo/incident', { siteId: 'WH-03', kind: 'lot_expired' })).body as { id: string }, p = await pallet(id);
    expect(p).toMatchObject({ status: 'blocked', hold: { reason: 'expired' } });
    expect((await get<AlertDto[]>('alerts')).some((a) => a.kind === 'stock_expired' && a.siteId === 'WH-03')).toBe(true);
    await workSince(last);
    const held = await pallet(id);
    for (const action of ['release', 'return']) expect((await send(`pallets/${id}/hold`, { action, expectedVersion: held.version })).status).toBe(409);
    const lot = await rows<{ id: string }>(sql`select id from inventory.pallets where lot = ${p.lot} and status = 'quarantine'`);
    for (const x of lot) expect((await send(`pallets/${x.id}/hold`, { action: 'write_off', expectedVersion: (await pallet(x.id)).version })).status).toBe(200);
    await h.device({ type: 'order.received', truckId: 'TRK-2262', carrier: 'T', customer: 'C', originSiteId: 'WH-05', destSiteId: null, origin: 'x', destination: 'y', pallets: 1, dueAt: new Date(Date.now() + 36e5).toISOString() });
    await h.app.get(DemoService).tick();
    expect((await get<AlertDto[]>('alerts')).some((a) => a.kind === 'stock_expired' && a.siteId === 'WH-03')).toBe(false);
  });
  it('ships what expires first, and nothing that is too close to its date', async () => {
    const life = new Map((await interior('WH-03')).skus.map((s) => [s.id, s.shelfDays]));
    // Make the oldest milk too short to sell, then order until milk is chosen.
    await h.database.db.execute(sql`update inventory.pallets set expires_at = now() + interval '1 hour' where id = (select id from inventory.pallets where site_id = 'WH-03' and sku_id = 'MLK-1L' and status = 'stored' order by expires_at limit 1)`);
    for (const truckId of ['TRK-2108', 'TRK-2115', 'TRK-2122', 'TRK-2129', 'TRK-2136']) {
      const left = await rows<{ sku_id: string; expires_at: string | null; id: string }>(sql`select id, sku_id, expires_at from inventory.pallets where site_id = 'WH-03' and status = 'stored' and not counting`);
      const order = await h.device({ type: 'order.received', truckId, hall: 'C', carrier: 'T', customer: 'C', originSiteId: 'WH-03', destSiteId: null, origin: 'x', destination: 'y', pallets: 3, dueAt: new Date(Date.now() + 36e5).toISOString() });
      const accepted = order.commands.map((c) => c.body).find((c) => c.type === 'order.accepted') as { shipmentId: string };
      for (const chosen of await rows<{ sku_id: string; expires_at: string | null }>(sql`select sku_id, expires_at from inventory.pallets where shipment_id = ${accepted.shipmentId} and sku_id <> 'MIX'`)) {
        if (!chosen.expires_at) continue;
        const at = new Date(chosen.expires_at).toISOString();
        expect(freshness(at, life.get(chosen.sku_id)!, Date.now())).toBe('good');
        const skipped = left.filter((l) => l.sku_id === chosen.sku_id && l.expires_at && Date.parse(l.expires_at) < Date.parse(at) && freshness(new Date(l.expires_at).toISOString(), life.get(l.sku_id)!, Date.now()) === 'good');
        const taken = new Set((await rows<{ id: string }>(sql`select id from inventory.pallets where shipment_id = ${accepted.shipmentId}`)).map((r) => r.id));
        expect(skipped.filter((s) => !taken.has(s.id))).toEqual([]);
      }
      await h.work(order);
    }
  });
});

describe('loose cases', () => {
  const faces = async (siteId: string) => (await interior(siteId)).places.filter((p) => p.face);
  it('are picked from faces on the ground floor, more of them for products that sell fast', async () => {
    for (const siteId of ['WH-01', 'WH-02', 'WH-03', 'WH-04', 'WH-05']) {
      const { aisles, skus } = await interior(siteId), all = await faces(siteId);
      expect(all.length).toBeGreaterThan(4);
      for (const f of all) { const at = parsePlace(f.id); expect(at.kind === 'rack' && at.level === 1 && aisles.find((a) => a.letter === at.aisle)!.picks).toBe(true); }
      for (const id of new Set(all.map((f) => f.face))) expect(all.filter((f) => f.face === id)).toHaveLength(PICK_FACES[skus.find((x) => x.id === id)!.speed]);
    }
  });
  it('leave the open pallet, join a mixed pallet, and are loaded with the rest', async () => {
    let mix: PalletDto | undefined, truck = 0, visit: Awaited<ReturnType<Harness['arrive']>>;

    let taken: PalletDto[];
    do {
      visit = await h.arrive(`TRK-${2143 + truck++ * 7}`, 'WH-02', 4);
      taken = await Promise.all((await rows<{ id: string }>(sql`select id from inventory.pallets where shipment_id = ${visit.shipmentId}`)).map((r) => pallet(r.id)));
      mix = taken.find((p) => p.contents);
    } while (!mix && truck < 4);
    expect(mix).toMatchObject({ status: 'ready' });
    expect(mix!.contents!.length).toBeGreaterThan(1);
    expect(mix!.contents!.every((l) => l.lot)).toBe(true);
    expect(mix!.units).toBe(mix!.contents!.reduce((n, l) => n + l.units, 0));
    const moved = (await get<MovementDto[]>('movements?siteId=WH-02')).filter((m) => m.kind === 'case' && m.to === mix!.id);
    expect(moved.reduce((n, m) => n - m.unitDelta, 0)).toBe(mix!.units);
    const onHand = (await get<{ siteId: string; stockOnHand: number }[]>('kpis')).find((k) => k.siteId === 'WH-02')!.stockOnHand;
    expect(onHand).toBe((await get<StockLineDto[]>('inventory')).filter((l) => l.siteId === 'WH-02').reduce((n, l) => n + l.pallets, 0));
    await h.work(await h.device({ type: 'dock.arrived', truckId: `TRK-${2143 + (truck - 1) * 7}`, dockId: visit.dockId! }));
    expect((await pallet(mix!.id)).status).toBe('shipped');
    await consistent();
  });
  it('refill a face before it runs out', async () => {
    const free = (await faces('WH-03')).find((f) => f.status === 'free')!;
    await h.database.db.execute(sql`update inventory.pallets set units = 3 where site_id = 'WH-03' and sku_id = ${free.face} and status = 'picking'`);
    const inventory = h.app.get(InventoryService);
    await h.app.get(UnitOfWork).run((tx) => inventory.refill(tx, 'WH-03', free.face!, false));
    const task = (await h.bootstrap()).tasks.find((t: TaskDto) => t.kind === 'replenish' && t.siteId === 'WH-03')!, stock = await rows<{ id: string; expires_at: string | null }>(sql`select id, expires_at from inventory.pallets where sku_id = ${free.face} and site_id = 'WH-03' and status = 'stored'`);
    const chosen = await pallet(task.palletId);
    for (const s of stock) if (s.expires_at && chosen.expiresAt && new Date(s.expires_at) < new Date(chosen.expiresAt)) expect(freshness(new Date(s.expires_at).toISOString(), 14, Date.now())).not.toBe('good');
    await h.settle('WH-03');
    expect(await pallet(task.palletId)).toMatchObject({ status: 'picking', placeId: free.id });
    expect((await faces('WH-03')).find((f) => f.id === free.id)).toMatchObject({ status: 'occupied', palletId: task.palletId });
    await consistent();
  });
  it('are never putaway positions, and follow the aisle set-up', async () => {
    const all = await faces('WH-05'), p = (await stored('WH-05', 'Rice'))[0]!, taken = new Set(all.map((f) => f.id));
    expect((await get<{ id: string }[]>(`pallets/${p.id}/places`)).some((s) => taken.has(s.id))).toBe(false);
    const a = (await get<AisleDto[]>('aisles')).find((x) => x.siteId === 'WH-05' && x.picks && x.area === 'dry')!;
    const body = (x: AisleDto, picks: boolean) => ({ area: x.area, speed: x.speed, levels: x.levels, status: x.status, picks, expectedVersion: x.version });
    const off = (await send(`aisles/${a.id}`, body(a, false), manager, 'PUT')).body as AisleDto;
    expect((await faces('WH-05')).some((f: PlaceDto) => f.id.startsWith(a.id))).toBe(false);
    expect(await rows(sql`select id from inventory.pallets where site_id = 'WH-05' and status = 'picking' and place_id like ${`${a.id}%`}`)).toEqual([]);
    await send(`aisles/${a.id}`, body(off, true), manager, 'PUT');
    // What lost its positions got new ones in other aisles, and keeps them.
    expect(new Set((await faces('WH-05')).map((f) => f.face))).toEqual(new Set(all.map((f) => f.face)));
    await consistent();
  });
});

describe('the new incidents and access', () => {
  it('damage a pallet and miscount a position', async () => {
    const last = await lastCommand();
    expect((await send('demo/incident', { siteId: 'WH-04', kind: 'pallet_damaged' })).body.type).toBe('pallet');
    const { id } = (await send('demo/incident', { siteId: 'WH-04', kind: 'bin_miscounted' })).body as { id: string }, c = await get<CountDto>(`counts/${id}`);
    const commands = (await h.request('GET', `/device/v1/commands?after=${last}`, { headers: h.auth })).body as { body: { type: string; palletId?: string } }[];
    expect(commands.some((x) => x.body.type === 'demo.disturb' && x.body.palletId === c.palletId)).toBe(true);
  });
  it('refuse viewers and people from other sites', async () => {
    const viewer = await h.login('viewer'), p = (await stored('WH-05', 'Rice'))[0]!, mine = (await stored('WH-01', 'Cola'))[0]!;
    expect((await send('counts', { placeId: mine.placeId }, viewer)).status).toBe(403);
    expect((await send(`pallets/${mine.id}/damage`, { note: '', expectedVersion: mine.version }, viewer)).status).toBe(403);
    expect((await send('counts', { placeId: p.placeId }, operator)).status).toBe(403);
    expect((await send(`pallets/${p.id}/damage`, { note: '', expectedVersion: p.version }, operator)).status).toBe(403);
    expect((await h.request('GET', '/api/v1/counts?siteId=WH-05', { cookie: operator })).status).toBe(403);
    expect((await get<CountDto[]>('counts', operator)).every((c) => ['WH-01', 'WH-02'].includes(c.siteId))).toBe(true);
  });
});

it('adds up: every ledger row explains the stock on hand', async () => {
  const lines = await get<StockLineDto[]>('inventory');
  const held = await rows<{ site_id: string; sku_id: string; n: number; u: number }>(sql`select site_id, sku_id, count(*)::int as n, sum(units)::int as u from inventory.pallets where status in ('received','stored','reserved','ready','staged','moving','picking') and sku_id <> 'MIX' group by 1, 2`);
  for (const x of held) expect(lines.find((l) => l.siteId === x.site_id && l.skuId === x.sku_id)).toMatchObject({ pallets: x.n, units: x.u });
  await consistent();
});
