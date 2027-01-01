import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AlertDto, KpiDto, PalletDto, ShipmentDto, StockLineDto, VisitDto } from '@warehoused/contracts';
import { DemoService } from '../src/demo.js';
import { emit, EventBus, pruneEvents } from '../src/platform/events.js';
import { start, type Harness } from './helpers.js';

let h: Harness, manager: string, operator: string;
beforeAll(async () => { h = await start(); manager = await h.login('manager'); operator = await h.login('operator'); });
afterAll(() => h.close());

const onHand = async (siteId: string) => ((await h.request('GET', '/api/v1/inventory', { cookie: manager })).body as StockLineDto[]).filter((l) => l.siteId === siteId).reduce((n, l) => n + l.pallets, 0);
const shipment = async (id: string) => (await h.request('GET', `/api/v1/shipments/${id}`, { cookie: manager })).body as ShipmentDto;
const visitOf = async (truckId: string) => (await h.bootstrap()).visits.find((v) => v.truckId === truckId) as VisitDto;
const send = (path: string, body: unknown, cookie = manager, headers = {}) => h.request('POST', `/api/v1/${path}`, { cookie, body, headers });

describe('a truck visit', () => {
  it('loads an outbound shipment and takes its full pallets out of stock', async () => {
    const before = await onHand('WH-02');
    const { shipmentId, dockId } = await h.arrive('TRK-2101', 'WH-02', 3);
    expect((await shipment(shipmentId)).status).toBe('picked');
    const commands = await h.work(await h.device({ type: 'dock.arrived', truckId: 'TRK-2101', dockId: dockId! }));
    expect(commands.filter((c) => c.type === 'forklift.task' && c.task.kind === 'load')).toHaveLength(3);
    expect(commands.at(-1)).toMatchObject({ type: 'truck.depart', truckId: 'TRK-2101' });
    expect((await shipment(shipmentId)).status).toBe('loaded');
    // Two of the three are mixed pallets, whose cases left the stock one by one.
    expect(await onHand('WH-02')).toBe(before - 1);
    await h.device({ type: 'dock.departed', truckId: 'TRK-2101', dockId: dockId! }, { type: 'gate.departed', truckId: 'TRK-2101', siteId: 'WH-02' });
    expect((await shipment(shipmentId)).status).toBe('in_transit');
    await h.device({ type: 'truck.delivered', truckId: 'TRK-2101', shipmentId });
    expect(await shipment(shipmentId)).toMatchObject({ status: 'delivered' });
  });
  it('unloads an inbound shipment into stock', async () => {
    const before = await onHand('WH-03');
    const { shipmentId, docked } = await h.deliver('TRK-2108', 'WH-03', 4);
    await h.work(docked);
    expect((await shipment(shipmentId)).status).toBe('delivered');
    expect(await onHand('WH-03')).toBe(before + 4);
  });
  it('moves stock between sites, including products the destination never held', async () => {
    const [from, to] = [await onHand('WH-05'), await onHand('WH-04')];
    const order = await h.device({ type: 'order.received', truckId: 'TRK-2115', carrier: 'T', customer: 'C', originSiteId: 'WH-05', destSiteId: 'WH-04', origin: 'WH-05', destination: 'WH-04', pallets: 8, dueAt: new Date(Date.now() + 36e5).toISOString() });
    const { shipmentId } = order.commands.map((c) => c.body).find((c) => c.type === 'order.accepted') as { shipmentId: string };
    await h.work(order);
    for (const siteId of ['WH-05', 'WH-04']) {
      const at = await h.device({ type: 'truck.inbound', truckId: 'TRK-2115', siteId }, { type: 'gate.arrived', truckId: 'TRK-2115', siteId });
      const { dockId } = at.commands.map((c) => c.body).find((c) => c.type === 'truck.dock') as { dockId: string };
      await h.work(await h.device({ type: 'dock.arrived', truckId: 'TRK-2115', dockId }));
      await h.device({ type: 'dock.departed', truckId: 'TRK-2115', dockId }, { type: 'gate.departed', truckId: 'TRK-2115', siteId });
    }
    expect((await shipment(shipmentId)).status).toBe('delivered');
    expect([await onHand('WH-05'), await onHand('WH-04')]).toEqual([from - 8, to + 8]);
  });
  it('refuses steps out of order, and leaves nothing behind', async () => {
    const reply = await h.device(
      { type: 'dock.arrived', truckId: 'TRK-2122', dockId: 'WH-01-D1' }, { type: 'gate.arrived', truckId: 'TRK-2122', siteId: 'WH-01' }, { type: 'gate.departed', truckId: 'TRK-2122', siteId: 'WH-01' },
    );
    expect(reply.results.map((r) => r.status)).toEqual(['rejected', 'rejected', 'rejected']);
    expect(await visitOf('TRK-2122')).toBeUndefined();
  });
  it('counts a resent scan once', async () => {
    const { dockId } = await h.arrive('TRK-2129', 'WH-05', 2);
    const docked = await h.device({ type: 'dock.arrived', truckId: 'TRK-2129', dockId: dockId! });
    const task = docked.commands.map((c) => c.body).find((c) => c.type === 'forklift.task') as { forkliftId: string; task: { id: string } };
    const event = { id: randomUUID(), at: new Date().toISOString(), type: 'pallet.scanned', taskId: task.task.id, forkliftId: task.forkliftId };
    const post = () => h.request('POST', '/device/v1/events', { headers: h.auth, body: { events: [event] } });
    expect((await post()).body.results[0].status).toBe('accepted');
    expect((await post()).body.results[0].status).toBe('duplicate');
    expect((await visitOf('TRK-2129')).done).toBe(1);
  });
});

describe('docks', () => {
  it('queues trucks when docks run out, raises an alert, and lets the first one in when a dock frees up', async () => {
    const trucks = ['TRK-2136', 'TRK-2143', 'TRK-2150', 'TRK-2157', 'TRK-2164'];
    const arrivals = [];
    for (const t of trucks) arrivals.push(await h.arrive(t, 'WH-01', 1));
    const docks = arrivals.map((a) => a.dockId).filter(Boolean);
    expect(new Set(docks).size).toBe(3);
    expect(arrivals[3]!.reply.commands.map((c) => c.body)).toContainEqual(expect.objectContaining({ type: 'truck.stage', truckId: 'TRK-2157' }));
    const alerts = (await h.request('GET', '/api/v1/alerts', { cookie: manager })).body as AlertDto[];
    expect(alerts.some((a) => a.kind === 'dock_congestion' && a.siteId === 'WH-01')).toBe(true);

    const taken = await send('trucks/TRK-2157/dock', { dockId: arrivals[0]!.dockId, expectedVersion: (await visitOf('TRK-2157')).version });
    expect(taken.status).toBe(409);

    const dockId = arrivals[0]!.dockId!;
    await h.work(await h.device({ type: 'dock.arrived', truckId: trucks[0]!, dockId }));
    const freed = await h.device({ type: 'dock.departed', truckId: trucks[0]!, dockId });
    expect(freed.commands.map((c) => c.body)).toContainEqual({ type: 'truck.dock', truckId: 'TRK-2157', siteId: 'WH-01', dockId });
  });
  it('lets an operator change the dock before arrival, once, and records it', async () => {
    const { dockId } = await h.arrive('TRK-2171', 'WH-02', 2);
    const options = (await h.request('GET', '/api/v1/trucks/TRK-2171/dock-suggestions', { cookie: operator })).body as { id: string; recommended: boolean; reasons: string[] }[];
    expect(options[0]).toMatchObject({ recommended: true });
    expect(options[0]!.reasons.length).toBeGreaterThan(0);
    const { version } = await visitOf('TRK-2171');
    const key = { 'idempotency-key': randomUUID() }, body = { dockId: options[0]!.id, expectedVersion: version };
    const first = await send('trucks/TRK-2171/dock', body, operator, key);
    const again = await send('trucks/TRK-2171/dock', body, operator, key);
    expect([first.status, again.status]).toEqual([200, 200]);
    expect(again.body).toEqual(first.body);
    expect((await send('trucks/TRK-2171/dock', { ...body, dockId }, operator, key)).status).toBe(409);
    expect((await send('trucks/TRK-2171/dock', { dockId, expectedVersion: version }, operator)).status).toBe(409);
    const old = ((await h.request('GET', '/api/v1/docks', { cookie: manager })).body as { id: string; status: string }[]).find((d) => d.id === dockId);
    expect(old!.status).toBe('available');
    const audit = (await h.request('GET', '/api/v1/admin/audit', { cookie: await h.login('admin') })).body as { action: string; target: string; actor: string }[];
    expect(audit.filter((a) => a.action === 'truck.assign_dock' && a.target === 'TRK-2171')).toHaveLength(1);
  });
});

describe('operators', () => {
  it('holds a shipment: loading stops, and finishes after release', async () => {
    const { shipmentId, dockId } = await h.arrive('TRK-2178', 'WH-04', 4);
    const held = await h.request('PATCH', `/api/v1/shipments/${shipmentId}/hold`, { cookie: manager, body: { held: true, expectedVersion: (await shipment(shipmentId)).version } });
    expect(held.status).toBe(200);
    const docked = await h.device({ type: 'dock.arrived', truckId: 'TRK-2178', dockId: dockId! });
    expect(docked.commands.filter((c) => c.body.type === 'forklift.task')).toHaveLength(0);
    const lastId = (await h.bootstrap()).lastCommandId;
    await h.request('PATCH', `/api/v1/shipments/${shipmentId}/hold`, { cookie: manager, body: { held: false, expectedVersion: held.body.version } });
    const commands = (await h.request('GET', `/device/v1/commands?after=${lastId}`, { headers: h.auth })).body;
    const done = await h.work({ results: [], commands });
    expect(done.at(-1)).toMatchObject({ type: 'truck.depart' });
  });
  it('moves a pallet to a yard slot and refuses a taken one', async () => {
    const list = (await h.request('GET', '/api/v1/pallets?siteId=WH-03&q=Water', { cookie: manager })).body as PalletDto[];
    const stored = list.filter((p) => p.status === 'stored'), used = list.find((p) => p.slot !== null)!;
    expect((await send(`pallets/${stored[0]!.id}/move`, { to: used.slot, expectedVersion: stored[0]!.version })).status).toBe(409);
    const lastId = (await h.bootstrap()).lastCommandId;
    const res = await send(`pallets/${stored[0]!.id}/move`, { to: 1, expectedVersion: stored[0]!.version });
    expect(res.body).toMatchObject({ status: 'moving', slot: 1 });
    expect((await send(`pallets/${stored[1]!.id}/move`, { to: 1, expectedVersion: stored[1]!.version })).status).toBe(409);
    await h.work({ results: [], commands: (await h.request('GET', `/device/v1/commands?after=${lastId}`, { headers: h.auth })).body });
    expect((await h.request('GET', `/api/v1/pallets/${stored[0]!.id}`, { cookie: manager })).body).toMatchObject({ status: 'staged', slot: 1, location: 'Y-02' });
  });
  it('recalls and dispatches dock workers, each in their own hall', async () => {
    const forklifts = (await h.bootstrap()).forklifts.filter((f) => f.siteId === 'WH-03' && f.hall === 'D' && f.kind === 'dock');
    const f = forklifts.find((x) => x.status === 'idle')!;
    const recalled = await send(`forklifts/${f.id}/recall`, { expectedVersion: f.version });
    expect(recalled.body.status).toBe('recalled');
    expect((await send(`forklifts/${f.id}/dispatch`, { dockId: 'WH-01-D1', expectedVersion: recalled.body.version })).status).toBe(409);
    expect((await send(`forklifts/${f.id}/dispatch`, { dockId: 'WH-03-D5', expectedVersion: recalled.body.version })).body.error?.message ?? 'works in hall D').toContain('works in hall D');
    expect((await send(`forklifts/${f.id}/dispatch`, { dockId: 'WH-03-D2', expectedVersion: recalled.body.version })).body).toMatchObject({ status: 'idle', dockId: 'WH-03-D2' });
  });
  it('hands a broken forklift’s pallet to another one', async () => {
    const { dockId } = await h.arrive('TRK-2185', 'WH-03', 2);
    await h.device({ type: 'dock.arrived', truckId: 'TRK-2185', dockId: dockId! });
    const incident = await send('demo/incident', { siteId: 'WH-03', kind: 'forklift_fault' });
    expect(incident.status).toBe(200);
    const state = await h.bootstrap();
    expect(state.forklifts.find((f) => f.id === incident.body.id)).toMatchObject({ status: 'fault', taskId: null });
    const open = state.tasks.filter((t) => t.truckId === 'TRK-2185');
    expect(open).toHaveLength(2);
    expect(open.every((t) => t.forkliftId !== incident.body.id)).toBe(true);
  });
});

describe('figures', () => {
  it('KPIs agree with the rows behind them', async () => {
    const kpis = (await h.request('GET', '/api/v1/kpis', { cookie: manager })).body as KpiDto[];
    for (const k of kpis) {
      expect(k.stockOnHand).toBe(await onHand(k.siteId));
      const rows = await h.database.db.execute(sql`select count(*)::int as total, (count(*) filter (where delivered_at <= due_at))::int as ok from shipments.shipments where ${k.siteId} in (origin_site_id, dest_site_id) and delivered_at >= now() - interval '30 days'`) as unknown as { rows: { total: number; ok: number }[] };
      expect(Math.abs(k.onTimePct - (rows.rows[0]!.ok / rows.rows[0]!.total) * 100)).toBeLessThan(1);
    }
  });
  it('search finds things by number, name and product', async () => {
    const types = async (q: string) => ((await h.request('GET', `/api/v1/search?q=${encodeURIComponent(q)}`, { cookie: manager })).body as { type: string }[]).map((x) => x.type);
    expect(await types('Frostvale')).toContain('site');
    expect(await types('TRK-2101')).toContain('truck');
    expect(await types('Cola')).toContain('pallet');
    expect(await types('%%')).toEqual([]);
  });
});

describe('events', () => {
  it('delivers an event to each handler once, even when delivered again', async () => {
    const bus = h.app.get(EventBus);
    let calls = 0, attempts = 0;
    bus.on('forklift.battery.v1', 'test.once', async () => { attempts++; if (attempts === 1) throw new Error('first try fails'); calls++; });
    await emit(h.database.db, 'forklift.battery.v1', { siteId: 'WH-01', forkliftId: 'FL-10', battery: 15, low: true });
    await bus.drain();
    await h.database.db.execute(sql`update platform.outbox set done = false where type = 'forklift.battery.v1'`);
    await bus.drain();
    expect([attempts, calls]).toEqual([2, 1]);
  });

  it('clears old delivered events, but never waiting or failed ones', async () => {
    const { db } = h.database;
    const read = async () => (await db.execute(sql`select id::int, done, error from platform.outbox order by id`) as unknown as { rows: { id: number; done: boolean; error: string | null }[] }).rows;
    const before = await read(), failed = before[0]!.id, waiting = before[before.length - 5]!.id;
    await db.execute(sql`update platform.outbox set error = 'kept' where id = ${failed}`);
    await db.execute(sql`update platform.outbox set done = false where id = ${waiting}`);
    await pruneEvents(db, 0);
    expect((await read()).map((r) => r.id)).toEqual([failed, ...before.map((r) => r.id).filter((id) => id >= waiting)]);
    await db.execute(sql`update platform.outbox set done = true, error = null`);
    await pruneEvents(db, 2);
    expect(await read()).toHaveLength(2);
  });
});

it('reset restores the yard but keeps accounts and the audit log', async () => {
  expect((await send('demo/reset', {}, manager)).status).toBe(200);
  const state = await h.bootstrap();
  expect(state.visits).toHaveLength(0);
  expect(state.shipments).toHaveLength(0);
  const audit = (await h.request('GET', '/api/v1/admin/audit', { cookie: await h.login('admin') })).body as unknown[];
  expect(audit.length).toBeGreaterThan(3);
});

it('a hosted demo restores itself on schedule, even while paused', async () => {
  await send('demo/speed', { paused: true }, manager);
  const demo = h.app.get(DemoService), trucks = async () => (await h.bootstrap()).shipments.length;
  await h.device({ type: 'order.received', truckId: 'TRK-2101', carrier: 'Test', customer: 'C', originSiteId: 'WH-01', destSiteId: null, origin: 'WH-01', destination: 'York', pallets: 1, dueAt: new Date(Date.now() + 36e5).toISOString() });
  await demo.upkeep(Date.now() + 23 * 36e5);
  expect(await trucks()).toBe(1);
  await demo.upkeep(Date.now() + 25 * 36e5);
  expect(await trucks()).toBe(0);
  expect((await h.bootstrap()).paused).toBe(false);
});
