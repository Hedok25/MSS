/**
 * RbacMiddleware — Fastify preHandler factories.
 *
 *  - `requireAuth`            — any logged-in user.
 *  - `requirePermission(p)`   — logged-in AND `roles.permissions[p] === true`.
 *  - `requireRole(...roles)`  — logged-in AND role in the given set.
 *
 * For managers (role = MANAGER) the middleware also attaches
 * `request.user.shopAccess` — the list of marketplaces they may touch. Routes
 * that operate on a single marketplace should pass `marketplaceFromRequest`
 * and the middleware will return 403 if it is not in that list.
 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import { postgres } from '../database/PostgresManager.js';
import { authService, AuthError } from './AuthService.js';
import { moduleLogger } from '../core/logger/index.js';
import type { JwtPayload, Permissions, RoleName } from '../shared/types.js';
import type { Marketplace } from '../config/index.js';
import { setActor } from '../core/requestContext.js';

const log = moduleLogger('RbacMiddleware');

/** Augment the Fastify request with the resolved user. */
declare module 'fastify' {
  interface FastifyRequest {
    user?: AuthContext;
  }
}

export interface AuthContext {
  id: string;
  email: string;
  role: RoleName;
  permissions: Permissions;
  shopAccess: Marketplace[] | null; // null = unrestricted (OWNER)
}

export interface RbacOptions {
  /** Permission flag that must be true in `roles.permissions`. */
  permission?: keyof Permissions;
  /** Roles that are allowed. */
  roles?: RoleName[];
  /**
   * If set, the middleware reads the request param/query/body field named
   * here, treats it as a marketplace, and (for non-OWNER) verifies it is in
   * the user's `user_shop_access`.
   */
  marketplaceField?: 'marketplace' | 'mp' | 'body.marketplace' | 'query.marketplace';
}

async function resolveContext(token: string): Promise<AuthContext> {
  const payload = authService.verifyAccessToken(token) as JwtPayload;

  // Re-read role & permissions from the DB on every request — cheap, and means
  // a deactivated user or a revoked permission takes effect immediately.
  const row = await postgres.one<{
    is_active: boolean;
    name: RoleName;
    permissions: Permissions;
  }>(
    `
    SELECT u.is_active, r.name, r.permissions
    FROM users u JOIN roles r ON r.id = u.role_id
    WHERE u.id = $1
    `,
    [payload.sub],
  );
  if (!row || !row.is_active) {
    throw new AuthError('user inactive');
  }

  let shopAccess: Marketplace[] | null = null;
  if (row.name !== 'OWNER') {
    const rows = await postgres.many<{ marketplace: Marketplace }>(
      'SELECT marketplace FROM user_shop_access WHERE user_id = $1',
      [payload.sub],
    );
    shopAccess = rows.map((r) => r.marketplace);
    // WAREHOUSE / ANALYST default to all marketplaces when none are configured
    // explicitly — they are read-only roles and the access map is meant for
    // MANAGER scoping.
    if (shopAccess.length === 0 && (row.name === 'WAREHOUSE' || row.name === 'ANALYST')) {
      shopAccess = null;
    }
  }

  return {
    id: payload.sub,
    email: payload.email,
    role: row.name,
    permissions: row.permissions,
    shopAccess,
  };
}

/** Pull the bearer token out of the Authorization header (or X-API-Key). */
function extractToken(req: FastifyRequest): string | null {
  const auth = req.headers.authorization;
  if (auth && /^Bearer\s+/i.test(auth)) {
    return auth.replace(/^Bearer\s+/i, '').trim();
  }
  const api = req.headers['x-api-key'];
  if (typeof api === 'string') return api;
  return null;
}

/** Resolve the marketplace referenced by a request, if any. */
function marketplaceFromRequest(req: FastifyRequest, field?: RbacOptions['marketplaceField']): Marketplace | null {
  if (!field) return null;
  let value: unknown;
  if (field === 'body.marketplace') value = (req.body as Record<string, unknown> | null)?.marketplace;
  else if (field === 'query.marketplace') value = (req.query as Record<string, unknown> | null)?.marketplace;
  else if (field === 'marketplace') value = (req.params as Record<string, unknown> | null)?.marketplace ?? (req.body as Record<string, unknown> | null)?.marketplace;
  else value = (req.params as Record<string, unknown> | null)?.mp ?? (req.query as Record<string, unknown> | null)?.mp;
  if (typeof value !== 'string') return null;
  if (value !== 'wb' && value !== 'ozon' && value !== 'yandex') return null;
  return value;
}

/** Factory: returns a preHandler that enforces `opts`. */
export function rbac(opts: RbacOptions = {}) {
  return async function preHandler(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const token = extractToken(req);
    if (!token) {
      reply.code(401).send({ error: 'missing_token' });
      return;
    }

    let ctx: AuthContext;
    try {
      // Bearer (JWT) — or, if it starts with `mp_`, an API key.
      if (token.startsWith('mp_')) {
        const resolved = await authService.resolveApiKey(token);
        if (!resolved) {
          reply.code(401).send({ error: 'invalid_api_key' });
          return;
        }
        ctx = {
          id: resolved.userId,
          email: '', // API keys do not carry an email
          role: resolved.role,
          permissions: resolved.permissions,
          shopAccess: resolved.role === 'OWNER' ? null : [],
        };
      } else {
        ctx = await resolveContext(token);
      }
    } catch (err) {
      if (err instanceof AuthError) {
        reply.code(401).send({ error: err.message });
        return;
      }
      log.error({ err }, 'rbac resolution failed');
      reply.code(401).send({ error: 'invalid_token' });
      return;
    }

    req.user = ctx;
    // Propagate the actor (user id) to outbound MP/proxyAPI calls via
    // AsyncLocalStorage — MpHttpClient sends it as X-Request-Actor.
    setActor(`user:${ctx.id}`);

    // Role gate
    if (opts.roles && !opts.roles.includes(ctx.role)) {
      reply.code(403).send({ error: 'forbidden', reason: 'role' });
      return;
    }

    // Permission gate
    if (opts.permission && ctx.permissions[opts.permission] !== true) {
      reply.code(403).send({ error: 'forbidden', reason: 'permission' });
      return;
    }

    // Marketplace scoping for non-OWNER
    const mp = marketplaceFromRequest(req, opts.marketplaceField);
    if (mp && ctx.shopAccess !== null && !ctx.shopAccess.includes(mp)) {
      reply.code(403).send({ error: 'forbidden', reason: 'marketplace' });
      return;
    }
  };
}

/** Convenience: any authenticated user. */
export const requireAuth = rbac();
/** Convenience: only OWNER. */
export const requireOwner = rbac({ roles: ['OWNER'] });
