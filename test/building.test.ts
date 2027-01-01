import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { AREAS, DEFAULT_LAYOUTS, parsePlace, placeHall, type ForkliftDto, type InteriorDto, type PalletDto, type PersonDto, type SiteDto, type TaskDto } from '@warehoused/contracts';
import { DemoService } from '../src/demo.js';
import { start, type Harness } from './helpers.js';

let h: Harness, manager: string;
beforeAll(async () => { h = await start({ layouts: DEFAULT_LAYOUTS }); manager = await h.login('manager'); }, 60_000);
afterAll(() => h.close());
const get = async <T>(path: string) => (await h.request('GET', `/api/v1/${path}`, { cookie: manager })).body as T;
const order = (truckId: string, hall: string, pallets: number) => h.device({ type: 'order.received', truckId, hall, carrier: 'T', customer: 'C', originSiteId: 'WH-01', destSiteId: null, origin: 'WH-01', destination: 'York', pallets, dueAt: new Date(Date.now() + 36e5).toISOString() });
const trip = (reply: Awaited<ReturnType<typeof order>>) => reply.commands.map((c) => c.body).find((c) => c.type === 'forklift.task' && c.task.kind === 'case') as { forkliftId: string; task: TaskDto; also: TaskDto[] };

it('starts with the full-size warehouse, stored in the database', async () => {
  const [site] = await get<SiteDto[]>('sites'), { places, skus, aisles } = await get<InteriorDto>('sites/WH-01/interior'), racks = places.filter((p) => p.kind === 'rack');
  expect(site).toMatchObject({ name: 'Millbrook DC', capacity: 7200, layoutVersion: 1, layout: DEFAULT_LAYOUTS[0] });
  expect([racks.length, aisles.length, skus.filter((s) => s.id !== 'MIX').length]).toEqual([7200, 30, 60]);
  for (const area of AREAS) {
    const mine = racks.filter((p) => placeHall(parsePlace(p.id)).area === area), full = mine.filter((p) => p.status !== 'free').length / mine.length;
    expect(full).toBeGreaterThan(0.64);
    expect(full).toBeLessThan(0.74);
  }
  expect(racks.find((p) => p.id === 'WH-01-FJ0106')).toBeDefined();
  expect((await h.bootstrap()).layouts).toEqual(DEFAULT_LAYOUTS);
});
it('has a team in every hall, with people kept apart from their equipment', async () => {
  const people = await get<PersonDto[]>('people'), fleet = await get<ForkliftDto[]>('forklifts'), count = (role: string, hall: string) => people.filter((p) => p.role === role && p.hall === hall).length;
  expect(people).toHaveLength(34);
  expect(new Set(people.map((p) => p.name)).size).toBe(34);
  expect(['D', 'C', 'F'].map((c) => count('selector', c))).toEqual([5, 4, 3]);
  for (const c of ['D', 'C', 'F']) expect(['forklift_driver', 'dock_worker', 'receiver', 'counter', 'packer'].map((r) => count(r, c))).toEqual([2, 2, 1, 1, 1]);
  for (const f of fleet) expect(people.some((p) => p.name === f.operator)).toBe(true);
});
it('sends one selector for the mixed pallets of an order, and the truck once all are wrapped', async () => {
  // Every fifth order also wants goods from another hall. This one does not.
  await order('TRK-2269', 'D', 1);
  const reply = await order('TRK-2101', 'F', 6), round = trip(reply), tasks = [round.task, ...round.also];
  expect(round.forkliftId).toMatch(/^TJ-/);
  expect(tasks).toHaveLength(3);
  expect(new Set(tasks.map((t) => JSON.stringify(t.to))).size).toBe(3);
  for (const t of tasks) for (const s of t.stops!) expect(parsePlace(s.placeId)).toMatchObject({ level: 1 });
  // After a restart the vehicle still has all three.
  expect((await h.bootstrap()).tasks.filter((t) => t.forkliftId === round.forkliftId && t.status === 'assigned')).toHaveLength(3);

  const scan = (t: TaskDto) => h.device({ type: 'pallet.scanned', taskId: t.id, forkliftId: round.forkliftId }), selector = async () => (await h.bootstrap()).forklifts.find((f) => f.id === round.forkliftId)!;
  const first = await scan(tasks[0]!), wrap = first.commands.map((c) => c.body).find((c) => c.type === 'forklift.task' && c.task.kind === 'wrap') as { forkliftId: string; task: TaskDto };
  expect(wrap.forkliftId).toMatch(/^PA-/);
  expect((await get<PalletDto>(`pallets/${tasks[0]!.palletId}`)).status).toBe('packing');
  expect(await selector()).toMatchObject({ status: 'working', taskId: tasks[1]!.id });
  await scan(tasks[1]!);
  await scan(tasks[2]!);
  expect(await selector()).toMatchObject({ status: 'idle', taskId: null });
  expect((await h.bootstrap()).shipments.find((s) => s.truckId === 'TRK-2101')!.status).toBe('confirmed');
  await h.settle('WH-01');
  expect((await h.bootstrap()).shipments.find((s) => s.truckId === 'TRK-2101')!.status).toBe('picked');
  expect(await get<PalletDto>(`pallets/${tasks[0]!.palletId}`)).toMatchObject({ status: 'ready', area: 'frozen' });
});
it('keeps the goods and the work of a hall inside it, except what an order wants from elsewhere', async () => {
  for (const [i, hall] of ['D', 'C', 'F', 'D', 'C', 'F'].entries()) await h.work(await order(`TRK-${2108 + i * 7}`, hall, 6));
  await h.settle('WH-01');
  const rows = (await h.database.db.execute(sql`select s.hall, p.id, coalesce(p.area, k.area) as area, p.place_id as place from shipments.shipments s join inventory.pallets p on p.shipment_id = s.id join inventory.skus k on k.id = p.sku_id where s.status <> 'delivered'`) as unknown as { rows: { hall: string; id: string; area: string; place: string }[] }).rows;
  expect(rows.length).toBeGreaterThan(30);
  for (const r of rows) expect(placeHall(parsePlace(r.place)).area).toBe(r.area);
  const across = rows.filter((r) => placeHall(parsePlace(r.place)).code !== r.hall);
  expect(across.length).toBeGreaterThan(0);
  expect(across.length).toBeLessThan(4);
});
it('rebuilds data from an older version, and keeps the accounts', async () => {
  await h.database.db.execute(sql`update sites.sites set layout = null`);
  await h.app.get(DemoService).onApplicationBootstrap();
  expect(await get<SiteDto[]>('sites')).toHaveLength(1);
  expect((await h.bootstrap()).shipments).toEqual([]);
}, 60_000);
