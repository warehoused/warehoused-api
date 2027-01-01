import { dockHall, dockX, homePose, parseDockId, siteLayout, YARD, type ForkliftDto, type Suggestion } from '@warehoused/contracts';

export interface Whereabouts { x: number; z: number; battery: number }

/** Ranks the dock workers of a hall for work at a dock and says why. */
export function suggestForklifts(forklifts: ForkliftDto[], dockId: string, where: (id: string) => Whereabouts | undefined): Suggestion[] {
  const { siteId, index } = parseDockId(dockId);
  const site = siteLayout(siteId), { hall } = dockHall(site, index);
  const flip = site.flipped ? -1 : 1;
  const scored = forklifts.filter((f) => f.siteId === siteId && f.hall === hall.code && f.kind === 'dock' && f.status !== 'fault').map((f) => {
    const seen = where(f.id);
    const local = seen ? { x: (seen.x - site.center.x) * flip, z: (seen.z - site.center.z) * flip } : homePose(hall, f.kind, f.slot);
    const distance = Math.hypot(local.x - dockX(site, index), local.z - YARD.dockWallZ);
    const battery = seen?.battery ?? 100;
    const reasons = [`${Math.round(distance)} m away`, `${Math.round(battery)}% battery`];
    let score = 60 - distance * 0.6 + battery * 0.3;
    if (f.status === 'idle') { score += 20; reasons.push('Free now'); }
    if (f.status === 'working') { score -= 15; reasons.push('Finishing another pallet first'); }
    if (f.status === 'charging') { score -= 25; reasons.push('Would stop charging'); }
    if (f.status === 'recalled') { score -= 5; reasons.push('Was recalled'); }
    if (battery < 25) { score -= 40; reasons.push('Battery too low for a full truck'); }
    return { id: f.id, score: Math.round(score), reasons, recommended: false };
  }).sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  if (scored[0]) scored[0].recommended = true;
  return scored;
}
