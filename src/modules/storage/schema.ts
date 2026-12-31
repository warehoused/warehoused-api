import { sql } from 'drizzle-orm';
import { boolean, index, integer, pgSchema, text, uniqueIndex } from 'drizzle-orm/pg-core';
import type { AisleDto, PlaceDto } from '@warehoused/contracts';
import { isoTime } from '../../platform/schema.js';

export const storageSchema = pgSchema('storage');
export const aisles = storageSchema.table('aisles', {
  id: text('id').primaryKey(),
  siteId: text('site_id').notNull(),
  letter: text('letter').notNull(),
  area: text('area').$type<AisleDto['area']>().notNull(),
  speed: text('speed').$type<AisleDto['speed']>().notNull(),
  levels: integer('levels').notNull(),
  status: text('status').$type<AisleDto['status']>().notNull().default('open'),
  picks: boolean('picks').notNull().default(false),
  version: integer('version').notNull().default(1),
});
/** One row per position. A position holds one pallet, so taking it is a single guarded update. */
export const places = storageSchema.table('places', {
  id: text('id').primaryKey(),
  siteId: text('site_id').notNull(),
  kind: text('kind').$type<PlaceDto['kind']>().notNull(),
  aisle: text('aisle'),
  level: integer('level'),
  status: text('status').$type<PlaceDto['status']>().notNull().default('free'),
  palletId: text('pallet_id'),
  skuId: text('sku_id'),
  since: isoTime('since'),
  /** Copied from the pallet, so a whole building can be drawn from this table alone. */
  expiresAt: isoTime('expires_at'),
  countedAt: isoTime('counted_at'),
  face: text('face'),
  version: integer('version').notNull().default(1),
}, (t) => [
  index('places_free').on(t.siteId, t.kind, t.status), index('places_pallet').on(t.palletId),
  uniqueIndex('places_one_per_pallet').on(t.palletId).where(sql`${t.status} = 'occupied'`),
]);
