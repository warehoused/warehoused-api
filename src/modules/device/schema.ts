import { bigint, bigserial, boolean, doublePrecision, jsonb, pgSchema, text } from 'drizzle-orm/pg-core';
import type { DeviceCommandBody, Position } from '@warehoused/contracts';
import { isoTime } from '../../platform/schema.js';

export const deviceSchema = pgSchema('device');
export const commands = deviceSchema.table('commands', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  body: jsonb('body').$type<DeviceCommandBody>().notNull(),
});
/** Ids of events already handled, so a resend changes nothing. */
export const receipts = deviceSchema.table('event_receipts', {
  id: text('id').primaryKey(),
  type: text('type').notNull(),
  rejected: text('rejected'),
  at: isoTime('at').notNull(),
});
export const cursors = deviceSchema.table('telemetry_cursors', {
  keyId: text('key_id').primaryKey(),
  seq: bigint('seq', { mode: 'number' }).notNull(),
});
/** One row: clock, speed and last positions, saved every few seconds. */
export const state = deviceSchema.table('state', {
  id: text('id').primaryKey(),
  clock: isoTime('clock').notNull(),
  speed: doublePrecision('speed').notNull(),
  paused: boolean('paused').notNull(),
  positions: jsonb('positions').$type<Position[]>().notNull(),
});
