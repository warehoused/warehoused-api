import { Controller, Get, Inject, Injectable, Module } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { defaultAisles, DEFAULT_LAYOUTS, rackCapacity, setLayouts, SiteDto, type SiteLayout, type UserDto } from '@warehoused/contracts';
import { DB, type Database, type Tx } from '../../platform/db.js';
import { EventBus } from '../../platform/events.js';
import { canSee, CurrentUser, Route } from '../../platform/http.js';
import { sites } from './schema.js';

@Injectable()
export class SitesService {
  constructor(@Inject(DB) private readonly database: Database, @Inject(EventBus) bus: EventBus) {
    bus.on('storage.capacity.v1', 'sites.capacity', async ({ siteId, capacity }, tx) => { await tx.update(sites).set({ capacity }).where(eq(sites.id, siteId)); });
  }
  /** Reads the stored buildings. False when there are none this version can use. */
  async load() {
    const rows = await this.database.db.select().from(sites).orderBy(asc(sites.id));
    if (!rows.length || rows.some((r) => !r.layout)) return false;
    setLayouts(rows.map((r) => r.layout!));
    return true;
  }
  async list(): Promise<SiteDto[]> {
    return (await this.database.db.select().from(sites).orderBy(asc(sites.id))).map((s) => SiteDto.parse(s));
  }
}

@ApiTags('sites')
@Controller('api/v1/sites')
class SitesController {
  constructor(@Inject(SitesService) private readonly service: SitesService) {}
  @Get() @Route('Sites you can access', 'viewer', { returns: z.array(SiteDto) })
  async list(@CurrentUser() user: UserDto) { return (await this.service.list()).filter((s) => canSee(user, s.id)); }
}

@Module({ controllers: [SitesController], providers: [SitesService], exports: [SitesService] })
export class SitesModule {}

/** Starts with the given buildings, and makes them the ones everything else works with. */
export async function seedSites(tx: Tx, layouts: readonly SiteLayout[] = DEFAULT_LAYOUTS) {
  setLayouts(layouts);
  await tx.insert(sites).values(layouts.map((layout, i) => ({ id: layout.id, name: layout.name, kind: 'distribution' as const, address: `${240 + i * 12} Mill Road`, capacity: rackCapacity(defaultAisles(layout.id)), layout })));
}
