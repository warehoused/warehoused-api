import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { loadConfig } from '../src/config.js';
import { ORIGIN, start, type Harness } from './helpers.js';

let h: Harness;
beforeAll(async () => { h = await start(); });
afterAll(() => h.close());

describe('sign-in', () => {
  it('sets httpOnly, same-site cookies and never returns the hash', async () => {
    const user = h.credentials.users[0]!;
    const res = await h.request('POST', '/api/v1/auth/login', { body: { email: user.email, password: user.password } });
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain('argon2');
    for (const c of res.headers.getSetCookie()) { expect(c).toContain('HttpOnly'); expect(c).toContain('SameSite=Strict'); }
  });
  it('gives the same answer for a wrong password and an unknown email', async () => {
    const a = await h.request('POST', '/api/v1/auth/login', { body: { email: 'nobody@warehoused.example', password: 'x' } });
    const b = await h.request('POST', '/api/v1/auth/login', { body: { email: 'manager@warehoused.example', password: 'x' } });
    expect([a.status, a.body.error.message]).toEqual([b.status, b.body.error.message]);
  });
  it('locks an account after repeated failures, even for the right password', async () => {
    const user = h.credentials.users.find((u) => u.role === 'viewer')!;
    for (let i = 0; i < 5; i++) await h.request('POST', '/api/v1/auth/login', { body: { email: user.email, password: 'wrong' } });
    expect((await h.request('POST', '/api/v1/auth/login', { body: { email: user.email, password: user.password } })).status).toBe(403);
    await h.database.db.execute(sql`update identity.users set locked_until = null, failed_logins = 0`);
  });
  it('limits login attempts per address', async () => {
    const statuses = [];
    for (let i = 0; i < 12; i++) statuses.push((await h.request('POST', '/api/v1/auth/login', { body: { email: 'a@b.example', password: 'x' }, headers: { 'x-forwarded-for': '10.9.9.9' } })).status);
    expect(statuses.at(-1)).toBe(429);
  });
  it('rotates refresh tokens and ends the session when an old one returns', async () => {
    const first = await h.login('manager');
    const second = await h.request('POST', '/api/v1/auth/refresh', { cookie: first });
    expect(second.status).toBe(200);
    const fresh = h.cookies(second.headers);
    await h.database.db.execute(sql`update identity.sessions set rotated_at = now() - interval '1 minute'`);
    expect((await h.request('POST', '/api/v1/auth/refresh', { cookie: first })).status).toBe(401);
    expect((await h.request('GET', '/api/v1/auth/me', { cookie: fresh })).status).toBe(401);
    expect((await h.request('POST', '/api/v1/auth/refresh', { cookie: fresh })).status).toBe(401);
  });
  it('makes the access token useless after sign-out', async () => {
    const cookie = await h.login('manager');
    expect((await h.request('POST', '/api/v1/auth/logout', { cookie })).status).toBe(204);
    expect((await h.request('GET', '/api/v1/auth/me', { cookie })).status).toBe(401);
  });
});

describe('access', () => {
  it('refuses every documented route without credentials', async () => {
    const spec = (await h.request('GET', '/docs-json')).body as { paths: Record<string, Record<string, unknown>> };
    const open = ['/health/live', '/health/ready', '/api/v1/meta', '/api/v1/auth/login', '/api/v1/auth/refresh'];
    let checked = 0;
    for (const [path, methods] of Object.entries(spec.paths)) {
      if (open.includes(path)) continue;
      for (const method of Object.keys(methods)) {
        const res = await h.request(method.toUpperCase(), path.replace(/\{\w+\}/g, 'x'), method === 'get' ? {} : { body: {} });
        expect([path, method, res.status]).toEqual([path, method, 401]);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(25);
  });
  it('enforces roles', async () => {
    const [viewer, operator, manager] = [await h.login('viewer'), await h.login('operator'), await h.login('manager')];
    const speed = { body: { speed: 4 } };
    expect((await h.request('POST', '/api/v1/demo/speed', { cookie: viewer, ...speed })).status).toBe(403);
    expect((await h.request('POST', '/api/v1/demo/speed', { cookie: operator, ...speed })).status).toBe(403);
    expect((await h.request('POST', '/api/v1/demo/speed', { cookie: manager, ...speed })).status).toBe(200);
    expect((await h.request('GET', '/api/v1/admin/audit', { cookie: manager })).status).toBe(403);
    expect((await h.request('POST', '/api/v1/forklifts/FL-10/recall', { cookie: viewer, body: { expectedVersion: 1 } })).status).toBe(403);
  });
  it('keeps an operator inside their own sites', async () => {
    const cookie = await h.login('operator');
    const sites = (await h.request('GET', '/api/v1/sites', { cookie })).body as { id: string }[];
    expect(sites.map((s) => s.id)).toEqual(['WH-01', 'WH-02']);
    for (const path of ['inventory', 'docks', 'forklifts', 'kpis', 'alerts']) {
      const rows = (await h.request('GET', `/api/v1/${path}`, { cookie })).body as { siteId: string }[];
      expect(rows.every((r) => ['WH-01', 'WH-02'].includes(r.siteId))).toBe(true);
    }
    expect((await h.request('GET', '/api/v1/pallets?siteId=WH-05', { cookie })).status).toBe(403);
    const other = (await h.bootstrap()).forklifts.find((f) => f.siteId === 'WH-05')!.id;
    expect((await h.request('POST', `/api/v1/forklifts/${other}/recall`, { cookie, body: { expectedVersion: 1 } })).status).toBe(403);
    const hits = (await h.request('GET', '/api/v1/search?q=RT-', { cookie })).body as { siteId: string }[];
    expect(hits.every((x) => x.siteId !== 'WH-05')).toBe(true);
  });
  it('refuses writes from another origin', async () => {
    const cookie = await h.login('manager');
    expect((await h.request('POST', '/api/v1/demo/speed', { cookie, body: { speed: 1 }, headers: { origin: 'https://evil.example' } })).status).toBe(403);
  });
  it('rejects malformed input without leaking internals', async () => {
    const cookie = await h.login('manager');
    const res = await h.request('POST', '/api/v1/demo/speed', { cookie, body: { speed: 999, extra: 1 } });
    expect(res.status).toBe(400);
    expect(res.body.error.requestId).toBeTruthy();
    expect(JSON.stringify(res.body)).not.toMatch(/node_modules|at .+\.ts/);
  });
  it('sends security headers', async () => {
    const res = await h.request('GET', '/health/live');
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });
});

describe('device keys', () => {
  it('limits a key to its sites and stops it once revoked', async () => {
    const cookie = await h.login('admin');
    const made = await h.request('POST', '/api/v1/admin/device-keys', { cookie, body: { name: 'Gate 3', siteIds: ['WH-03'] } });
    const headers = { authorization: `Bearer ${made.body.key}` };
    const list = await h.request('GET', '/api/v1/admin/device-keys', { cookie });
    expect(JSON.stringify(list.body)).not.toContain(made.body.key.slice(made.body.key.indexOf(made.body.id) + made.body.id.length + 1));
    const event = { id: randomUUID(), at: new Date().toISOString(), type: 'gate.arrived', truckId: 'TRK-2101', siteId: 'WH-01' };
    const res = await h.request('POST', '/device/v1/events', { headers, body: { events: [event] } });
    expect(res.body.results[0]).toMatchObject({ status: 'rejected', reason: 'This device key does not cover that site' });
    expect((await h.request('GET', '/device/v1/bootstrap', { headers })).status).toBe(403);
    expect((await h.request('POST', `/api/v1/admin/device-keys/${made.body.id}/revoke`, { cookie })).status).toBe(204);
    expect((await h.request('POST', '/device/v1/events', { headers, body: { events: [event] } })).status).toBe(401);
  });
  it('refuses replayed telemetry', async () => {
    const batch = { seq: 100, clock: new Date().toISOString(), positions: [] };
    expect((await h.request('POST', '/device/v1/telemetry', { headers: h.auth, body: batch })).status).toBe(204);
    expect((await h.request('POST', '/device/v1/telemetry', { headers: h.auth, body: batch })).status).toBe(409);
  });
});

describe('live socket', () => {
  const connect = (headers: Record<string, string>) => new Promise<{ status: number; socket?: WebSocket }>((resolve) => {
    const socket = new WebSocket(`${h.base.replace('http', 'ws')}/ws`, { headers });
    socket.on('open', () => resolve({ status: 101, socket }));
    socket.on('unexpected-response', (_, res) => resolve({ status: res.statusCode! }));
    socket.on('error', () => undefined);
  });
  it('needs a session and our own origin', async () => {
    const cookie = await h.login('viewer');
    expect((await connect({ origin: ORIGIN })).status).toBe(401);
    expect((await connect({ origin: 'https://evil.example', cookie })).status).toBe(403);
  });
  it('sends an operator only their own sites, in the snapshot and afterwards', async () => {
    const { socket } = await connect({ origin: ORIGIN, cookie: await h.login('operator') });
    const messages: { t: string; entity?: string; data?: { siteId?: string | null; originSiteId?: string | null } }[] = [];
    socket!.on('message', (raw) => messages.push(JSON.parse(String(raw))));
    socket!.send('{"t":"sync"}');
    await expect.poll(() => messages.length).toBeGreaterThan(0);
    const snapshot = messages[0] as unknown as { data: { sites: { id: string }[]; entities: Record<string, { siteId?: string }[]> } };
    expect(snapshot.data.sites).toHaveLength(2);
    expect(snapshot.data.entities.forklift!.every((f) => f.siteId === 'WH-01' || f.siteId === 'WH-02')).toBe(true);
    await h.arrive('TRK-2108', 'WH-05');
    await h.arrive('TRK-2115', 'WH-02');
    await expect.poll(() => messages.some((m) => m.entity === 'visit')).toBe(true);
    expect(JSON.stringify(messages.slice(1))).not.toContain('WH-05');
    socket!.close();
  });
});

it('keeps the audit log append-only', async () => {
  const cookie = await h.login('manager');
  await h.request('POST', '/api/v1/demo/speed', { cookie, body: { speed: 1 } });
  await expect(h.database.db.execute(sql`delete from platform.audit_log`)).rejects.toThrow();
  await expect(h.database.db.execute(sql`update platform.audit_log set actor = 'x'`)).rejects.toThrow();
});

it('refuses to start in production without real secrets', () => {
  const dir = `${process.env.TEMP ?? '/tmp'}/wh-config-${randomUUID()}`;
  expect(() => loadConfig({ NODE_ENV: 'production', DATA_DIR: dir })).toThrow('JWT_SECRET');
  expect(() => loadConfig({ NODE_ENV: 'production', DATA_DIR: dir, JWT_SECRET: 'x'.repeat(40) })).toThrow('DATABASE_URL');
});

it('shows demo passwords only when asked to', async () => {
  expect((await h.request('GET', '/api/v1/meta')).body).toEqual({ contractVersion: expect.any(String), demo: true });
  const env = { JWT_SECRET: 'x'.repeat(32), DATABASE_URL: 'postgres://x', WEB_ORIGINS: 'https://x.example', NODE_ENV: 'production', DEMO_PUBLIC_ACCOUNTS: 'true' };
  expect(loadConfig(env).demoPublic).toBe(false);
  expect(loadConfig({ ...env, DEMO_MODE: 'true' }).demoPublic).toBe(true);
});

describe('a public demo', () => {
  let open: Harness;
  beforeAll(async () => { open = await start({ demoPublic: true }); });
  afterAll(() => open.close());

  it('shows the accounts, but never the device key', async () => {
    const { body } = await open.request('GET', '/api/v1/meta');
    expect(body.accounts.map((a: { role: string }) => a.role).sort()).toEqual(['admin', 'manager', 'operator', 'viewer']);
    expect(body.resetHours).toBe(24);
    expect(JSON.stringify(body)).not.toContain(open.credentials.deviceKey);
    for (const { email, password } of body.accounts) expect((await open.request('POST', '/api/v1/auth/login', { body: { email, password } })).status).toBe(200);
  });
  it('cannot be locked or stopped by a visitor', async () => {
    const { email } = open.credentials.users.find((u) => u.role === 'viewer')!;
    for (let i = 0; i < 6; i++) await open.request('POST', '/api/v1/auth/login', { body: { email, password: 'wrong' } });
    await open.login('viewer');
    const cookie = await open.login('admin'), id = open.credentials.deviceKey.split('_')[1]!;
    expect((await open.request('POST', `/api/v1/admin/device-keys/${id}/revoke`, { cookie })).status).toBe(403);
    expect((await open.request('POST', '/api/v1/admin/device-keys', { cookie, body: { name: 'Mine', siteIds: null } })).status).toBe(403);
    expect((await open.bootstrap()).trucks.length).toBeGreaterThan(0);
  });
});
