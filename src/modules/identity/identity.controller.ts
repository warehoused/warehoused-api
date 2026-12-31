import { Controller, Get, HttpCode, HttpException, Inject, Param, Post, Req, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AuditDto, CreateDeviceKeyBody, LoginBody, UserDto } from '@warehoused/contracts';
import { CONFIG, type Config } from '../../config.js';
import { Commands } from '../../platform/commands.js';
import { DomainError } from '../../platform/errors.js';
import { type AuthedRequest, CurrentUser, IdempotencyKey, Route, ZodBody } from '../../platform/http.js';
import { ACCESS_COOKIE, REFRESH_COOKIE } from './access.guard.js';
import { IdentityService, type Tokens } from './identity.service.js';

const REFRESH_PATH = '/api/v1/auth';

@ApiTags('auth')
@Controller('api/v1/auth')
export class AuthController {
  constructor(@Inject(IdentityService) private readonly identity: IdentityService, @Inject(CONFIG) private readonly config: Config) {}

  private setCookies(reply: FastifyReply, tokens: Tokens) {
    const base = { httpOnly: true, sameSite: 'strict' as const, secure: this.config.production };
    reply.setCookie(ACCESS_COOKIE, tokens.access, { ...base, path: '/', maxAge: 15 * 60 });
    if (tokens.refresh) reply.setCookie(REFRESH_COOKIE, tokens.refresh, { ...base, path: REFRESH_PATH, maxAge: 7 * 86400 });
    return tokens.user;
  }
  private clear(reply: FastifyReply) {
    reply.clearCookie(ACCESS_COOKIE, { path: '/' });
    reply.clearCookie(REFRESH_COOKIE, { path: REFRESH_PATH });
  }

  @Post('login') @HttpCode(200)
  @Route('Sign in and receive session cookies', 'public', { body: LoginBody, returns: UserDto })
  async login(@ZodBody(LoginBody) body: z.infer<typeof LoginBody>, @Res({ passthrough: true }) reply: FastifyReply) {
    return this.setCookies(reply, await this.identity.login(body.email, body.password));
  }

  @Post('refresh') @HttpCode(200)
  @Route('Exchange the refresh cookie for new tokens', 'public', { returns: UserDto })
  async refresh(@Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    const token = req.cookies[REFRESH_COOKIE];
    if (!token) throw new HttpException('Sign in to continue', 401);
    try {
      return this.setCookies(reply, await this.identity.refresh(token));
    } catch (err) {
      this.clear(reply);
      throw new HttpException(err instanceof Error ? err.message : 'Sign in to continue', 401);
    }
  }

  @Post('logout') @HttpCode(204)
  @Route('End this session', 'viewer')
  async logout(@Req() req: AuthedRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    await this.identity.revoke(req.sessionId!);
    this.clear(reply);
  }

  @Get('me')
  @Route('The signed-in user', 'viewer', { returns: UserDto })
  me(@CurrentUser() user: UserDto) { return user; }
}

@ApiTags('admin')
@Controller('api/v1/admin')
export class AdminController {
  constructor(@Inject(IdentityService) private readonly identity: IdentityService, @Inject(Commands) private readonly commands: Commands, @Inject(CONFIG) private readonly config: Config) {}

  /** Anyone can be admin in a public demo, and a revoked key would stop the yard for good. */
  private assertKeysOpen() {
    if (this.config.demoPublic) throw new DomainError('forbidden', 'Device keys cannot be changed in the public demo');
  }

  @Get('users') @Route('List users', 'admin', { returns: z.array(UserDto) })
  users() { return this.identity.listUsers(); }

  @Get('audit') @Route('Latest operator actions, newest first', 'admin', { returns: z.array(AuditDto) })
  audit() { return this.commands.history(null, 100); }

  @Get('audit/before/:id') @Route('Older operator actions', 'admin', { returns: z.array(AuditDto) })
  older(@Param('id') id: string) { return this.commands.history(Number(id) || 1, 100); }

  @Get('device-keys') @Route('List device keys', 'admin')
  keys() { return this.identity.listDeviceKeys(); }

  // No idempotency key here: its stored response would contain the secret.
  @Post('device-keys') @Route('Create a device key. The secret is shown once.', 'admin', { body: CreateDeviceKeyBody })
  create(@CurrentUser() user: UserDto, @ZodBody(CreateDeviceKeyBody) body: z.infer<typeof CreateDeviceKeyBody>) {
    this.assertKeysOpen();
    return this.commands.run({ user, key: null, action: 'device_key.create', target: body.name, siteId: null, detail: { siteIds: body.siteIds } },
      (tx) => this.identity.createDeviceKey(tx, body.name, body.siteIds));
  }

  @Post('device-keys/:id/revoke') @HttpCode(204) @Route('Revoke a device key', 'admin', { command: true })
  async revoke(@CurrentUser() user: UserDto, @Param('id') id: string, @IdempotencyKey() key: string | null) {
    this.assertKeysOpen();
    await this.commands.run({ user, key, action: 'device_key.revoke', target: id, siteId: null }, (tx) => this.identity.revokeDeviceKey(tx, id));
  }
}
