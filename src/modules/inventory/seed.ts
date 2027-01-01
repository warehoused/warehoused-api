import { aislesOf, clash, defaultAisles, MIXED, minDaysLeft, parsePlace, PICK_FACES, placeName, RACK, siteIds, siteLayout, sitePlaces, SPEEDS, yardId, type Area, type Speed, type Traits } from '@warehoused/contracts';
import type { Tx } from '../../platform/db.js';
import { slotFaces } from '../storage/index.js';
import { PRODUCTS, type Product } from './products.js';
import { ledger, pallets, skus, stockRules } from './schema.js';

const COUNT_DAYS: Record<Speed, number> = { fast: 5, medium: 10, slow: 20 };
/** Share of an area's stock, relative to other products. */
const SHARE: Record<Speed, number> = { fast: 5, medium: 2.5, slow: 1.5 };
const STARTS_LOW = 'WH-01:PNB-34';
/** Part of the racks that starts out full. */
const FILL = 0.7;

/** Fills the racks the way the putaway rules would, and returns what stands where. */
export async function seedInventory(tx: Tx, now: number, rand: () => number) {
  await tx.insert(skus).values(PRODUCTS.map((p) => ({ id: p.id, name: p.name, category: p.category, look: p.look, unitsPerPallet: p.cases, unitsPerCase: p.perCase, unitKg: p.kg, area: p.area, speed: p.speed, shelfDays: p.shelfDays, minDays: minDaysLeft(p.shelfDays), allergens: p.allergens, odour: p.odour })));
  await tx.insert(skus).values({ id: MIXED, name: 'Mixed pallet', category: 'Orders', look: 'carton', unitsPerPallet: 1, unitKg: 1, area: 'dry', speed: 'fast' });
  const rows: (typeof pallets.$inferInsert)[] = [], rules: (typeof stockRules.$inferInsert)[] = [], moves: (typeof ledger.$inferInsert)[] = [];
  const stock = new Map<string, { palletId: string; skuId: string; since: string; expiresAt: string | null; countedAt: string | null }>(), faceOf = new Map<string, string>();
  let n = 10000;
  for (const siteId of siteIds()) {
    const site = siteLayout(siteId), setup = defaultAisles(siteId), racks = sitePlaces(siteId).flatMap((id) => { const p = parsePlace(id); return p.kind === 'rack' ? [{ id, ...p }] : []; });
    const count = new Map<string, number>(), batches = new Map<string, { lot: string; age: number; left: number }>();
    const near = new Map<string, (Traits & { bay: number; level: number })[]>(), beside = (r: { aisle: string; bay: number }) => { const k = `${r.aisle}${r.bay % 2}`; if (!near.has(k)) near.set(k, []); return near.get(k)!; };
    const add = (p: Product, placeId: string, slot: number | null, open = 1, status?: 'picking') => {
      const id = `PAL-${n++}`;
      // One to four pallets of a delivery share a batch. Nothing starts out close to its date.
      let batch = batches.get(p.id);
      if (!batch?.left) batches.set(p.id, batch = { lot: `L${2600 + Math.floor(rand() * 90)}-${100 + Math.floor(rand() * 900)}`, age: rand() * Math.min(40, p.shelfDays * 0.6) * 864e5, left: 1 + Math.floor(rand() * 4) });
      batch.left--;
      const { lot, age } = batch, units = Math.max(1, Math.round(p.cases * open)), receivedAt = new Date(now - age).toISOString();
      const expiresAt = new Date(now - age + p.shelfDays * 864e5).toISOString(), countedAt = age > 5 * 864e5 ? new Date(now - rand() * Math.min(age, COUNT_DAYS[p.speed] * 1.02 * 864e5)).toISOString() : null;
      rows.push({ id, siteId, skuId: p.id, units, weightKg: Math.round(units * p.kg), lot, receivedAt, expiresAt, countedAt, status: status ?? (slot === null ? 'stored' : 'staged'), slot, placeId, location: placeName(placeId) });
      stock.set(placeId, { palletId: id, skuId: p.id, since: receivedAt, expiresAt, countedAt });
      count.set(p.id, (count.get(p.id) ?? 0) + 1);
      if (age < 864e5) moves.push({ at: receivedAt, siteId, palletId: id, skuId: p.id, lot, kind: 'receive', from: 'Supplier', to: placeId, units, palletDelta: 1, unitDelta: units, reason: 'Unloaded', actor: 'History' });
    };
    const ranges = new Map<Area, Product[]>();
    for (const hall of site.halls) {
      const names = aislesOf(hall), free = racks.filter((r) => names.includes(r.aisle)), ground = free.filter((r) => r.level === 1);
      // A small hall sells fewer products, so that half of the floor stays free for reserve pallets.
      const range: Product[] = [];
      let wanted = 0;
      for (const p of PRODUCTS.filter((x) => x.area === hall.area).sort((a, b) => SPEEDS.indexOf(a.speed) - SPEEDS.indexOf(b.speed))) if (wanted + PICK_FACES[p.speed] <= ground.length / 2) { range.push(p); wanted += PICK_FACES[p.speed]; }
      ranges.set(hall.area, range);
      // Of the pick positions of a product one is open, one waits for a refill, and the rest are full.
      for (const [skuId, ids] of slotFaces(ground.map((r) => r.id), names, range.map((p) => ({ ...p, skuId: p.id, kg: p.cases * p.kg })))) {
        const p = range.find((x) => x.id === skuId)!;
        ids.forEach((id, i) => {
          const at = parsePlace(id) as { aisle: string; bay: number };
          faceOf.set(id, skuId);
          beside(at).push({ ...p, bay: at.bay, level: 1 });
          if (i < ids.length - 1) add(p, id, null, i ? 1 : 0.35 + rand() * 0.6, 'picking');
        });
      }
      const open = free.filter((r) => !faceOf.has(r.id) && r.level <= setup.find((a) => a.letter === r.aisle)!.levels).map((r) => ({ r, k: rand() })).sort((a, b) => a.k - b.k).map((x) => x.r);
      const share = range.reduce((t, p) => t + SHARE[p.speed], 0), size = free.length * FILL - wanted;
      // Heavy goods have the least choice, so they go first.
      for (const p of [...range].sort((a, b) => b.cases * b.kg - a.cases * a.kg)) {
        for (let i = Math.floor((size * SHARE[p.speed]) / share); i > 0; i--) {
          const at = open.findIndex((r) => RACK.maxKg[r.level - 1]! >= p.cases * p.kg && !clash(p, r.bay, r.level, beside(r)));
          if (at < 0) break;
          const [r] = open.splice(at, 1);
          beside(r!).push({ ...p, bay: r!.bay, level: r!.level });
          add(p, r!.id, null);
        }
      }
    }
    // A few drinks stand outside.
    (ranges.get('dry') ?? []).slice(0, 2).forEach((p, i) => add(p, yardId(siteId, i * 2), i * 2));
    for (const [skuId, have] of count) rules.push({ siteId, skuId, minPallets: Math.max(2, Math.round(have * (`${siteId}:${skuId}` === STARTS_LOW ? 1.08 : 0.48))) });
  }
  await tx.insert(stockRules).values(rules);
  for (let i = 0; i < rows.length; i += 400) await tx.insert(pallets).values(rows.slice(i, i + 400));
  for (let i = 0; i < moves.length; i += 400) await tx.insert(ledger).values(moves.sort((a, b) => a.at.localeCompare(b.at)).slice(i, i + 400));
  return { stock, faces: faceOf };
}
