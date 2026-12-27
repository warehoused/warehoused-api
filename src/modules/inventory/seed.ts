import { AREAS, defaultAisles, parsePlace, placeName, RACK, SITE_IDS, sitePlaces, SPEEDS, yardId, type Area, type PalletLook, type Speed } from '@warehoused/contracts';
import type { Tx } from '../../platform/db.js';
import { ledger, pallets, skus, stockRules } from './schema.js';

const SKUS: [id: string, name: string, category: string, look: PalletLook, unitsPerPallet: number, unitKg: number, area: Area, speed: Speed][] = [
  ['CTN-A2', 'Carton Box A2', 'Packaging', 'carton', 240, 0.9, 'dry', 'fast'],
  ['TPE-48', 'Packing Tape 48 mm', 'Packaging', 'carton', 720, 0.3, 'dry', 'medium'],
  ['PLC-BL', 'Plastic Crate Blue', 'Containers', 'blue', 60, 2.1, 'dry', 'medium'],
  ['HLM-YL', 'Safety Helmet Yellow', 'Protection', 'crate', 82, 0.68, 'dry', 'slow'],
  ['VST-HV', 'Hi-Vis Vest', 'Protection', 'carton', 300, 0.25, 'dry', 'medium'],
  ['GLV-NT', 'Nitrile Gloves', 'Medical', 'white', 600, 0.4, 'dry', 'fast'],
  ['LED-60', 'LED Panel 60×60', 'Lighting', 'white', 48, 3.2, 'dry', 'medium'],
  ['PMP-HX', 'Hydraulic Pump HX', 'Machinery', 'crate', 12, 38, 'dry', 'slow'],
  ['LUB-20', 'Machine Oil 20 L', 'Chemicals', 'drum', 24, 18.5, 'dry', 'slow'],
  ['WTR-24', 'Spring Water 24-pack', 'Beverages', 'blue', 45, 12.4, 'dry', 'fast'],
  ['SRV-M4', 'Servo Motor M4', 'Robotics', 'crate', 30, 9.6, 'dry', 'fast'],
  ['BAT-LI', 'Battery Module Li-48', 'Robotics', 'blue', 16, 27, 'dry', 'slow'],
  ['MLK-1L', 'Fresh Milk 1 L', 'Dairy', 'white', 480, 1.04, 'cooler', 'fast'],
  ['CHS-5K', 'Cheddar Block 5 kg', 'Dairy', 'carton', 80, 5.1, 'cooler', 'medium'],
  ['SLD-MX', 'Salad Mix Crate', 'Fresh food', 'crate', 120, 1.6, 'cooler', 'fast'],
  ['VAC-10', 'Vaccine Pack 10', 'Medical', 'blue', 200, 0.4, 'cooler', 'slow'],
  ['PEA-10', 'Frozen Peas 10 kg', 'Frozen food', 'white', 64, 10, 'frozen', 'fast'],
  ['BRD-SL', 'Par-baked Bread', 'Frozen food', 'carton', 96, 2.4, 'frozen', 'medium'],
  ['FSH-6K', 'Fish Fillets 6 kg', 'Frozen food', 'blue', 70, 6.2, 'frozen', 'medium'],
];
/** Share of each area's stock per product. */
const RANGE: Record<string, Record<string, number>> = {
  'WH-01': { 'CTN-A2': 5, 'TPE-48': 4, 'PLC-BL': 3, 'HLM-YL': 1, 'VST-HV': 3, 'MLK-1L': 3, 'CHS-5K': 2, 'BRD-SL': 1 },
  'WH-02': { 'CTN-A2': 5, 'GLV-NT': 4, 'LED-60': 3, 'LUB-20': 2, 'PLC-BL': 3, 'SLD-MX': 3, 'VAC-10': 2, 'PEA-10': 3, 'FSH-6K': 2 },
  'WH-03': { 'WTR-24': 3, 'GLV-NT': 2, 'MLK-1L': 3, 'CHS-5K': 2, 'PEA-10': 4, 'BRD-SL': 3, 'FSH-6K': 3 },
  'WH-04': { 'CTN-A2': 3, 'HLM-YL': 2, 'PMP-HX': 2, 'VST-HV': 3, 'LUB-20': 1, 'SLD-MX': 2, 'CHS-5K': 2, 'PEA-10': 1 },
  'WH-05': { 'SRV-M4': 5, 'BAT-LI': 3, 'LED-60': 4, 'PMP-HX': 2, 'PLC-BL': 3, 'VAC-10': 1, 'MLK-1L': 1, 'BRD-SL': 1 },
};
const STARTS_LOW = 'WH-01:HLM-YL';
const FILL = 0.77;

/** Fills the racks the way the putaway rules would, and returns what stands where. */
export async function seedInventory(tx: Tx, now: number, rand: () => number) {
  await tx.insert(skus).values(SKUS.map(([id, name, category, look, unitsPerPallet, unitKg, area, speed]) => ({ id, name, category, look, unitsPerPallet, unitKg, area, speed })));
  const rows: (typeof pallets.$inferInsert)[] = [], rules: (typeof stockRules.$inferInsert)[] = [], moves: (typeof ledger.$inferInsert)[] = [];
  const stock = new Map<string, { palletId: string; skuId: string; since: string }>();
  let n = 10000;
  for (const siteId of SITE_IDS) {
    const aisles = new Map(defaultAisles(siteId).map((a) => [a.letter, a])), racks = sitePlaces(siteId).flatMap((id) => { const p = parsePlace(id); return p.kind === 'rack' ? [{ id, ...p }] : []; });
    const count = new Map<string, number>();
    const add = (sku: (typeof SKUS)[number], placeId: string, slot: number | null) => {
      const [skuId, , , , units, kg] = sku, id = `PAL-${n++}`, age = rand() * 40 * 864e5, receivedAt = new Date(now - age).toISOString(), weightKg = Math.round(units * kg), lot = `L${2600 + Math.floor(rand() * 90)}-${100 + Math.floor(rand() * 900)}`;
      rows.push({ id, siteId, skuId, units, weightKg, lot, receivedAt, status: slot === null ? 'stored' : 'staged', slot, placeId, location: placeName(placeId) });
      stock.set(placeId, { palletId: id, skuId, since: receivedAt });
      count.set(skuId, (count.get(skuId) ?? 0) + 1);
      if (age < 864e5) moves.push({ at: receivedAt, siteId, palletId: id, skuId, lot, kind: 'receive', from: 'Supplier', to: placeId, units, palletDelta: 1, unitDelta: units, reason: 'Unloaded', actor: 'History' });
    };
    for (const area of AREAS) {
      const free = racks.filter((r) => aisles.get(r.aisle)!.area === area), range = SKUS.filter((s) => s[6] === area && RANGE[siteId]![s[0]]);
      const share = range.reduce((t, s) => t + RANGE[siteId]![s[0]]!, 0), size = free.length;
      range.sort((a, b) => SPEEDS.indexOf(a[7]) - SPEEDS.indexOf(b[7]));
      // Leave gaps throughout instead of one empty corner.
      const open = free.filter(() => rand() < FILL + 0.06);
      for (const sku of range) {
        const kg = sku[4] * sku[5];
        for (let i = Math.floor((size * FILL * RANGE[siteId]![sku[0]]!) / share); i > 0; i--) {
          const at = open.findIndex((r) => RACK.maxKg[r.level - 1]! >= kg);
          if (at < 0) break;
          add(sku, open.splice(at, 1)[0]!.id, null);
        }
      }
    }
    // A few dry pallets stand in the yard.
    SKUS.filter((s) => s[6] === 'dry' && RANGE[siteId]![s[0]]).slice(0, 5).forEach((sku, i) => add(sku, yardId(siteId, i * 2), i * 2));
    for (const [skuId, have] of count) rules.push({ siteId, skuId, minPallets: Math.max(2, Math.round(have * (`${siteId}:${skuId}` === STARTS_LOW ? 1.08 : 0.48))) });
  }
  await tx.insert(stockRules).values(rules);
  for (let i = 0; i < rows.length; i += 400) await tx.insert(pallets).values(rows.slice(i, i + 400));
  if (moves.length) await tx.insert(ledger).values(moves.sort((a, b) => a.at.localeCompare(b.at)));
  return stock;
}
