import { boolean, doublePrecision, index, integer, pgSchema, text } from 'drizzle-orm/pg-core';
import type { ShipmentStatus } from '@warehoused/contracts';
import { isoTime } from '../../platform/schema.js';

export const shipmentsSchema = pgSchema('shipments');
export const shipments = shipmentsSchema.table('shipments', {
  id: text('id').primaryKey(),
  customer: text('customer').notNull(),
  carrier: text('carrier').notNull(),
  truckId: text('truck_id').notNull(),
  originSiteId: text('origin_site_id'),
  destSiteId: text('dest_site_id'),
  origin: text('origin').notNull(),
  destination: text('destination').notNull(),
  /** The part of the building its goods come from or go to. Null for old shipments. */
  hall: text('hall'),
  status: text('status').$type<ShipmentStatus>().notNull(),
  held: boolean('held').notNull().default(false),
  pallets: integer('pallets').notNull(),
  weightKg: doublePrecision('weight_kg').notNull().default(0),
  dueAt: isoTime('due_at').notNull(),
  confirmedAt: isoTime('confirmed_at').notNull(),
  pickedAt: isoTime('picked_at'),
  loadedAt: isoTime('loaded_at'),
  departedAt: isoTime('departed_at'),
  deliveredAt: isoTime('delivered_at'),
  version: integer('version').notNull().default(1),
}, (t) => [index('shipments_truck').on(t.truckId, t.status), index('shipments_delivered').on(t.deliveredAt)]);
export const counter = shipmentsSchema.sequence('shipment_number', { startWith: 80100 });
