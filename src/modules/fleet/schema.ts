import { boolean, index, integer, jsonb, pgSchema, text, uniqueIndex } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import type { ForkliftDto, PersonDto, Spot, TaskDto, TruckDto } from '@warehoused/contracts';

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
/** Who works where. Kept apart from the equipment, which changes hands. */
export const people = fleetSchema.table('people', {
  id: text('id').primaryKey(),
  siteId: text('site_id').notNull(),
  name: text('name').notNull(),
  role: text('role').$type<PersonDto['role']>().notNull(),
  shift: text('shift').$type<PersonDto['shift']>().notNull(),
  hall: text('hall'),
});
export const forklifts = fleetSchema.table('forklifts', {
  id: text('id').primaryKey(),
  siteId: text('site_id').notNull(),
  /** The part of the building it works in. */
  hall: text('hall').notNull().default('D'),
  kind: text('kind').$type<ForkliftDto['kind']>().notNull(),
  model: text('model').notNull(),
  operator: text('operator').notNull(),
  personId: text('person_id'),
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
  /** Place in the trip, for equipment that carries several pallets. */
  trip: integer('trip').notNull().default(0),
  version: integer('version').notNull().default(1),
}, (t) => [index('tasks_open').on(t.siteId, t.status), uniqueIndex('tasks_one_per_fork').on(t.forkliftId, t.trip).where(sql`${t.status} = 'assigned'`)]);
