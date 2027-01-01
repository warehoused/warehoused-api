import type { AddressInfo } from 'node:net';
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { DEFAULT_SITE, SMALL_SITES } from './constants.js';
import { createApp } from '../src/app.js';
import type { Config } from '../src/config.js';
import { DemoService } from '../src/demo.js';
import type { DeviceEventInput, DeviceEventReply, Role, TaskDto } from '@warehoused/contracts';

export const ORIGIN = 'http://localhost:5180';
export const testConfig = (): Config => ({
  production: false, port: 0, host: '127.0.0.1', databaseUrl: null, dataDir: null,
  jwtSecret: randomBytes(32).toString('hex'), webOrigins: [ORIGIN], demo: true, layouts: SMALL_SITES, demoResetHours: 24, demoPublic: false, trustProxy: 1,
});

/** With TEST_DATABASE_URL set, every harness gets its own PostgreSQL database. */
async function ownDatabase() {
  const admin = process.env.TEST_DATABASE_URL;
  if (!admin) return { url: null, drop: async () => undefined };
  const name = `test_${randomBytes(6).toString('hex')}`;
  const run = async (sql: string) => { const c = new pg.Client(admin); await c.connect(); try { await c.query(sql); } finally { await c.end(); } };
  await run(`create database ${name}`);
  const url = new URL(admin);
  url.pathname = `/${name}`;
  // PostgreSQL may still be closing the last connections. Cutting them off would surface as an error in the test run.
  const drop = async () => {
    for (let tries = 0; ; tries++) {
      try { return await run(`drop database ${name}`); } catch (err) { if (tries > 40 || (err as { code?: string }).code !== '55006') throw err; }
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  return { url: url.href, drop };
}

export async function start(config: Partial<Config> = {}) {
  const own = await ownDatabase();
  const { app, database, close: stop } = await createApp({ ...testConfig(), ...config, databaseUrl: own.url });
  const close = async () => { await stop(); await own.drop(); };
  await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  const credentials = app.get(DemoService).credentials!;
  let ip = 0;

  async function request(method: string, path: string, options: { cookie?: string; body?: unknown; headers?: Record<string, string> } = {}) {
    const res = await fetch(base + path, {
      method,
      headers: { origin: ORIGIN, 'x-forwarded-for': `10.0.0.${++ip % 250}`, ...(options.cookie && { cookie: options.cookie }), ...(options.body !== undefined && { 'content-type': 'application/json' }), ...options.headers },
      ...(options.body !== undefined && { body: JSON.stringify(options.body) }),
    });
    const text = await res.text();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.status, body: (text && res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text) as any, headers: res.headers };
  }
  const cookies = (headers: Headers) => headers.getSetCookie().map((c) => c.split(';')[0]!).filter((c) => !c.endsWith('=')).join('; ');
  async function login(role: Role) {
    const user = credentials.users.find((u) => u.role === role)!;
    const res = await request('POST', '/api/v1/auth/login', { body: { email: user.email, password: user.password } });
    if (res.status !== 200) throw new Error(`login failed ${res.status}`);
    return cookies(res.headers);
  }
  const auth = { authorization: `Bearer ${credentials.deviceKey}` };
  async function device(...events: DeviceEventInput[]): Promise<DeviceEventReply> {
    const res = await request('POST', '/device/v1/events', { headers: auth, body: { events: events.map((e) => ({ id: randomUUID(), at: new Date().toISOString(), ...e })) } });
    if (res.status !== 200) throw new Error(JSON.stringify(res.body));
    return res.body;
  }
  /** Puts a truck at a site's gate with a shipment, ready to load. */
  async function arrive(truckId: string, siteId: string = DEFAULT_SITE, pallets = 2, hall = 'D') {
    const order = await device({ type: 'order.received', truckId, hall, carrier: 'Test', customer: 'C', originSiteId: siteId, destSiteId: null, origin: siteId, destination: 'York', pallets, dueAt: new Date(Date.now() + 36e5).toISOString() });
    const accepted = order.commands.map((c) => c.body).find((c) => c.type === 'order.accepted')!;
    const shipmentId = accepted.shipmentId;
    await work(order);
    await settle(siteId);
    const reply = await device({ type: 'truck.inbound', truckId, siteId }, { type: 'gate.arrived', truckId, siteId });
    const dock = reply.commands.map((c) => c.body).find((c) => c.type === 'truck.dock' && c.truckId === truckId) as { dockId: string } | undefined;
    return { shipmentId, dockId: dock?.dockId ?? null, reply };
  }
  /** Completes every task handed out until none are left. */
  async function work(reply: DeviceEventReply, report?: (task: TaskDto) => { units?: number; damaged?: boolean; missing?: boolean; skip?: boolean } | undefined) {
    const commands = [...reply.commands];
    const seen = [...commands];
    while (commands.length) {
      const c = commands.shift()!.body;
      if (c.type !== 'forklift.task') continue;
      for (const task of [c.task, ...c.also]) {
        const ids = { taskId: task.id, forkliftId: c.forkliftId }, said = report?.(task);
        if (said?.skip) continue;
        const next = await device(said?.missing ? { type: 'pallet.missing', ...ids } : task.kind === 'count' ? { type: 'pallet.counted', ...ids, units: said?.units ?? task.units } : task.kind === 'check' ? { type: 'pallet.checked', ...ids, units: said?.units ?? task.units, damaged: said?.damaged ?? false } : { type: 'pallet.scanned', ...ids });
        if (next.results[0]!.status !== 'accepted') throw new Error(`${task.kind}: ${next.results[0]!.reason}`);
        commands.push(...next.commands);
        seen.push(...next.commands);
      }
    }
    return seen.map((c) => c.body);
  }
  /** Finishes the work inside a building, also what was handed out earlier. An aisle takes one vehicle at a time, so one left standing there holds up the rest. */
  async function settle(siteId: string, report?: Parameters<typeof work>[1]) {
    for (;;) {
      const task = (await bootstrap()).tasks.find((t) => t.siteId === siteId && t.status === 'assigned' && !t.dockId);
      if (!task) return;
      await work({ results: [], commands: [{ id: 0, body: { type: 'forklift.task', forkliftId: task.forkliftId!, task, also: [] } }] }, report);
    }
  }
  /** Brings a truck with goods from outside to a site's dock. The goods are still on it. */
  async function deliver(truckId: string, siteId: string, pallets: number, hall = 'D') {
    const order = await device({ type: 'order.received', truckId, hall, carrier: 'Test', customer: 'Supplier', originSiteId: null, destSiteId: siteId, origin: 'Leeds', destination: siteId, pallets, dueAt: new Date(Date.now() + 36e5).toISOString() });
    const { shipmentId } = order.commands.map((c) => c.body).find((c) => c.type === 'order.accepted')!;
    const at = await device({ type: 'shipment.picked', shipmentId }, { type: 'shipment.collected', shipmentId }, { type: 'truck.inbound', truckId, siteId }, { type: 'gate.arrived', truckId, siteId });
    const { dockId } = at.commands.map((c) => c.body).find((c) => c.type === 'truck.dock') as { dockId: string };
    return { shipmentId, receiptId: shipmentId.replace('SHP', 'RCP'), dockId, docked: await device({ type: 'dock.arrived', truckId, dockId }) };
  }
  const bootstrap = async () => (await request('GET', '/device/v1/bootstrap', { headers: auth })).body as import('@warehoused/contracts').DeviceBootstrap;
  return { app, base, database, close, credentials, request, login, cookies, device, arrive, deliver, work, settle, bootstrap, auth };
}
export type Harness = Awaited<ReturnType<typeof start>>;
