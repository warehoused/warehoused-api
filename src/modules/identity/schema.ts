import { index, integer, jsonb, pgSchema, text } from 'drizzle-orm/pg-core';
import type { Role } from '@warehoused/contracts';
import { isoTime } from '../../platform/schema.js';

export const identity = pgSchema('identity');

export const users = identity.table('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  name: text('name').notNull(),
  role: text('role').$type<Role>().notNull(),
  sites: jsonb('sites').$type<string[] | null>(),
  passwordHash: text('password_hash').notNull(),
  failedLogins: integer('failed_logins').notNull().default(0),
  lockedUntil: isoTime('locked_until'),
});

/** One row per sign-in. The refresh token rotates in place; the previous one is kept to detect theft. */
export const sessions = identity.table('sessions', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull(),
  previousHash: text('previous_hash'),
  rotatedAt: isoTime('rotated_at').notNull(),
  expiresAt: isoTime('expires_at').notNull(),
  revokedAt: isoTime('revoked_at'),
}, (t) => [index('sessions_user').on(t.userId)]);

export const deviceKeys = identity.table('device_keys', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  hash: text('hash').notNull(),
  sites: jsonb('sites').$type<string[] | null>(),
  createdAt: isoTime('created_at').notNull(),
  revokedAt: isoTime('revoked_at'),
});
