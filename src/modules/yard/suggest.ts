import { dockX, siteLayout, YARD, type DockDto, type Suggestion } from '@warehoused/contracts';

/** Ranks the docks a truck could use and says why. */
export function suggestDocks(docks: DockDto[], idleForklifts: number, stageSlot: number | null, goodsAt: number | null = null): Suggestion[] {
  const scored = docks.filter((d) => d.status === 'available').map((dock) => {
    const site = siteLayout(dock.siteId);
    const reasons: string[] = [];
    let score = 50;
    const parking = Math.abs(dockX(site, dock.index) + site.building.width / 2);
    const near = 1 - parking / site.building.width;
    score += near * 25;
    if (near > 0.6) reasons.push('Closest to the forklift park');
    const neighboursBusy = docks.filter((d) => Math.abs(d.index - dock.index) === 1 && d.status !== 'available').length;
    score -= neighboursBusy * 8;
    if (!neighboursBusy) reasons.push('Clear bays on both sides');
    if (goodsAt !== null) {
      const away = Math.abs(dock.index - goodsAt);
      score += Math.max(0, 40 - away * 20);
      if (!away) reasons.unshift('Its goods are staged here');
    }
    const from = stageSlot === null ? YARD.gateIn.x : YARD.stageX[stageSlot] ?? YARD.gateIn.x;
    const ahead = dockX(site, dock.index) + 9 >= from + 14;
    if (ahead) { score += 10; reasons.push('Straight run without turning back'); }
    if (idleForklifts) { score += 5; reasons.push(`${idleForklifts} forklift${idleForklifts > 1 ? 's' : ''} free now`); }
    return { id: dock.id, score: Math.round(score), reasons, recommended: false };
  }).sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  if (scored[0]) scored[0].recommended = true;
  return scored;
}
