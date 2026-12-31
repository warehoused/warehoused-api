import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import { ConsoleLogger, Logger, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import type { Config } from './config.js';
import { DemoController, DemoService } from './demo.js';
import { HealthController } from './health.js';
import { AlertsModule } from './modules/alerts/index.js';
import { ControlModule } from './modules/control/index.js';
import { DeviceModule } from './modules/device/index.js';
import { FleetModule } from './modules/fleet/index.js';
import { IdentityModule } from './modules/identity/index.js';
import { InsightsModule } from './modules/insights/index.js';
import { InventoryModule } from './modules/inventory/index.js';
import { RealtimeModule, RealtimeService } from './modules/realtime/index.js';
import { ReceivingModule } from './modules/receiving/index.js';
import { ShipmentsModule } from './modules/shipments/index.js';
import { SitesModule } from './modules/sites/index.js';
import { StorageModule } from './modules/storage/index.js';
import { YardModule } from './modules/yard/index.js';
import { Database } from './platform/db.js';
import { correlation } from './platform/events.js';
import { ErrorFilter } from './platform/http.js';
import { PlatformModule } from './platform/index.js';

@Module({})
class AppModule {
  static forRoot(config: Config, database: Database) {
    return {
      module: AppModule,
      imports: [PlatformModule.forRoot(config, database), IdentityModule, SitesModule, StorageModule, InventoryModule, ReceivingModule, ControlModule, ShipmentsModule, YardModule, FleetModule, DeviceModule, AlertsModule, InsightsModule, RealtimeModule],
      controllers: [HealthController, ...(config.demo ? [DemoController] : [])],
      providers: [DemoService],
    };
  }
}

/** Leaves out the line Nest prints for every route and module at startup. */
class QuietLogger extends ConsoleLogger {
  override log(message: unknown, ...rest: unknown[]) {
    if (!['InstanceLoader', 'RoutesResolver', 'RouterExplorer'].includes(String(rest.at(-1)))) super.log(message, ...rest as []);
  }
}

export async function createApp(config: Config) {
  const database = await Database.open(config);
  const adapter = new FastifyAdapter({
    trustProxy: config.trustProxy ? (_: string, hop: number) => hop < config.trustProxy : false,
    bodyLimit: 256 * 1024,
    genReqId: (req: { headers: Record<string, unknown> }) => {
      const given = req.headers['x-correlation-id'];
      return typeof given === 'string' && /^[\w-]{8,64}$/.test(given) ? given : randomUUID();
    },
  });
  const app = await NestFactory.create<NestFastifyApplication>(AppModule.forRoot(config, database), adapter, { logger: new QuietLogger({ json: config.production, logLevels: process.env.NODE_ENV === 'test' ? ['warn', 'error'] : ['log', 'warn', 'error'] }) });
  const fastify = app.getHttpAdapter().getInstance();

  await app.register(cookie as never);
  await app.register(helmet as never, {
    contentSecurityPolicy: { directives: { defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'", "'unsafe-inline'"], imgSrc: ["'self'", 'data:'], frameAncestors: ["'none'"] } },
    hsts: config.production,
  } as never);
  await app.register(rateLimit as never, {
    max: (req: { url: string }) => (req.url.startsWith('/device/') ? 6000 : req.url.startsWith('/api/v1/auth/login') ? 10 : 600),
    timeWindow: '1 minute',
    keyGenerator: (req: { ip: string; url: string }) => `${req.ip}:${req.url.startsWith('/device/') ? 'device' : req.url.startsWith('/api/v1/auth/login') ? 'login' : 'api'}`,
  } as never);

  const log = new Logger('Http');
  fastify.addHook('onRequest', (req, reply, done) => { void reply.header('x-correlation-id', req.id); correlation.run(String(req.id), done); });
  fastify.addHook('onResponse', (req, reply, done) => {
    if (!req.url.startsWith('/device/v1/telemetry') && !req.url.startsWith('/health')) {
      log.log(JSON.stringify({ id: req.id, method: req.method, path: req.url.split('?')[0], status: reply.statusCode, ms: Math.round(reply.elapsedTime) }));
    }
    done();
  });
  app.useGlobalFilters(new ErrorFilter());

  const spec = new DocumentBuilder().setTitle('Warehoused API').setVersion('1').addCookieAuth('wh_access').addBearerAuth().build();
  SwaggerModule.setup('docs', app, () => SwaggerModule.createDocument(app, spec));

  await app.init();
  await fastify.ready();
  app.get(RealtimeService).attach(app.getHttpServer());
  return { app, database, close: async () => { await app.close(); await database.close(); } };
}
