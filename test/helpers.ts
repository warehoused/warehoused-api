import type { AddressInfo } from 'node:net';
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { DEFAULT_SITE } from './constants.js';
import { createApp } from '../src/app.js';
import type { Config } from '../src/config.js';
import { DemoService } from '../src/demo.js';
import type { DeviceEventInput, DeviceEventReply, Role } from '@warehoused/contracts';

export const ORIGIN = 'http://localhost:5180';
export const testConfig = (): Config => ({
  production: false, port: 0, host: '127.0.0.1', databaseUrl: null, dataDir: null,
  jwtSecret: randomBytes(32).toString('hex'), webOrigins: [ORIGIN], demo: true, trustProxy: 1,
});

/** With TEST_DATABASE_URL set, every harness gets its own PostgreSQL database. */
async function ownDatabase() {
  const admin = process.env.TEST_DATABASE_URL;
  if (!admin) return { url: null, drop: async () => undefined };
  const name = `test_${randomBytes(6).toString('hex')}`;
  const run = async (sql: string) => { const c = new pg.Client(admin); await c.connect(); await c.query(sql); await c.end(); };
  await run(`create database ${name}`);
  const url = new URL(admin);
  url.pathname = `/${name}`;
  return { url: url.href, drop: () => run(`drop database ${name} with (force)`) };
}

export async function start() {
  const own = await ownDatabase();
  const { app, database, close: stop } = await createApp({ ...testConfig(), databaseUrl: own.url });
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
  async function arrive(truckId: string, siteId: string = DEFAULT_SITE, pallets = 2) {
    const order = await device({ type: 'order.received', truckId, carrier: 'Test', customer: 'C', originSiteId: siteId, destSiteId: null, origin: siteId, destination: 'York', pallets, dueAt: new Date(Date.now() + 36e5).toISOString() });
    const accepted = order.commands.map((c) => c.body).find((c) => c.type === 'order.accepted')!;
    const shipmentId = accepted.shipmentId;
    const reply = await device({ type: 'shipment.picked', shipmentId }, { type: 'truck.inbound', truckId, siteId }, { type: 'gate.arrived', truckId, siteId });
    const dock = reply.commands.map((c) => c.body).find((c) => c.type === 'truck.dock' && c.truckId === truckId) as { dockId: string } | undefined;
    return { shipmentId, dockId: dock?.dockId ?? null, reply };
  }
  /** Completes every task handed out until none are left. */
  async function work(reply: DeviceEventReply) {
    const commands = [...reply.commands];
    const seen = [...commands];
    while (commands.length) {
      const c = commands.shift()!.body;
      if (c.type !== 'forklift.task') continue;
      const next = await device({ type: 'pallet.scanned', taskId: c.task.id, forkliftId: c.forkliftId });
      commands.push(...next.commands);
      seen.push(...next.commands);
    }
    return seen.map((c) => c.body);
  }
  const bootstrap = async () => (await request('GET', '/device/v1/bootstrap', { headers: auth })).body as import('@warehoused/contracts').DeviceBootstrap;
  return { app, base, database, close, credentials, request, login, cookies, device, arrive, work, bootstrap, auth };
}
export type Harness = Awaited<ReturnType<typeof start>>;
