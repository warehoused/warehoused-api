import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AREAS, clash, parsePlace, siteLayout, RACK, type AisleDto, type AlertDto, type InteriorDto, type MovementDto, type PalletDto, type PlaceDto, type ReceiptDto, type StockLineDto, type Suggestion } from '@warehoused/contracts';
import { rankPlaces, StorageService } from '../src/modules/storage/index.js';
import { UnitOfWork } from '../src/platform/events.js';
import { start, type Harness } from './helpers.js';

let h: Harness, manager: string, operator: string;
beforeAll(async () => { h = await start(); manager = await h.login('manager'); operator = await h.login('operator'); });
afterAll(() => h.close());

const get = async <T>(path: string, cookie = manager) => (await h.request('GET', `/api/v1/${path}`, { cookie })).body as T;
const send = (method: string, path: string, body: unknown, cookie = manager) => h.request(method, `/api/v1/${path}`, { cookie, body });
const interior = (id: string) => get<InteriorDto>(`sites/${id}/interior`);
const pallet = (id: string) => get<PalletDto>(`pallets/${id}`);
const commandsAfter = async (id: number) => ({ results: [], commands: (await h.request('GET', `/device/v1/commands?after=${id}`, { headers: h.auth })).body });
const rows = async <T>(q: ReturnType<typeof sql>) => (await h.database.db.execute(q) as unknown as { rows: T[] }).rows;

/** The three records of what is where must always tell the same story. */
async function consistent() {
  expect(await rows(sql`select p.id from inventory.pallets p left join storage.places s on s.id = p.place_id and s.pallet_id = p.id and s.status = 'occupied' where p.place_id is not null and s.id is null`)).toEqual([]);
  expect(await rows(sql`select s.id from storage.places s left join inventory.pallets p on p.id = s.pallet_id where s.status <> 'free' and p.id is null`)).toEqual([]);
  expect(await rows(sql`select error from platform.outbox where error is not null`)).toEqual([]);
}

describe('the racks', () => {
  it('start with every pallet in an area and on a level that suits it', async () => {
    for (const siteId of ['WH-01', 'WH-02', 'WH-03', 'WH-04', 'WH-05']) {
      const { aisles, places, skus } = await interior(siteId), area = new Map(aisles.map((a) => [a.letter, a.area])), sku = new Map(skus.map((s) => [s.id, s]));
      const used = places.filter((p) => p.kind === 'rack' && p.palletId);
      expect(new Set(aisles.map((a) => a.area))).toEqual(new Set(AREAS));
      expect(used.length / places.filter((p) => p.kind === 'rack').length).toBeGreaterThan(0.6);
      const racks = used.map((p) => ({ ...(parsePlace(p.id) as { aisle: string; bay: number; level: number }), ...sku.get(p.skuId!)! }));
      for (const a of racks) expect(clash(a, a.bay, a.level, racks.filter((b) => b !== a && b.aisle === a.aisle && b.bay % 2 === a.bay % 2))).toBeNull();
      for (const p of used) { const at = parsePlace(p.id); expect(at.kind === 'rack' && area.get(at.aisle)).toBe(sku.get(p.skuId!)!.area); }
    }
    expect(await rows(sql`select 1 from inventory.pallets p join storage.places s on s.id = p.place_id where s.kind = 'rack' and p.weight_kg > (array[1200,1200,1000,1000,850,850])[s.level]`)).toEqual([]);
    await consistent();
  });
  it('ranks positions by area, weight, distance and speed', () => {
    const aisle = (letter: string, over: Partial<AisleDto> = {}): AisleDto => ({ id: `WH-02-${letter}`, siteId: 'WH-02', letter, area: 'dry', speed: 'medium', levels: 5, status: 'open', picks: false, version: 1, ...over });
    const goods = { skuId: 'X', area: 'dry' as const, speed: 'fast' as const, weightKg: 1100, allergens: [], odour: null };
    const free = ['WH-02-DA0101', 'WH-02-DA0104', 'WH-02-DB0101', 'WH-02-DC0101', 'WH-02-DD0101'];
    const best = rankPlaces(free, [aisle('DA', { speed: 'fast' }), aisle('DB'), aisle('DC', { area: 'frozen' }), aisle('DD', { status: 'closed' })], goods, -70, new Map());
    expect(best.map((s) => s.id)).toEqual(['WH-02-DA0101', 'WH-02-DB0101']);
    expect(best[0]).toMatchObject({ recommended: true });
    expect(best[0]!.reasons).toContain('Fast-moving aisle');
    const nuts = { ...goods, allergens: ['nuts'] }, over = [{ aisle: 'DB', bay: 1, level: 3, allergens: ['nuts'], odour: null }];
    expect(rankPlaces(free, [aisle('DA'), aisle('DB')], goods, -70, new Map(), undefined, over).map((s) => s.id)).toEqual(['WH-02-DA0101']);
    expect(rankPlaces(free, [aisle('DB')], nuts, -70, new Map(), undefined, over)).toHaveLength(1);
    expect(goods.weightKg).toBeGreaterThan(RACK.maxKg[3]!);
  });
});

describe('receiving', () => {
  it('checks a delivery, records differences, and puts the rest away in the right area', async () => {
    const d = await h.deliver('TRK-2101', 'WH-02', 6);
    const lines = (await get<ReceiptDto>(`receipts/${d.receiptId}`)).lines.map((l) => l.palletId), [short, damaged, missing] = lines;
    await h.work(d.docked, (t) => (t.kind === 'unload' && t.palletId === missing ? { missing: true } : t.kind !== 'check' ? undefined : t.palletId === short ? { units: t.units - 5 } : t.palletId === damaged ? { damaged: true } : undefined));
    const receipt = await get<ReceiptDto>(`receipts/${d.receiptId}`), line = (id?: string) => receipt.lines.find((l) => l.palletId === id)!;
    expect(receipt).toMatchObject({ status: 'closed', openIssues: 3 });
    expect(line(short)).toMatchObject({ state: 'stored', issue: 'short', counted: line(short).expected - 5 });
    expect(line(damaged)).toMatchObject({ state: 'quarantined', issue: 'damaged' });
    expect(line(missing)).toMatchObject({ state: 'missing', issue: 'missing' });
    expect((await pallet(short!)).units).toBe(line(short).expected - 5);
    expect(parsePlace((await pallet(damaged!)).placeId!).kind).toBe('hold');
    const { aisles } = await interior('WH-02');
    for (const id of lines.slice(3)) { const p = await pallet(id), at = parsePlace(p.placeId!); expect(p.status).toBe('stored'); expect(at.kind === 'rack' && aisles.find((a) => a.letter === at.aisle)!.area).toBe(p.area); }
    expect((await get<AlertDto[]>('alerts')).some((a) => a.kind === 'receipt_issue' && a.entity.id === d.receiptId)).toBe(true);

    const history = await get<MovementDto[]>(`movements?siteId=WH-02&palletId=${short}`);
    expect(history.map((m) => m.kind)).toEqual(['putaway', 'adjust', 'receive']);
    expect(history[1]).toMatchObject({ unitDelta: -5 });
    await consistent();

    const decide = (palletId: string, action: string) => send('POST', `receipts/${d.receiptId}/resolve`, { palletId, action }, operator);
    expect((await decide(damaged!, 'accept')).status).toBe(409);
    expect((await decide(short!, 'accept')).body).toMatchObject({ openIssues: 2 });
    expect((await decide(short!, 'accept')).status).toBe(409);
    expect((await decide(missing!, 'accept')).status).toBe(200);
    const last = (await h.bootstrap()).lastCommandId;
    expect((await decide(damaged!, 'release')).body).toMatchObject({ openIssues: 0 });
    await h.work(await commandsAfter(last));
    expect(await pallet(damaged!)).toMatchObject({ status: 'stored' });
    expect((await get<AlertDto[]>('alerts')).some((a) => a.entity.id === d.receiptId)).toBe(false);
    await consistent();
  });
  it('sends a damaged pallet back and takes it out of the building', async () => {
    const d = await h.deliver('TRK-2108', 'WH-05', 1);
    await h.work(d.docked, (t) => (t.kind === 'check' ? { damaged: true } : undefined));
    const r = await get<ReceiptDto>(`receipts/${d.receiptId}`), id = r.lines[0]!.palletId;
    expect((await send('POST', `receipts/${r.id}/resolve`, { palletId: id, action: 'return' })).status).toBe(200);
    expect(await pallet(id)).toMatchObject({ status: 'returned', placeId: null });
    expect((await interior('WH-05')).places.some((p) => p.palletId === id)).toBe(false);
    await consistent();
  });
  it('refuses orders the building has no room for', async () => {
    const reply = await h.device(...['TRK-2115', 'TRK-2122', 'TRK-2129'].map((truckId) => ({ type: 'order.received' as const, truckId, carrier: 'T', customer: 'C', originSiteId: null, destSiteId: 'WH-04', origin: 'Leeds', destination: 'WH-04', pallets: 12, dueAt: new Date(Date.now() + 36e5).toISOString() })));
    const kinds = reply.commands.map((c) => c.body.type);
    expect(kinds).toContain('order.accepted');
    const coming = (await rows<{ area: string; n: number }>(sql`select s.area, count(*)::int as n from inventory.pallets p join inventory.skus s on s.id = p.sku_id where p.bound_for = 'WH-04' group by s.area`));
    const { aisles, places } = await interior('WH-04');
    for (const c of coming) expect(places.filter((p) => { const at = parsePlace(p.id); return at.kind === 'rack' && p.status === 'free' && aisles.find((a) => a.letter === at.aisle)!.area === c.area; }).length).toBeGreaterThanOrEqual(c.n);
  });
});

describe('putaway by hand', () => {
  const stored = async (siteId: string, q: string) => (await get<PalletDto[]>(`pallets?siteId=${siteId}&q=${q}`)).filter((p) => p.status === 'stored');
  it('moves a pallet to the position an operator chose', async () => {
    const p = (await stored('WH-02', 'Peas'))[0]!, options = await get<Suggestion[]>(`pallets/${p.id}/places`, operator);
    expect(options[0]!.reasons).toContain('Freezer area');
    const last = (await h.bootstrap()).lastCommandId, before = p.placeId;
    expect((await send('POST', `pallets/${p.id}/putaway`, { placeId: options[0]!.id, expectedVersion: p.version }, operator)).body).toMatchObject({ status: 'moving' });
    await h.work(await commandsAfter(last));
    expect(await pallet(p.id)).toMatchObject({ status: 'stored', placeId: options[0]!.id });
    expect((await interior('WH-02')).places.find((x) => x.id === before)).toMatchObject({ status: 'free', palletId: null });
    await consistent();
  });
  it('refuses the wrong area, a taken position, and frozen goods in the yard', async () => {
    const p = (await stored('WH-02', 'Peas'))[1]!, { aisles, places } = await interior('WH-02');
    const find = (area: string, status: PlaceDto['status']) => places.find((x) => { const at = parsePlace(x.id); return at.kind === 'rack' && at.level === 1 && x.status === status && x.palletId !== p.id && aisles.find((a) => a.letter === at.aisle)!.area === area; })!.id;
    for (const placeId of [find('dry', 'free'), find('frozen', 'occupied')]) expect((await send('POST', `pallets/${p.id}/putaway`, { placeId, expectedVersion: p.version })).status).toBe(409);
    expect((await send('POST', `pallets/${p.id}/move`, { to: 1, expectedVersion: p.version })).status).toBe(409);
  });
  it('never gives one position to two pallets', async () => {
    const [a, b] = await stored('WH-01', 'Cola'), [best] = await get<Suggestion[]>(`pallets/${a!.id}/places`);
    const results = await Promise.all([a!, b!].map((p) => send('POST', `pallets/${p.id}/putaway`, { placeId: best!.id, expectedVersion: p.version })));
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  });
});

describe('aisle configuration', () => {
  const body = (a: AisleDto, over = {}) => ({ area: a.area, speed: a.speed, levels: a.levels, status: a.status, picks: a.picks, expectedVersion: a.version, ...over });
  const aisle = async (id: string) => (await get<AisleDto[]>('aisles')).find((a) => a.id === id)!;
  it('protects the stock in an aisle', async () => {
    const a = await aisle('WH-03-FA');
    const preview = (await send('POST', 'aisles/WH-03-FA/preview', body(a, { area: 'dry', levels: 1 }))).body;
    expect(preview.allowed).toBe(false);
    expect(preview.problems).toHaveLength(3);
    expect((await send('PUT', 'aisles/WH-03-FA', body(a, { area: 'dry' }))).status).toBe(409);
    expect((await send('PUT', 'aisles/WH-03-FA', body(a, { levels: 6 }))).status).toBe(409);
  });
  it('closes an aisle: nothing is put away or picked there, and capacity follows levels', async () => {
    const a = await aisle('WH-03-FA');
    const closed = await send('PUT', 'aisles/WH-03-FA', body(a, { status: 'closed' }));
    expect(closed.body).toMatchObject({ status: 'closed', version: a.version + 1 });
    expect((await send('PUT', 'aisles/WH-03-FA', body(a, { speed: 'slow' }))).status).toBe(409);
    const p = (await get<PalletDto[]>('pallets?siteId=WH-03&q=Peas')).find((x) => x.status === 'stored')!;
    expect((await get<Suggestion[]>(`pallets/${p.id}/places`)).some((s) => s.id.startsWith('WH-03-FA'))).toBe(false);
    expect((await send('PUT', 'aisles/WH-03-FA', body(closed.body, { status: 'open' }))).status).toBe(200);
  });
  it('changes the levels of an empty aisle, but never its temperature', async () => {
    await h.database.db.execute(sql`update storage.places set status = 'free', pallet_id = null, sku_id = null where site_id = 'WH-01' and aisle = 'DD'`);
    const a = await aisle('WH-01-DD');
    expect((await send('PUT', 'aisles/WH-01-DD', body(a, { area: 'cooler' }))).status).toBe(409);
    expect((await send('PUT', 'aisles/WH-01-DD', body(a, { levels: 3 }))).body).toMatchObject({ area: 'dry', levels: 3 });
    expect((await get<{ id: string; capacity: number }[]>('sites')).find((s) => s.id === 'WH-01')!.capacity).toBe(576 - 12);
  });
});

it('lets an order that has started use more of the lanes than a new one', async () => {
  const hall = siteLayout('WH-04').halls[0]!, total = hall.docks * 12, storage = h.app.get(StorageService), undo = new Error('undo');
  await expect(h.app.get(UnitOfWork).run(async (tx) => {
    const take = (left: number) => tx.execute(sql`update storage.places set status = case when n <= ${left} then 'free' else 'blocked' end, pallet_id = null
      from (select id as at, row_number() over (order by id) as n from storage.places where site_id = 'WH-04' and id < 'WH-04-L04' and kind = 'lane') x where id = x.at`);
    await take(total / 2);
    expect(await storage.lane(tx, 'WH-04', hall, 'out', null)).toBeNull();
    expect(await storage.lane(tx, 'WH-04', hall, 'out', 0, true)).not.toBeNull();
    await take(total / 4);
    expect(await storage.lane(tx, 'WH-04', hall, 'out', 0, true)).toBeNull();
    expect(await storage.lane(tx, 'WH-04', hall, 'in', null)).not.toBeNull();
    throw undo;
  })).rejects.toBe(undo);
});

describe('access', () => {
  it('keeps operators out of configuration, viewers out of decisions, and everyone out of other sites', async () => {
    const viewer = await h.login('viewer'), a = (await get<AisleDto[]>('aisles'))[0]!, allowed = (await get<{ sites: string[] }>('auth/me', operator)).sites;
    const other = ['WH-01', 'WH-02', 'WH-03', 'WH-04', 'WH-05'].find((s) => !allowed.includes(s))!;
    expect((await send('PUT', `aisles/${a.id}`, { area: a.area, speed: a.speed, levels: a.levels, status: a.status, picks: a.picks, expectedVersion: a.version }, operator)).status).toBe(403);
    const p = (await get<PalletDto[]>('pallets?siteId=WH-02&q=Cola'))[0]!;
    expect((await send('POST', `pallets/${p.id}/putaway`, { placeId: 'WH-02-DA0101', expectedVersion: p.version }, viewer)).status).toBe(403);
    for (const path of [`sites/${other}/interior`, `movements?siteId=${other}`, `receipts?siteId=${other}`]) expect((await h.request('GET', `/api/v1/${path}`, { cookie: operator })).status).toBe(403);
    expect((await get<AisleDto[]>('aisles', operator)).every((x) => allowed.includes(x.siteId))).toBe(true);
  });
});

it('adds up: opening stock plus movements is what is on hand', async () => {
  const lines = await get<StockLineDto[]>('inventory');
  const held = await rows<{ site_id: string; sku_id: string; n: number; u: number }>(sql`select site_id, sku_id, count(*)::int as n, sum(units)::int as u from inventory.pallets where status in ('received','stored','reserved','ready','staged','moving','picking') and sku_id <> 'MIX' group by 1, 2`);
  for (const x of held) expect(lines.find((l) => l.siteId === x.site_id && l.skuId === x.sku_id)).toMatchObject({ pallets: x.n, units: x.u });
});
