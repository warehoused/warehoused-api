import type { Area, Hall, SiteLayout } from '@warehoused/contracts';

export const DEFAULT_SITE = 'WH-02';
const hall = (code: string, area: Area, x: number, docks: number): Hall => ({ code, area, x, width: 62, docks, aisles: 4, baysPerSide: 6, levels: 4 });
/** Five small buildings, so that tests start fast and sites can be told apart. */
export const SMALL_SITES: SiteLayout[] = [1, 2, 3, 4, 5].map((n) => ({
  id: `WH-0${n}`, name: ['Harbour Point', 'Millbrook', 'Frostvale', 'Quayside', 'Summit'][n - 1]!, center: { x: -400 + n * 130, z: n % 2 ? -66 : 66 }, flipped: n % 2 === 0,
  building: { width: 188, depth: 42, height: 12 }, halls: [hall('D', 'dry', -62, 3), hall('C', 'cooler', 0, 1), hall('F', 'frozen', 62, 1)],
}));
