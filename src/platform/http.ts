import {
  applyDecorators, ArgumentsHost, Body, Catch, createParamDecorator, ExceptionFilter, ExecutionContext, HttpException, Logger, PipeTransform, SetMetadata,
} from '@nestjs/common';
import { ApiBody, ApiCookieAuth, ApiHeader, ApiOkResponse, ApiOperation } from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z, type ZodType } from 'zod';
import type { Role, UserDto } from '@warehoused/contracts';
import { DomainError } from './errors.js';

export interface AuthedRequest extends FastifyRequest { user?: UserDto; sessionId?: string; device?: DevicePrincipal }
export interface DevicePrincipal { id: string; name: string; sites: string[] | null }

export const ACCESS = 'access';
export type Access = { kind: 'public' } | { kind: 'device' } | { kind: 'user'; role: Role };

const json = (schema: ZodType) => z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any', target: 'openapi-3.0' }) as never;

/** Declares who may call a route and documents it. Routes without it are refused. */
export function Route(summary: string, access: Access | Role | 'public', docs: { body?: ZodType; returns?: ZodType; command?: boolean } = {}) {
  const resolved: Access = access === 'public' ? { kind: 'public' } : typeof access === 'string' ? { kind: 'user', role: access } : access;
  return applyDecorators(
    SetMetadata(ACCESS, resolved),
    ApiOperation({ summary, description: resolved.kind === 'user' ? `Requires the ${resolved.role} role or higher.` : undefined }),
    ...(resolved.kind === 'user' ? [ApiCookieAuth()] : []),
    ...(docs.body ? [ApiBody({ schema: json(docs.body) })] : []),
    ...(docs.returns ? [ApiOkResponse({ schema: json(docs.returns) })] : []),
    ...(docs.command ? [ApiHeader({ name: 'Idempotency-Key', required: false, description: 'Repeating a request with the same key returns the first result.' })] : []),
  );
}

class ZodPipe implements PipeTransform {
  constructor(private readonly schema: ZodType) {}
  transform(value: unknown) {
    const result = this.schema.safeParse(value);
    if (!result.success) throw new DomainError('invalid', result.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));
    return result.data;
  }
}
export const ZodBody = (schema: ZodType) => Body(new ZodPipe(schema));
export const CurrentUser = createParamDecorator((_: unknown, ctx: ExecutionContext) => ctx.switchToHttp().getRequest<AuthedRequest>().user);
export const IdempotencyKey = createParamDecorator((_: unknown, ctx: ExecutionContext) => {
  const key = ctx.switchToHttp().getRequest<FastifyRequest>().headers['idempotency-key'];
  return typeof key === 'string' && key.length <= 100 ? key : null;
});

export const canSee = (user: UserDto, siteId: string | null) => !user.sites || (siteId !== null && user.sites.includes(siteId));
export function assertSite(user: UserDto, siteId: string | null) {
  if (!canSee(user, siteId)) throw new DomainError('forbidden', 'You do not have access to this site');
}

const STATUS = { not_found: 404, conflict: 409, forbidden: 403, invalid: 400 } as const;

@Catch()
export class ErrorFilter implements ExceptionFilter {
  private readonly log = new Logger('Http');
  catch(err: unknown, host: ArgumentsHost) {
    const http = host.switchToHttp();
    const reply = http.getResponse<FastifyReply>();
    const req = http.getRequest<FastifyRequest>();
    let status = 500, code = 'internal', message = 'Something went wrong on our side';
    if (err instanceof DomainError) [status, code, message] = [STATUS[err.code], err.code, err.message];
    else if (err instanceof HttpException) [status, code, message] = [err.getStatus(), 'http', err.message];
    else if (err && typeof err === 'object' && 'statusCode' in err && Number(err.statusCode) < 500) {
      [status, code, message] = [Number(err.statusCode), 'http', String((err as unknown as Error).message)];
    }
    if (status >= 500) this.log.error(`${req.id} ${err instanceof Error ? err.stack : err}`);
    void reply.status(status).send({ error: { code, message, requestId: req.id } });
  }
}
