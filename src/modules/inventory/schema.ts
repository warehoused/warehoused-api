import { doublePrecision, index, integer, jsonb, pgSchema, primaryKey, text } from 'drizzle-orm/pg-core';
import type { PalletDto, PalletLook, Spot } from '@warehoused/contracts';
import { isoTime } from '../../platform/schema.js';

export const inventorySchema = pgSchema('inventory');
export const skus = inventorySchema.table('skus', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  category: text('category').notNull(),
  look: text('look').$type<PalletLook>().notNull(),
  unitsPerPallet: integer('units_per_pallet').notNull(),
  unitKg: doublePrecision('unit_kg').notNull(),
});
/** Which site stocks which SKU, and the level that triggers an alert. */
export const stockRules = inventorySchema.table('stock_rules', {
  siteId: text('site_id').notNull(),
  skuId: text('sku_id').notNull().references(() => skus.id),
  minPallets: integer('min_pallets').notNull(),
}, (t) => [primaryKey({ columns: [t.siteId, t.skuId] })]);
export const pallets = inventorySchema.table('pallets', {
  id: text('id').primaryKey(),
  siteId: text('site_id'),
  skuId: text('sku_id').notNull().references(() => skus.id),
  units: integer('units').notNull(),
  weightKg: doublePrecision('weight_kg').notNull(),
  lot: text('lot').notNull(),
  receivedAt: isoTime('received_at'),
  status: text('status').$type<PalletDto['status']>().notNull(),
  slot: integer('slot'),
  location: text('location').notNull(),
  shipmentId: text('shipment_id'),
  version: integer('version').notNull().default(1),
}, (t) => [index('pallets_stock').on(t.siteId, t.skuId, t.status), index('pallets_shipment').on(t.shipmentId)]);
/** Every arrival and departure, which is where the daily change comes from. */
export const movements = inventorySchema.table('movements', {
  palletId: text('pallet_id').notNull(),
  siteId: text('site_id').notNull(),
  delta: integer('delta').notNull(),
  at: isoTime('at').notNull(),
  source: jsonb('source').$type<{ from: Spot; to: Spot }>().notNull(),
}, (t) => [index('movements_day').on(t.siteId, t.at)]);
export const palletNumber = inventorySchema.sequence('pallet_number', { startWith: 100000 });
