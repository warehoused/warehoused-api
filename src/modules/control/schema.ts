import { index, integer, pgSchema, text, uniqueIndex } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import type { CountDto } from '@warehoused/contracts';
import { isoTime } from '../../platform/schema.js';

export const controlSchema = pgSchema('control');
export const counts = controlSchema.table('counts', {
  id: text('id').primaryKey(),
  siteId: text('site_id').notNull(),
  placeId: text('place_id').notNull(),
  palletId: text('pallet_id').notNull(),
  skuId: text('sku_id').notNull(),
  sku: text('sku').notNull(),
  unitsPerPallet: integer('units_per_pallet').notNull(),
  reason: text('reason').$type<CountDto['reason']>().notNull(),
  status: text('status').$type<CountDto['status']>().notNull().default('counting'),
  expected: integer('expected'),
  counted: integer('counted'),
  outcome: text('outcome').$type<CountDto['outcome']>(),
  openedAt: isoTime('opened_at').notNull(),
  closedAt: isoTime('closed_at'),
  /** Who counted, or who decided. */
  actor: text('actor'),
  version: integer('version').notNull().default(1),
}, (t) => [index('counts_site').on(t.siteId, t.openedAt), uniqueIndex('counts_one_open_per_pallet').on(t.palletId).where(sql`${t.status} <> 'done'`)]);
export const countNumber = controlSchema.sequence('count_number', { startWith: 1001 });
