import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, lt } from 'drizzle-orm';
import type { UserDto } from '@warehoused/contracts';
import { Clock } from './clock.js';
import { DB, type Database, type Tx } from './db.js';
import { DomainError } from './errors.js';
import { UnitOfWork } from './events.js';
import { assertSite } from './http.js';
import { audit, idempotency } from './schema.js';

export interface CommandInfo {
  user: UserDto; key: string | null; action: string; target: string; siteId: string | null; detail?: Record<string, unknown>;
}

/** Every operator action goes through here: site access, idempotency and audit in one transaction. */
@Injectable()
export class Commands {
  constructor(@Inject(UnitOfWork) private readonly uow: UnitOfWork, @Inject(Clock) private readonly clock: Clock, @Inject(DB) private readonly database: Database) {}

  run<T>(info: CommandInfo, fn: (tx: Tx) => Promise<T>): Promise<T> {
    if (info.siteId) assertSite(info.user, info.siteId);
    const request = JSON.stringify([info.action, info.target, info.detail ?? {}]);
    return this.uow.run(async (tx) => {
      if (info.key) {
        const [seen] = await tx.select().from(idempotency).where(and(eq(idempotency.userId, info.user.id), eq(idempotency.key, info.key)));
        if (seen && seen.request !== request) throw new DomainError('conflict', 'This idempotency key was already used for a different request');
        if (seen) return seen.response as T;
      }
      const result = await fn(tx);
      await tx.insert(audit).values({
        at: this.clock.now(), actor: info.user.email, role: info.user.role, action: info.action, target: info.target, siteId: info.siteId, detail: info.detail ?? {},
      });
      if (info.key) await tx.insert(idempotency).values({ key: info.key, userId: info.user.id, request, response: result ?? null, at: new Date().toISOString() });
      return result;
    });
  }

  history(before: number | null, limit = 50) {
    return this.database.db.select().from(audit).where(before ? lt(audit.id, before) : undefined).orderBy(desc(audit.id)).limit(limit);
  }
}
