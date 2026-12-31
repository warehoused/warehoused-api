import { boolean, index, integer, jsonb, pgSchema, text, uniqueIndex } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import type { ForkliftDto, Spot, TaskDto, TruckDto } from '@warehoused/contracts';

export const fleetSchema = pgSchema('fleet');
export const trucks = fleetSchema.table('trucks', {
  id: text('id').primaryKey(),
  carrier: text('carrier').notNull(),
  driver: text('driver').notNull(),
  plate: text('plate').notNull(),
  status: text('status').$type<TruckDto['status']>().notNull().default('off_site'),
  siteId: text('site_id'),
  shipmentId: text('shipment_id'),
  version: integer('version').notNull().default(1),
});
export const forklifts = fleetSchema.table('forklifts', {
  id: text('id').primaryKey(),
  siteId: text('site_id').notNull(),
  kind: text('kind').$type<ForkliftDto['kind']>().notNull().default('forklift'),
  model: text('model').notNull(),
  operator: text('operator').notNull(),
  slot: integer('slot').notNull(),
  status: text('status').$type<ForkliftDto['status']>().notNull().default('idle'),
  /** Recall as soon as the current pallet is down. */
  recallNext: boolean('recall_next').notNull().default(false),
  taskId: text('task_id'),
  dockId: text('dock_id'),
  movesToday: integer('moves_today').notNull().default(0),
  version: integer('version').notNull().default(1),
});
export const tasks = fleetSchema.table('tasks', {
  id: text('id').primaryKey(),
  seq: integer('seq').generatedAlwaysAsIdentity(),
  siteId: text('site_id').notNull(),
  kind: text('kind').$type<TaskDto['kind']>().notNull(),
  status: text('status').$type<TaskDto['status']>().notNull().default('pending'),
  held: boolean('held').notNull().default(false),
  forkliftId: text('forklift_id'),
  palletId: text('pallet_id').notNull(),
  shipmentId: text('shipment_id'),
  truckId: text('truck_id'),
  dockId: text('dock_id'),
  from: jsonb('from').$type<Spot>().notNull(),
  to: jsonb('to').$type<Spot>(),
  look: text('look').notNull(),
  units: integer('units').notNull().default(0),
  stops: jsonb('stops').$type<TaskDto['stops']>(),
  priority: integer('priority').notNull().default(0),
  version: integer('version').notNull().default(1),
}, (t) => [index('tasks_open').on(t.siteId, t.status), uniqueIndex('tasks_one_per_forklift').on(t.forkliftId).where(sql`${t.status} = 'assigned'`)]);
