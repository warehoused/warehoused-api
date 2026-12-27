import { integer, pgSchema, text } from 'drizzle-orm/pg-core';
import type { SiteDto } from '@warehoused/contracts';

export const sitesSchema = pgSchema('sites');
export const sites = sitesSchema.table('sites', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  kind: text('kind').$type<SiteDto['kind']>().notNull(),
  address: text('address').notNull(),
  capacity: integer('capacity').notNull(),
});
