import { boolean, index, integer, pgSchema, text, uniqueIndex } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import type { DockDto, VisitDto } from '@warehoused/contracts';
import { isoTime } from '../../platform/schema.js';

export const yardSchema = pgSchema('yard');
export const docks = yardSchema.table('docks', {
  id: text('id').primaryKey(),
  siteId: text('site_id').notNull(),
  index: integer('index').notNull(),
  name: text('name').notNull(),
  status: text('status').$type<DockDto['status']>().notNull().default('available'),
  truckId: text('truck_id'),
  blockedUntil: isoTime('blocked_until'),
  version: integer('version').notNull().default(1),
});
export const visits = yardSchema.table('visits', {
  id: text('id').primaryKey(),
  siteId: text('site_id').notNull(),
  truckId: text('truck_id').notNull(),
  shipmentId: text('shipment_id').notNull(),
  purpose: text('purpose').$type<VisitDto['purpose']>().notNull(),
  state: text('state').$type<VisitDto['state']>().notNull(),
  dockId: text('dock_id'),
  stageSlot: integer('stage_slot'),
  total: integer('total').notNull(),
  done: integer('done').notNull().default(0),
  held: boolean('held').notNull().default(false),
  arrivedAt: isoTime('arrived_at').notNull(),
  version: integer('version').notNull().default(1),
}, (t) => [
  uniqueIndex('visits_one_open_per_truck').on(t.truckId).where(sql`${t.state} <> 'departed'`),
  // A dock can be promised to one truck only, whatever the code above does.
  uniqueIndex('visits_one_truck_per_dock').on(t.dockId).where(sql`${t.state} in ('assigned', 'docked')`),
  index('visits_site').on(t.siteId, t.state),
]);
