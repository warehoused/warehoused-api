import { bigserial, boolean, customType, index, integer, jsonb, pgSchema, primaryKey, text } from 'drizzle-orm/pg-core';

/** timestamptz exposed as an ISO string, which is what every contract uses. */
export const isoTime = customType<{ data: string; driverData: string | Date }>({
  dataType: () => 'timestamptz',
  fromDriver: (v) => new Date(v).toISOString(),
});

export const platform = pgSchema('platform');

export const outbox = platform.table('outbox', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  type: text('type').notNull(),
  payload: jsonb('payload').notNull(),
  correlationId: text('correlation_id'),
  done: boolean('done').notNull().default(false),
  /** Set when a handler kept failing. The event is kept for inspection. */
  error: text('error'),
}, (t) => [index('outbox_pending').on(t.done, t.id)]);

export const processed = platform.table('processed_events', {
  handler: text('handler').notNull(),
  eventId: integer('event_id').notNull(),
}, (t) => [primaryKey({ columns: [t.handler, t.eventId] })]);

export const audit = platform.table('audit_log', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  at: isoTime('at').notNull(),
  actor: text('actor').notNull(),
  role: text('role').notNull(),
  action: text('action').notNull(),
  target: text('target').notNull(),
  siteId: text('site_id'),
  detail: jsonb('detail').$type<Record<string, unknown>>().notNull(),
});

export const idempotency = platform.table('idempotency', {
  key: text('key').notNull(),
  userId: text('user_id').notNull(),
  request: text('request').notNull(),
  response: jsonb('response'),
  at: isoTime('at').notNull(),
}, (t) => [primaryKey({ columns: [t.userId, t.key] })]);
