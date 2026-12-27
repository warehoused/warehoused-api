import { Injectable } from '@nestjs/common';
import type { Position, Route } from '@warehoused/contracts';

/** Latest known position and route of every vehicle. History is deliberately not kept. */
@Injectable()
export class Positions {
  private readonly latest = new Map<string, Position>();
  private readonly routes = new Map<string, Route>();
  get(id: string) { return this.latest.get(id); }
  set(p: Position) { this.latest.set(p.id, p); }
  setRoute(r: Route) { if (r.points.length) this.routes.set(r.id, r); else this.routes.delete(r.id); }
  all() { return [...this.latest.values()]; }
  allRoutes() { return [...this.routes.values()]; }
  clear() { this.latest.clear(); this.routes.clear(); }
}
