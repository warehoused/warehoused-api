import { Controller, Get, HttpException, Inject } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { sql } from 'drizzle-orm';
import { CONTRACT_VERSION } from '@warehoused/contracts';
import { CONFIG, type Config } from './config.js';
import { DemoService } from './demo.js';
import { DB, type Database } from './platform/db.js';
import { Route } from './platform/http.js';

@ApiTags('health')
@Controller()
export class HealthController {
  constructor(@Inject(DB) private readonly database: Database, @Inject(CONFIG) private readonly config: Config, @Inject(DemoService) private readonly demo: DemoService) {}
  @Get('health/live') @Route('The process is running', 'public')
  live() { return { status: 'ok' }; }
  @Get('health/ready') @Route('The process can serve requests', 'public')
  async ready() {
    try { await this.database.db.execute(sql`select 1`); } catch { throw new HttpException('Database is not reachable', 503); }
    return { status: 'ok' };
  }
  @Get('api/v1/meta') @Route('Contract version and features', 'public')
  meta() {
    const { demo, demoPublic, demoResetHours } = this.config;
    return { contractVersion: CONTRACT_VERSION, demo, ...(demoPublic && { accounts: this.demo.credentials?.users ?? [], resetHours: demoResetHours }) };
  }
}
