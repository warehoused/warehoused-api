import { CanActivate, ExecutionContext, HttpException, Inject, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ROLE_RANK } from '@warehoused/contracts';
import { CONFIG, type Config } from '../../config.js';
import { ACCESS, type Access, type AuthedRequest } from '../../platform/http.js';
import { IdentityService } from './identity.service.js';

export const ACCESS_COOKIE = 'wh_access';
export const REFRESH_COOKIE = 'wh_refresh';

/** Applied to every route. A route that does not declare its access is refused. */
@Injectable()
export class AccessGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(IdentityService) private readonly identity: IdentityService,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  async canActivate(ctx: ExecutionContext) {
    const access = this.reflector.get<Access | undefined>(ACCESS, ctx.getHandler());
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    if (!access) throw new HttpException('This route declares no access rule', 403);
    if (access.kind === 'device') {
      const device = await this.identity.authenticateDevice(req.headers.authorization);
      if (!device) throw new HttpException('A valid device key is required', 401);
      req.device = device;
      return true;
    }
    // Cookies travel with cross-site requests; an unexpected Origin on a write means it is not ours.
    if (req.method !== 'GET' && !this.config.webOrigins.includes(req.headers.origin ?? '')) throw new HttpException('Origin not allowed', 403);
    if (access.kind === 'public') return true;
    const token = req.cookies[ACCESS_COOKIE];
    const auth = token ? await this.identity.authenticate(token) : null;
    if (!auth) throw new HttpException('Sign in to continue', 401);
    req.user = auth.user;
    req.sessionId = auth.sessionId;
    if (ROLE_RANK[auth.user.role] < ROLE_RANK[access.role]) throw new HttpException(`This needs the ${access.role} role`, 403);
    return true;
  }
}
