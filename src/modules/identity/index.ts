import { Global, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { AccessGuard } from './access.guard.js';
import { AdminController, AuthController } from './identity.controller.js';
import { IdentityService } from './identity.service.js';

export { ACCESS_COOKIE } from './access.guard.js';
export { IdentityService } from './identity.service.js';
export { seedIdentity, type DemoCredentials } from './seed.js';

@Global()
@Module({
  controllers: [AuthController, AdminController],
  providers: [IdentityService, { provide: APP_GUARD, useClass: AccessGuard }],
  exports: [IdentityService],
})
export class IdentityModule {}
