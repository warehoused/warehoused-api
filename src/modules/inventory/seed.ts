import type { PalletLook } from '@warehoused/contracts';
import type { Tx } from '../../platform/db.js';
import { rackFor } from './index.js';
import { movements, pallets, skus, stockRules } from './schema.js';

const SKUS: [string, string, string, PalletLook, number, number][] = [
  ['CTN-A2', 'Carton Box A2', 'Packaging', 'carton', 240, 0.9],
  ['TPE-48', 'Packing Tape 48 mm', 'Packaging', 'carton', 720, 0.3],
  ['PLC-BL', 'Plastic Crate Blue', 'Containers', 'blue', 60, 2.1],
  ['HLM-YL', 'Safety Helmet Yellow', 'Protection', 'crate', 82, 0.68],
  ['VST-HV', 'Hi-Vis Vest', 'Protection', 'carton', 300, 0.25],
  ['GLV-NT', 'Nitrile Gloves', 'Medical', 'white', 600, 0.4],
  ['LED-60', 'LED Panel 60×60', 'Lighting', 'white', 48, 3.2],
  ['PMP-HX', 'Hydraulic Pump HX', 'Machinery', 'crate', 12, 38],
  ['LUB-20', 'Machine Oil 20 L', 'Chemicals', 'drum', 24, 18.5],
  ['PEA-10', 'Frozen Peas 10 kg', 'Frozen', 'white', 64, 10],
  ['WTR-24', 'Spring Water 24-pack', 'Beverages', 'blue', 45, 12.4],
  ['BRD-SL', 'Par-baked Bread', 'Frozen', 'white', 96, 2.4],
  ['SRV-M4', 'Servo Motor M4', 'Robotics', 'crate', 30, 9.6],
  ['BAT-LI', 'Battery Module Li-48', 'Robotics', 'blue', 16, 27],
];
const STOCK: Record<string, [string, number, number][]> = {
  'WH-01': [['CTN-A2', 372, 180], ['TPE-48', 294, 140], ['PLC-BL', 211, 120], ['HLM-YL', 58, 64], ['VST-HV', 237, 90]],
  'WH-02': [['CTN-A2', 412, 200], ['GLV-NT', 366, 160], ['LED-60', 251, 120], ['LUB-20', 188, 90], ['PLC-BL', 305, 140], ['TPE-48', 190, 100]],
  'WH-03': [['PEA-10', 334, 160], ['BRD-SL', 286, 140], ['WTR-24', 263, 110], ['GLV-NT', 96, 50]],
  'WH-04': [['CTN-A2', 164, 80], ['HLM-YL', 121, 60], ['PMP-HX', 97, 50], ['VST-HV', 138, 60], ['LUB-20', 72, 40]],
  'WH-05': [['SRV-M4', 438, 200], ['BAT-LI', 341, 160], ['LED-60', 394, 180], ['PMP-HX', 226, 110], ['PLC-BL', 329, 150]],
};

export async function seedInventory(tx: Tx, now: number, rand: () => number) {
  await tx.insert(skus).values(SKUS.map(([id, name, category, look, unitsPerPallet, unitKg]) => ({ id, name, category, look, unitsPerPallet, unitKg })));
  await tx.insert(stockRules).values(Object.entries(STOCK).flatMap(([siteId, lines]) => lines.map(([skuId, , minPallets]) => ({ siteId, skuId, minPallets }))));
  const rows: (typeof pallets.$inferInsert)[] = [];
  const moves: (typeof movements.$inferInsert)[] = [];
  let n = 10000;
  for (const [siteId, lines] of Object.entries(STOCK)) {
    let staged = 0;
    for (const [skuId, count] of lines) {
      const [, , , , units, kg] = SKUS.find((s) => s[0] === skuId)!;
      for (let i = 0; i < count; i++, n++) {
        const age = rand() * 40 * 864e5;
        const slot = i === 0 && staged < 5 ? staged++ * 2 % 9 : null;
        const receivedAt = new Date(now - age).toISOString();
        rows.push({
          id: `PAL-${n}`, siteId, skuId, units, weightKg: Math.round(units * kg), lot: `L${2600 + Math.floor(rand() * 90)}-${100 + Math.floor(rand() * 900)}`,
          receivedAt, status: slot === null ? 'stored' : 'staged', slot, location: slot === null ? rackFor(n) : `Yard slot S${slot + 1}`,
        });
        if (age < 864e5) moves.push({ palletId: `PAL-${n}`, siteId, delta: 1, at: receivedAt, source: { from: { type: 'dock', dockId: `${siteId}-D1` }, to: { type: 'door', dockId: `${siteId}-D1` } } });
      }
    }
  }
  for (let i = 0; i < rows.length; i += 400) await tx.insert(pallets).values(rows.slice(i, i + 400));
  if (moves.length) await tx.insert(movements).values(moves);
}
