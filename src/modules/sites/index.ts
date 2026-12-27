import { Controller, Get, Inject, Injectable, Module } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { defaultAisles, rackCapacity, SITE_LAYOUTS, SiteDto, type UserDto } from '@warehoused/contracts';
import { DB, type Database, type Tx } from '../../platform/db.js';
import { EventBus } from '../../platform/events.js';
import { canSee, CurrentUser, Route } from '../../platform/http.js';
import { sites } from './schema.js';

@Injectable()
export class SitesService {
  constructor(@Inject(DB) private readonly database: Database, @Inject(EventBus) bus: EventBus) {
    bus.on('storage.capacity.v1', 'sites.capacity', async ({ siteId, capacity }, tx) => { await tx.update(sites).set({ capacity }).where(eq(sites.id, siteId)); });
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

const DETAILS: Record<string, Pick<SiteDto, 'name' | 'address'>> = {
  'WH-01': { name: 'Harbour Point Hub', address: '18 Pilot Lane' },
  'WH-02': { name: 'Millbrook DC', address: '240 Mill Road' },
  'WH-03': { name: 'Frostvale Cold Store', address: '7 Glacier Way' },
  'WH-04': { name: 'Quayside Crossdock', address: '55 Quay Street' },
  'WH-05': { name: 'Summit Robotics Hub', address: '310 Summit Avenue' },
};
export async function seedSites(tx: Tx) {
  await tx.insert(sites).values(SITE_LAYOUTS.map((s) => ({ id: s.id, kind: s.kind, ...DETAILS[s.id]!, capacity: rackCapacity(defaultAisles(s.id)) })));
}
