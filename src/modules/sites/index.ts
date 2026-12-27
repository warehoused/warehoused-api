import { Controller, Get, Inject, Injectable, Module } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { asc } from 'drizzle-orm';
import { z } from 'zod';
import { SITE_LAYOUTS, SiteDto, type UserDto } from '@warehoused/contracts';
import { DB, type Database, type Tx } from '../../platform/db.js';
import { canSee, CurrentUser, Route } from '../../platform/http.js';
import { sites } from './schema.js';

@Injectable()
export class SitesService {
  constructor(@Inject(DB) private readonly database: Database) {}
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

const DETAILS: Record<string, Pick<SiteDto, 'name' | 'address' | 'capacity'>> = {
  'WH-01': { name: 'Harbour Point Hub', address: '18 Pilot Lane', capacity: 1500 },
  'WH-02': { name: 'Millbrook DC', address: '240 Mill Road', capacity: 2200 },
  'WH-03': { name: 'Frostvale Cold Store', address: '7 Glacier Way', capacity: 1300 },
  'WH-04': { name: 'Quayside Crossdock', address: '55 Quay Street', capacity: 900 },
  'WH-05': { name: 'Summit Robotics Hub', address: '310 Summit Avenue', capacity: 2400 },
};
export async function seedSites(tx: Tx) {
  await tx.insert(sites).values(SITE_LAYOUTS.map((s) => ({ id: s.id, kind: s.kind, ...DETAILS[s.id]! })));
}
