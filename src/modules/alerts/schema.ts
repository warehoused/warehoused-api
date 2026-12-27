import { index, integer, jsonb, pgSchema, text, uniqueIndex } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import type { AlertDto } from '@warehoused/contracts';
import { isoTime } from '../../platform/schema.js';

export const alertsSchema = pgSchema('alerts');
export const alerts = alertsSchema.table('alerts', {
  id: text('id').primaryKey(),
  /** One open alert per cause. */
  cause: text('cause').notNull(),
  siteId: text('site_id').notNull(),
  kind: text('kind').$type<AlertDto['kind']>().notNull(),
  severity: text('severity').$type<AlertDto['severity']>().notNull(),
  title: text('title').notNull(),
  detail: text('detail').notNull(),
  entity: jsonb('entity').$type<AlertDto['entity']>().notNull(),
  openedAt: isoTime('opened_at').notNull(),
  ackedAt: isoTime('acked_at'),
  resolvedAt: isoTime('resolved_at'),
  version: integer('version').notNull().default(1),
}, (t) => [uniqueIndex('alerts_open_cause').on(t.cause).where(sql`${t.resolvedAt} is null`), index('alerts_site').on(t.siteId, t.openedAt)]);
