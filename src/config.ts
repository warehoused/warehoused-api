import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SiteLayout } from '@warehoused/contracts';

export interface Config {
  production: boolean;
  port: number;
  host: string;
  databaseUrl: string | null;
  /** Folder for the embedded database and generated secrets. null keeps everything in memory. */
  dataDir: string | null;
  jwtSecret: string;
  webOrigins: string[];
  demo: boolean;
  /** Buildings the demo data is made for. The default ones if left out. */
  layouts?: readonly SiteLayout[];
  /** Restores the demo data after this many hours. 0 never does. */
  demoResetHours: number;
  /** Shows the demo accounts and their passwords to every visitor. */
  demoPublic: boolean;
  /** Number of reverse proxies in front of the API whose forwarded address is trusted. */
  trustProxy: number;
}

export const CONFIG = Symbol('CONFIG');

export function loadConfig(env = process.env): Config {
  const production = env.NODE_ENV === 'production';
  const dataDir = env.DATA_DIR ?? '.data';
  mkdirSync(dataDir, { recursive: true });
  let jwtSecret = env.JWT_SECRET;
  if (production) {
    if (!jwtSecret || jwtSecret.length < 32) throw new Error('JWT_SECRET must be set to at least 32 characters in production');
    if (!env.DATABASE_URL) throw new Error('DATABASE_URL must be set in production');
    if (!env.WEB_ORIGINS) throw new Error('WEB_ORIGINS must be set in production');
  }
  if (!jwtSecret) {
    const file = join(dataDir, 'jwt-secret');
    if (!existsSync(file)) writeFileSync(file, randomBytes(48).toString('base64url'), { mode: 0o600 });
    jwtSecret = readFileSync(file, 'utf8').trim();
  }
  const demoResetHours = Number(env.DEMO_RESET_HOURS || 0);
  if (!(demoResetHours >= 0)) throw new Error('DEMO_RESET_HOURS must be a number of hours, or 0');
  const demo = env.DEMO_MODE ? env.DEMO_MODE === 'true' : !production;
  return {
    production,
    port: Number(env.PORT ?? 4000),
    host: env.HOST ?? (production ? '0.0.0.0' : '127.0.0.1'),
    databaseUrl: env.DATABASE_URL ?? null,
    dataDir,
    jwtSecret,
    webOrigins: (env.WEB_ORIGINS ?? 'http://localhost:5180,http://127.0.0.1:5180').split(',').map((s) => s.trim()),
    demo,
    demoPublic: demo && env.DEMO_PUBLIC_ACCOUNTS === 'true',
    demoResetHours,
    trustProxy: Number(env.TRUST_PROXY ?? 0),
  };
}
