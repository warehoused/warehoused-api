import { bigserial, boolean, doublePrecision, index, integer, jsonb, pgSchema, primaryKey, text } from 'drizzle-orm/pg-core';
import type { Area, CaseLine, MovementDto, PalletDto, PalletLook, Speed } from '@warehoused/contracts';
import { isoTime } from '../../platform/schema.js';

export const inventorySchema = pgSchema('inventory');
export const skus = inventorySchema.table('skus', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  category: text('category').notNull(),
  look: text('look').$type<PalletLook>().notNull(),
  area: text('area').$type<Area>().notNull().default('dry'),
  speed: text('speed').$type<Speed>().notNull().default('medium'),
  unitsPerPallet: integer('units_per_pallet').notNull(),
  unitKg: doublePrecision('unit_kg').notNull(),
  /** Consumer units in a case. `unitKg` is the weight of that case. */
  unitsPerCase: integer('units_per_case').notNull().default(1),
  /** Days a customer must still get. */
  minDays: integer('min_days').notNull().default(0),
  allergens: jsonb('allergens').$type<string[]>().notNull().default([]),
  odour: text('odour').$type<'strong' | 'absorbs'>(),
  /** Days it keeps. Null for goods that do not expire. */
  shelfDays: integer('shelf_days'),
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
  expiresAt: isoTime('expires_at'),
  countedAt: isoTime('counted_at'),
  counting: boolean('counting').notNull().default(false),
  /** Units an order picker is on the way to take. */
  promised: integer('promised').notNull().default(0),
  hold: jsonb('hold').$type<PalletDto['hold']>(),
  contents: jsonb('contents').$type<CaseLine[]>(),
  /** Set for mixed pallets, which have no product to tell. */
  area: text('area').$type<Area>(),
  status: text('status').$type<PalletDto['status']>().notNull(),
  /** The place it stands in, or stood in until it was picked up. */
  placeId: text('place_id'),
  slot: integer('slot'),
  /** Site it is being delivered to, until it is put away there. */
  boundFor: text('bound_for'),
  location: text('location').notNull(),
  shipmentId: text('shipment_id'),
  version: integer('version').notNull().default(1),
}, (t) => [index('pallets_stock').on(t.siteId, t.skuId, t.status), index('pallets_shipment').on(t.shipmentId)]);
/** Every change to stock, in order. Adding up the deltas always gives what is on hand. */
export const ledger = inventorySchema.table('ledger', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  at: isoTime('at').notNull(),
  siteId: text('site_id').notNull(),
  palletId: text('pallet_id').notNull(),
  skuId: text('sku_id').notNull(),
  lot: text('lot').notNull(),
  kind: text('kind').$type<MovementDto['kind']>().notNull(),
  from: text('from').notNull(),
  to: text('to').notNull(),
  units: integer('units').notNull(),
  palletDelta: integer('pallet_delta').notNull().default(0),
  unitDelta: integer('unit_delta').notNull().default(0),
  reason: text('reason').notNull(),
  actor: text('actor').notNull(),
}, (t) => [index('ledger_day').on(t.siteId, t.at), index('ledger_pallet').on(t.palletId)]);
export const palletNumber = inventorySchema.sequence('pallet_number', { startWith: 100000 });
