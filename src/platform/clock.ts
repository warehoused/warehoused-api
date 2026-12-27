import { Injectable } from '@nestjs/common';

/** Yard time. Demo mode runs it faster than the wall clock, so business rules use this one. */
@Injectable()
export class Clock {
  private at = Date.now();
  now() { return new Date(this.at).toISOString(); }
  ms() { return this.at; }
  /** Never moves backwards. */
  advance(iso: string) { this.at = Math.max(this.at, Date.parse(iso)); }
  set(iso: string) { this.at = Date.parse(iso); }
}
