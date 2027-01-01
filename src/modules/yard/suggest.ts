import { dockHall, dockX, gateIn, siteLayout, YARD, type DockDto, type Suggestion } from '@warehoused/contracts';

/** Ranks the docks a truck could use and says why. Goods only come and go through the hall that stores them. */
export function suggestDocks(docks: DockDto[], hall: string, stageSlot: number | null, goodsAt: number | null = null): Suggestion[] {
  const scored = docks.filter((d) => d.status === 'available' && dockHall(siteLayout(d.siteId), d.index).hall.code === hall).map((dock) => {
    const site = siteLayout(dock.siteId), x = dockX(site, dock.index), own = dockHall(site, dock.index);
    const reasons = [`In hall ${hall}`];
    let score = 60;
    // Close to the middle of the hall, every aisle is near.
    const off = Math.abs(own.at - (own.hall.docks - 1) / 2);
    score -= off * 4;
    if (off < 1) reasons.push('Middle of the hall, near every aisle');
    const neighboursBusy = docks.filter((d) => Math.abs(d.index - dock.index) === 1 && d.status !== 'available').length;
    score -= neighboursBusy * 8;
    if (!neighboursBusy) reasons.push('Free docks on both sides');
    if (goodsAt !== null) {
      const away = Math.abs(dock.index - goodsAt);
      score += Math.max(0, 40 - away * 20);
      if (!away) reasons.unshift('Its goods are staged here');
    }
    const from = stageSlot === null ? gateIn(site).x : YARD.stageX[stageSlot] ?? gateIn(site).x;
    if (x + 9 >= from + 14) { score += 10; reasons.push('Straight run without turning back'); }
    return { id: dock.id, score: Math.round(score), reasons, recommended: false };
  }).sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  if (scored[0]) scored[0].recommended = true;
  return scored;
}
