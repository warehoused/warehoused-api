import { DynamicModule, Global, Module } from '@nestjs/common';
import { CONFIG, type Config } from '../config.js';
import { Clock } from './clock.js';
import { Commands } from './commands.js';
import { DB, type Database } from './db.js';
import { DeviceEvents } from './device-events.js';
import { EventBus, InProcessBus, UnitOfWork } from './events.js';
import { Positions } from './positions.js';

@Global()
@Module({})
export class PlatformModule {
  static forRoot(config: Config, database: Database): DynamicModule {
    const shared = [Clock, Commands, DeviceEvents, Positions, UnitOfWork];
    return {
      module: PlatformModule,
      providers: [{ provide: CONFIG, useValue: config }, { provide: DB, useValue: database }, { provide: EventBus, useClass: InProcessBus }, ...shared],
      exports: [CONFIG, DB, EventBus, ...shared],
    };
  }
}
