import type { Tx } from '../../platform/db.js';
import { shipments } from './schema.js';

/** 60 days of delivered shipments, so on-time figures have real rows behind them. */
export async function seedShipments(tx: Tx, now: number, siteIds: string[], rand: () => number) {
  const customers = ['Alder & Finch Grocers', 'Brightwell Foods', 'Corner Pantry', 'Dunmore Supermarkets', 'Elmgate Cafés', 'Fenwick Catering'];
  const cities = ['Bristol', 'Leeds', 'Norwich', 'Cardiff', 'Exeter', 'York'];
  const pick = <T>(a: T[]) => a[Math.floor(rand() * a.length)]!;
  const rows: (typeof shipments.$inferInsert)[] = [];
  let n = 70000;
  for (const siteId of siteIds) {
    for (let day = 1; day <= 60; day++) {
      for (let k = 0; k < 4; k++) {
        const delivered = now - day * 864e5 + rand() * 6 * 36e5;
        const late = rand() < (day > 30 ? 0.05 : 0.036);
        const due = delivered + (late ? -1 : 1) * (5 + rand() * 60) * 6e4;
        const outbound = rand() < 0.5;
        const t = (h: number) => new Date(delivered - h * 36e5).toISOString();
        const city = pick(cities);
        rows.push({
          id: `SHP-${n++}`, customer: pick(customers), carrier: 'Archive', truckId: 'TRK-ARCHIVE', status: 'delivered',
          originSiteId: outbound ? siteId : null, destSiteId: outbound ? null : siteId, origin: outbound ? siteId : city, destination: outbound ? city : siteId,
          pallets: 3 + Math.floor(rand() * 6), weightKg: 900 + Math.floor(rand() * 2400), dueAt: new Date(due).toISOString(),
          confirmedAt: t(9), pickedAt: t(6), loadedAt: t(4), departedAt: t(3.8), deliveredAt: t(0),
        });
      }
    }
  }
  for (let i = 0; i < rows.length; i += 200) await tx.insert(shipments).values(rows.slice(i, i + 200));
}
