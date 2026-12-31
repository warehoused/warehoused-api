import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { hash, verify } from '@node-rs/argon2';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { jwtVerify, SignJWT } from 'jose';
import { UserDto } from '@warehoused/contracts';
import { CONFIG, type Config } from '../../config.js';
import { DB, type Database, type Tx } from '../../platform/db.js';
import { DomainError, notFound } from '../../platform/errors.js';
import type { DevicePrincipal } from '../../platform/http.js';
import { deviceKeys, sessions, users } from './schema.js';

const ACCESS_SECONDS = 15 * 60;
const REFRESH_DAYS = 7;
const MAX_FAILURES = 5;
/** Two tabs may refresh at once; the token just replaced stays valid this long. */
const ROTATION_GRACE_MS = 10_000;

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const denied = () => new DomainError('forbidden', 'Email or password is incorrect');

export interface Tokens { access: string; refresh: string | null; user: UserDto }

@Injectable()
export class IdentityService {
  private readonly secret: Uint8Array;
  private readonly lockout: boolean;
  private readonly dummyHash = hash(randomUUID());

  constructor(@Inject(DB) private readonly database: Database, @Inject(CONFIG) config: Config) {
    this.secret = new TextEncoder().encode(config.jwtSecret);
    // Guessing a password that is on show gains nothing, but a lock would keep every other visitor out.
    this.lockout = !config.demoPublic;
  }

  static hashPassword = (password: string) => hash(password);

  async login(email: string, password: string): Promise<Tokens> {
    const db = this.database.db;
    const [user] = await db.select().from(users).where(eq(users.email, email.toLowerCase()));
    // Always spend the hashing time, so timing does not reveal which emails exist.
    const ok = await verify(user?.passwordHash ?? (await this.dummyHash), password);
    if (user?.lockedUntil && Date.parse(user.lockedUntil) > Date.now()) throw denied();
    if (!user || !ok) {
      if (user && this.lockout) {
        const failures = user.failedLogins + 1;
        const lock = failures >= MAX_FAILURES ? new Date(Date.now() + Math.min(2 ** (failures - MAX_FAILURES), 15) * 60_000).toISOString() : null;
        await db.update(users).set({ failedLogins: failures, lockedUntil: lock }).where(eq(users.id, user.id));
      }
      throw denied();
    }
    if (user.failedLogins) await db.update(users).set({ failedLogins: 0, lockedUntil: null }).where(eq(users.id, user.id));
    const id = randomUUID();
    const secret = randomBytes(32).toString('base64url');
    await db.insert(sessions).values({ id, userId: user.id, tokenHash: sha(secret), rotatedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + REFRESH_DAYS * 864e5).toISOString() });
    return { access: await this.sign(user.id, id), refresh: `${id}.${secret}`, user: UserDto.parse(user) };
  }

  async refresh(token: string): Promise<Tokens> {
    const expired = new DomainError('forbidden', 'Your session has ended. Sign in again.');
    const [id = '', secret = ''] = token.split('.');
    const db = this.database.db;
    const [session] = await db.select().from(sessions).where(eq(sessions.id, id));
    if (!session || session.revokedAt || Date.parse(session.expiresAt) < Date.now()) throw expired;
    const [user] = await db.select().from(users).where(eq(users.id, session.userId));
    if (!user) throw expired;
    const given = sha(secret);
    if (!same(given, session.tokenHash)) {
      const recent = Date.now() - Date.parse(session.rotatedAt) < ROTATION_GRACE_MS;
      if (session.previousHash && same(given, session.previousHash) && recent) {
        return { access: await this.sign(user.id, id), refresh: null, user: UserDto.parse(user) };
      }
      // An old token came back: assume it was stolen and end the session for everyone holding it.
      await this.revoke(id);
      throw expired;
    }
    const next = randomBytes(32).toString('base64url');
    const rotated = await db.update(sessions)
      .set({ tokenHash: sha(next), previousHash: session.tokenHash, rotatedAt: new Date().toISOString() })
      .where(and(eq(sessions.id, id), eq(sessions.tokenHash, session.tokenHash), isNull(sessions.revokedAt))).returning();
    return { access: await this.sign(user.id, id), refresh: rotated.length ? `${id}.${next}` : null, user: UserDto.parse(user) };
  }

  async revoke(sessionId: string) {
    await this.database.db.update(sessions).set({ revokedAt: new Date().toISOString() }).where(eq(sessions.id, sessionId));
  }

  private sign(userId: string, sessionId: string) {
    return new SignJWT({ sid: sessionId }).setProtectedHeader({ alg: 'HS256' }).setSubject(userId)
      .setIssuer('warehoused').setIssuedAt().setExpirationTime(`${ACCESS_SECONDS}s`).sign(this.secret);
  }

  /** Checks the token and that its session is still live, so sign-out and role changes apply at once. */
  async authenticate(access: string): Promise<{ user: UserDto; sessionId: string; expiresAt: number } | null> {
    try {
      const { payload } = await jwtVerify(access, this.secret, { issuer: 'warehoused', algorithms: ['HS256'] });
      const [row] = await this.database.db.select({ user: users, revokedAt: sessions.revokedAt }).from(sessions)
        .innerJoin(users, eq(users.id, sessions.userId)).where(eq(sessions.id, String(payload.sid)));
      if (!row || row.revokedAt || row.user.id !== payload.sub) return null;
      return { user: UserDto.parse(row.user), sessionId: String(payload.sid), expiresAt: (payload.exp ?? 0) * 1000 };
    } catch {
      return null;
    }
  }

  /** Who a session belongs to, or null once it has ended. Lets long-lived sockets outlast one access token. */
  async sessionUser(sessionId: string): Promise<UserDto | null> {
    const [row] = await this.database.db.select({ user: users, session: sessions }).from(sessions).innerJoin(users, eq(users.id, sessions.userId)).where(eq(sessions.id, sessionId));
    return row && !row.session.revokedAt && Date.parse(row.session.expiresAt) > Date.now() ? UserDto.parse(row.user) : null;
  }

  async listUsers() {
    return (await this.database.db.select().from(users).orderBy(asc(users.email))).map((u) => UserDto.parse(u));
  }

  // ---------------------------------------------------------- device keys
  /** The full key is returned once and never stored. */
  async createDeviceKey(tx: Tx, name: string, sites: string[] | null) {
    const id = randomBytes(6).toString('hex');
    const secret = randomBytes(32).toString('base64url');
    await tx.insert(deviceKeys).values({ id, name, hash: sha(secret), sites, createdAt: new Date().toISOString() });
    return { id, name, siteIds: sites, key: `whd_${id}_${secret}` };
  }
  async listDeviceKeys() {
    const rows = await this.database.db.select().from(deviceKeys).orderBy(asc(deviceKeys.createdAt));
    return rows.map(({ id, name, sites, createdAt, revokedAt }) => ({ id, name, siteIds: sites, createdAt, revokedAt }));
  }
  async revokeDeviceKey(tx: Tx, id: string) {
    const rows = await tx.update(deviceKeys).set({ revokedAt: new Date().toISOString() }).where(eq(deviceKeys.id, id)).returning();
    if (!rows.length) throw notFound('Device key', id);
  }
  async authenticateDevice(header: string | undefined): Promise<DevicePrincipal | null> {
    const m = /^Bearer whd_([0-9a-f]{12})_([\w-]{43})$/.exec(header ?? '');
    if (!m) return null;
    const [row] = await this.database.db.select().from(deviceKeys).where(eq(deviceKeys.id, m[1]!));
    if (!row || row.revokedAt || !same(sha(m[2]!), row.hash)) return null;
    return { id: row.id, name: row.name, sites: row.sites ?? null };
  }
}
