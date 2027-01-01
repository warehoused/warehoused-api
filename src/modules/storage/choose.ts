import { AREA_INFO, clash, parsePlace, PICK_FACES, placePoint, RACK, siteLayout, type AisleDto, type Area, type Speed, type Suggestion, type Traits } from '@warehoused/contracts';

export interface Goods extends Traits { skuId: string; area: Area; speed: Speed; weightKg: number }
export type Standing = Traits & { aisle: string; bay: number; level: number };

/** Ranks free rack positions for a pallet and says why. `from` is the local x of the pallet now, `standing` what is stored already. */
export function rankPlaces(free: string[], aisles: AisleDto[], goods: Goods, from: number, sameProduct: ReadonlyMap<string, number>, busy?: ReadonlyMap<string, number>, standing: Standing[] = []): Suggestion[] {
  const open = new Map(aisles.filter((a) => a.status === 'open' && a.area === goods.area).map((a) => [a.letter, a]));
  const near = new Map<string, Standing[]>(), side = (x: { aisle: string; bay: number }) => `${x.aisle}${x.bay % 2}`;
  for (const s of standing) { const list = near.get(side(s)); if (list) list.push(s); else near.set(side(s), [s]); }
  const out: Suggestion[] = [];
  for (const id of free) {
    const place = parsePlace(id);
    if (place.kind !== 'rack') continue;
    const aisle = open.get(place.aisle);
    if (!aisle || place.level > aisle.levels || goods.weightKg > RACK.maxKg[place.level - 1]! || clash(goods, place.bay, place.level, near.get(side(place)) ?? [])) continue;
    const p = placePoint(siteLayout(place.siteId), place), distance = Math.abs(p.x - from) + Math.abs(p.z - RACK.frontZ);
    const reasons = [`${AREA_INFO[goods.area].name} area`, `${Math.round(distance)} m away`];
    let score = 100 - distance * (goods.speed === 'fast' ? 1.4 : 0.7) - place.level * (goods.speed === 'fast' ? 4 : 1) - (busy?.get(place.aisle) ?? 0) * 30;
    if (aisle.speed === goods.speed) { score += 14; reasons.push(`${goods.speed[0]!.toUpperCase()}${goods.speed.slice(1)}-moving aisle`); }
    if (sameProduct.get(place.aisle)) { score += 10; reasons.push('Same product in this aisle'); }
    if (goods.weightKg > 800 && place.level <= 2) { score += 6; reasons.push('Low level for a heavy pallet'); }
    out.push({ id, score: Math.round(score * 10) / 10, reasons, recommended: false });
  }
  out.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  if (out[0]) out[0].recommended = true;
  return out;
}

/**
 * Gives products their pick positions. Heavy goods get the first aisles, because every
 * selector starts there and heavy cases belong at the bottom of a pallet.
 */
export function slotFaces(ground: string[], aisles: string[], goods: (Traits & { skuId: string; speed: Speed; kg: number })[], standing: Standing[] = []): Map<string, string[]> {
  const out = new Map<string, string[]>(), taken = [...standing];
  const free = ground.flatMap((id) => { const p = parsePlace(id); return p.kind === 'rack' ? [{ id, ...p }] : []; }).sort((a, b) => a.bay - b.bay || a.id.localeCompare(b.id));
  [...goods].sort((a, b) => b.kg - a.kg || a.skuId.localeCompare(b.skuId)).forEach((g, i) => {
    const target = Math.floor((i * aisles.length) / goods.length), ids: string[] = [];
    for (const aisle of [...aisles].sort((a, b) => Math.abs(aisles.indexOf(a) - target) - Math.abs(aisles.indexOf(b) - target))) for (const p of free.filter((x) => x.aisle === aisle)) {
      if (ids.length === PICK_FACES[g.speed]) break;
      if (clash(g, p.bay, p.level, taken.filter((t) => t.aisle === aisle && t.bay % 2 === p.bay % 2))) continue;
      free.splice(free.indexOf(p), 1);
      taken.push({ ...g, aisle, bay: p.bay, level: p.level });
      ids.push(p.id);
    }
    if (ids.length) out.set(g.skuId, ids);
  });
  return out;
}
