import { index, jsonb, pgSchema, text, integer } from 'drizzle-orm/pg-core';
import type { ReceiptDto, ReceiptLineDto } from '@warehoused/contracts';
import { isoTime } from '../../platform/schema.js';

export const receivingSchema = pgSchema('receiving');
export const receipts = receivingSchema.table('receipts', {
  id: text('id').primaryKey(),
  siteId: text('site_id').notNull(),
  shipmentId: text('shipment_id').notNull().unique(),
  truckId: text('truck_id').notNull(),
  supplier: text('supplier').notNull(),
  status: text('status').$type<ReceiptDto['status']>().notNull().default('expected'),
  lines: jsonb('lines').$type<ReceiptLineDto[]>().notNull(),
  openIssues: integer('open_issues').notNull().default(0),
  createdAt: isoTime('created_at').notNull(),
  arrivedAt: isoTime('arrived_at'),
  checkedAt: isoTime('checked_at'),
  closedAt: isoTime('closed_at'),
  version: integer('version').notNull().default(1),
}, (t) => [index('receipts_open').on(t.status, t.openIssues)]);
