import { AsyncLocalStorage } from 'node:async_hooks';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, asc, eq, inArray, isNull, lte, sql } from 'drizzle-orm';
import { entitySchemas, type DeviceCommandBody, type EntityMap, type EntityType, type ShipmentDto, type StockLineDto, type TaskDto, type VisitDto } from '@warehoused/contracts';
import { DB, type Database, type Tx } from './db.js';
import { outbox, processed } from './schema.js';

/**
 * Everything modules tell each other. Names carry a version: a breaking change
 * is a new name published next to the old one.
 */
export interface DomainEvents {
  'entity.changed.v1': { [K in EntityType]: { entity: K; data: EntityMap[K] } }[EntityType];
  'device.command.v1': DeviceCommandBody;
  'shipment.created.v1': { shipment: ShipmentDto };
  'shipment.allocated.v1': { shipmentId: string; truckId: string; pallets: number; weightKg: number };
  'shipment.confirmed.v1': { shipment: ShipmentDto };
  'shipment.hold_changed.v1': { shipmentId: string; held: boolean };
  'shipment.delivered.v1': { shipmentId: string; truckId: string };
  'visit.changed.v1': { visit: VisitDto; nextSiteId: string | null };
  'visit.docked.v1': { visit: VisitDto };
  /** Every pallet of an outbound shipment waits in a lane. */
  'shipment.staged.v1': { shipmentId: string };
  'task.requested.v1': { task: Pick<TaskDto, 'siteId' | 'kind' | 'palletId' | 'from' | 'to' | 'look' | 'units'> & { shipmentId?: string; priority?: number };
    /** More tasks follow that may go on the same trip. Nobody is sent until `work.ready`. */ more?: true };
  /** Something that held work up has changed, such as a refilled pick face. */
  'work.ready.v1': { siteId: string };
  /** `actor` is the equipment that did the work. */
  'task.completed.v1': { task: TaskDto; actor: string; check?: { units: number; damaged: boolean }; count?: number; missing?: true };
  'receipt.issues.v1': { siteId: string; receiptId: string; open: number; detail: string };
  /** Pick faces were added or removed. */
  'storage.faces.v1': { siteId: string };
  /** Cases left or reached the pick faces of a product. `urgent`: an order is waiting for them. */
  'face.changed.v1': { siteId: string; skuId: string; urgent: boolean };
  /** A pick face is nearly empty and there is nothing to refill it with. */
  'face.low.v1': { siteId: string; skuId: string; sku: string; low: boolean };
  'hold.resolved.v1': { palletId: string; siteId: string; action: 'released' | 'returned' | 'written_off' };
  'holds.changed.v1': { siteId: string; expired: number };
  'count.review.v1': { siteId: string; countId: string; open: boolean; detail: string };
  'storage.capacity.v1': { siteId: string; capacity: number };
  'stock.level.v1': { line: StockLineDto };
  'dock.blocked.v1': { siteId: string; dockId: string; name: string; blocked: boolean };
  'forklift.fault.v1': { siteId: string; forkliftId: string; fault: boolean };
  'forklift.battery.v1': { siteId: string; forkliftId: string; battery: number; low: boolean };
}
export type EventName = keyof DomainEvents;
type Handler<K extends EventName> = (payload: DomainEvents[K], tx: Tx) => Promise<void>;

/** Swap this for a NATS or Kafka publisher when a module leaves the process. */
export abstract class EventBus {
  /** `memory` handlers only touch this process. They run once, outside any transaction, and must not use the database. */
  abstract on<K extends EventName>(type: K, handler: string, fn: Handler<K>, options?: { memory: true }): void;
  abstract drain(): Promise<void>;
}

export const correlation = new AsyncLocalStorage<string>();

/** Records an event in the caller's transaction, so it exists only if the change does. */
export async function emit<K extends EventName>(tx: Tx, type: K, payload: DomainEvents[K]) {
  await tx.insert(outbox).values({ type, payload, correlationId: correlation.getStore() ?? null });
}
export async function changed<K extends EntityType>(tx: Tx, entity: K, row: unknown) {
  const data = entitySchemas[entity].parse(row) as EntityMap[K];
  await emit(tx, 'entity.changed.v1', { entity, data } as DomainEvents['entity.changed.v1']);
  return data;
}
export const command = (tx: Tx, body: DeviceCommandBody) => emit(tx, 'device.command.v1', body);

/** Deletes delivered events except the newest ones. Waiting and failed events always stay. */
export async function pruneEvents(tx: Tx, keep = 20_000) {
  const [row] = await tx.select({ last: sql<number>`least(max(${outbox.id}) - ${keep}, min(${outbox.id}) filter (where not ${outbox.done}) - 1)::int` }).from(outbox);
  if (!row?.last || row.last < 1) return;
  await tx.delete(processed).where(lte(processed.eventId, row.last));
  await tx.delete(outbox).where(and(lte(outbox.id, row.last), eq(outbox.done, true), isNull(outbox.error)));
}

@Injectable()
export class InProcessBus extends EventBus {
  private readonly log = new Logger('EventBus');
  private readonly handlers = new Map<string, { name: string; fn: Handler<never>; memory: boolean }[]>();

  constructor(@Inject(DB) private readonly database: Database) { super(); }

  on<K extends EventName>(type: K, name: string, fn: Handler<K>, options?: { memory: true }) {
    const list = this.handlers.get(type) ?? [];
    if (list.some((h) => h.name === name)) throw new Error(`Handler ${name} is already registered for ${type}`);
    this.handlers.set(type, [...list, { name, fn: fn as Handler<never>, memory: !!options?.memory }]);
  }

  /** Delivers pending events in order, including the ones their handlers add. */
  async drain() {
    for (;;) {
      const batch = await this.database.db.select().from(outbox).where(eq(outbox.done, false)).orderBy(asc(outbox.id)).limit(100);
      if (!batch.length) return;
      const light: number[] = [];
      for (const event of batch) {
        const errors: string[] = [];
        for (const handler of this.handlers.get(event.type) ?? []) {
          const error = await this.deliver(event.id, handler, event.payload);
          if (error) errors.push(`${handler.name}: ${error}`);
        }
        // Events that only memory handlers saw are marked together below.
        if (errors.length || (this.handlers.get(event.type) ?? []).some((h) => !h.memory)) {
          await this.database.db.update(outbox).set({ done: true, error: errors.join('; ') || null }).where(eq(outbox.id, event.id));
        } else light.push(event.id);
      }
      if (light.length) await this.database.db.update(outbox).set({ done: true }).where(inArray(outbox.id, light));
    }
  }

  private async deliver(eventId: number, handler: { name: string; fn: Handler<never>; memory: boolean }, payload: unknown) {
    if (handler.memory) {
      try { await handler.fn(payload as never, this.database.db); return null; } catch (err) { this.log.error(`${handler.name} failed on event ${eventId}: ${err instanceof Error ? err.stack : err}`); return String(err); }
    }
    for (let attempt = 1; ; attempt++) {
      try {
        await this.database.db.transaction(async (tx) => {
          // One row per handler and event makes redelivery harmless.
          const first = await tx.insert(processed).values({ handler: handler.name, eventId }).onConflictDoNothing().returning();
          if (first.length) await handler.fn(payload as never, tx);
        });
        return null;
      } catch (err) {
        if (attempt < 3) continue;
        this.log.error(`${handler.name} failed on event ${eventId}: ${err instanceof Error ? err.stack : err}`);
        return err instanceof Error ? err.message : String(err);
      }
    }
  }
}

/**
 * Runs one change at a time: transaction first, then the events it caused.
 * Yard decisions such as "which dock is free" depend on that order.
 */
@Injectable()
export class UnitOfWork {
  private tail: Promise<unknown> = Promise.resolve();
  constructor(@Inject(DB) private readonly database: Database, @Inject(EventBus) private readonly bus: EventBus) {}

  run<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.exclusive(async () => {
      const result = await this.database.db.transaction(fn);
      await this.bus.drain();
      return result;
    });
  }
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn);
    this.tail = next.catch(() => undefined);
    return next;
  }
}
