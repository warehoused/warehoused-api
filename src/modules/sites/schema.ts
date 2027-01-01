import { integer, jsonb, pgSchema, text } from 'drizzle-orm/pg-core';
import type { SiteDto, SiteLayout } from '@warehoused/contracts';

export const sitesSchema = pgSchema('sites');
export const sites = sitesSchema.table('sites', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  kind: text('kind').$type<SiteDto['kind']>().notNull(),
  address: text('address').notNull(),
  capacity: integer('capacity').notNull(),
  /** The building, as drawn and driven in. Null only in data from before layouts were stored. */
  layout: jsonb('layout').$type<SiteLayout>(),
  layoutVersion: integer('layout_version').notNull().default(1),
});
