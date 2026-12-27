import { AREA_INFO, parsePlace, placePoint, RACK, siteLayout, type AisleDto, type Area, type Speed, type Suggestion } from '@warehoused/contracts';

export interface Goods { skuId: string; area: Area; speed: Speed; weightKg: number }

/** Ranks free rack positions for a pallet and says why. `from` is the local x of the pallet now. */
export function rankPlaces(free: string[], aisles: AisleDto[], goods: Goods, from: number, sameProduct: ReadonlyMap<string, number>, busy?: ReadonlyMap<string, number>): Suggestion[] {
  const open = new Map(aisles.filter((a) => a.status === 'open' && a.area === goods.area).map((a) => [a.letter, a]));
  const out: Suggestion[] = [];
  for (const id of free) {
    const place = parsePlace(id);
    if (place.kind !== 'rack') continue;
    const aisle = open.get(place.aisle);
    if (!aisle || place.level > aisle.levels || goods.weightKg > RACK.maxKg[place.level - 1]!) continue;
    const p = placePoint(siteLayout(place.siteId), place), distance = Math.abs(p.x - from) + Math.abs(p.z - RACK.frontZ);
    const reasons = [`${AREA_INFO[goods.area].name} area`, `${Math.round(distance)} m away`];
    let score = 100 - distance * (goods.speed === 'fast' ? 1.4 : 0.7) - place.level * (goods.speed === 'fast' ? 4 : 1) - (busy?.get(place.aisle) ?? 0) * 30;
    if (aisle.speed === goods.speed) { score += 14; reasons.push(`${goods.speed[0]!.toUpperCase()}${goods.speed.slice(1)}-moving aisle`); }
    if (sameProduct.get(place.aisle)) { score += 10; reasons.push('Same product in this aisle'); }
    if (goods.weightKg > 450 && place.level <= 2) { score += 6; reasons.push('Low level for a heavy pallet'); }
    out.push({ id, score: Math.round(score * 10) / 10, reasons, recommended: false });
  }
  out.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  if (out[0]) out[0].recommended = true;
  return out;
}
