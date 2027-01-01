import { Logger } from '@nestjs/common';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres';
import { migrate as migratePg } from 'drizzle-orm/node-postgres/migrator';
import { drizzle as drizzleLite } from 'drizzle-orm/pglite';
import { migrate as migrateLite } from 'drizzle-orm/pglite/migrator';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import type { Config } from '../config.js';

/** Both drivers, and transactions on them, share this type. */
export type Tx = PgDatabase<PgQueryResultHKT, Record<string, never>>;
export const DB = Symbol('DB');

export class Database {
  private constructor(readonly db: Tx, readonly close: () => Promise<void>) {}

  static async open(config: Config): Promise<Database> {
    const migrationsFolder = fileURLToPath(new URL('../../drizzle', import.meta.url));
    let database: Database;
    if (config.databaseUrl) {
      const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });
      // A database restart cuts idle connections. The pool opens new ones, so that must not stop the API.
      pool.on('error', (err) => new Logger('Database').warn(`Lost an idle connection: ${err.message}`));
      const db = drizzlePg(pool);
      await migratePg(db, { migrationsFolder });
      database = new Database(db as unknown as Tx, () => pool.end());
    } else {
      const client = await PGlite.create(config.dataDir ? join(config.dataDir, 'pg') : undefined);
      const db = drizzleLite(client);
      await migrateLite(db, { migrationsFolder });
      database = new Database(db as unknown as Tx, () => client.close());
    }
    // The audit log can only grow. Enforced by the database, not by convention.
    await database.db.execute(sql`create or replace function platform.audit_is_append_only() returns trigger language plpgsql as $$ begin raise exception 'audit_log is append-only'; end $$`);
    await database.db.execute(sql`create or replace trigger audit_append_only before update or delete or truncate on platform.audit_log for each statement execute function platform.audit_is_append_only()`);
    return database;
  }
}
