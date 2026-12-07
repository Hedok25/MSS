/**
 * AuthService — registration, login, JWT issuance & rotation, API keys.
 *
 *  - Passwords: bcrypt with a configurable work factor (BCRYPT_ROUNDS).
 *  - Access tokens: short-lived JWT signed with JWT_SECRET.
 *  - Refresh tokens: long-lived JWT signed with JWT_REFRESH_SECRET; the SHA-256
 *    hash of the token is stored in `refresh_tokens` so that revocation works
 *    even if the token is stolen (the server checks `revoked=false`).
 *  - API keys: opaque random strings; only the SHA-256 hash is persisted.
 *
 * No Fastify types leak into this module — the same AuthService is reused by
 * the CLI `seedAdmin.ts` and by the API routes.
 */
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { createHash, randomBytes } from 'node:crypto';
import { config } from '../config/index.js';
import { postgres } from '../database/PostgresManager.js';
import { moduleLogger } from '../core/logger/index.js';
import type {
  JwtPayload,
  Permissions,
  RoleName,
  User,
} from '../shared/types.js';

const log = moduleLogger('AuthService');

interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  role_id: string;
  is_active: boolean;
  created_at: Date;
}

interface RoleRow {
  name: RoleName;
  permissions: Permissions;
}

export interface TokenPair {
  access_token: string;
  refresh_token: string;
  expires_in: number; // seconds
  user: AuthUserView;
}

export interface AuthUserView {
  id: string;
  email: string;
  role: RoleName;
  permissions: Permissions;
  is_active: boolean;
}

export class AuthService {
  /** Resolve a role by name and load its permissions. */
  async getRole(name: RoleName): Promise<{ id: string; permissions: Permissions } | null> {
    const row = await postgres.one<{ id: string; permissions: Permissions }>(
      'SELECT id, permissions FROM roles WHERE name = $1',
      [name],
    );
    return row;
  }

  /**
   * Create a user. Used both by the admin panel and by the first-run bootstrap.
   * Throws if the email already exists or the role is unknown.
   */
  async registerUser(email: string, password: string, role: RoleName): Promise<User> {
    const roleRow = await this.getRole(role);
    if (!roleRow) throw new Error(`unknown role: ${role}`);
    const hash = await bcrypt.hash(password, config.BCRYPT_ROUNDS);
    const row = await postgres.one<{ id: string; created_at: Date }>(
      `
      INSERT INTO users (email, password_hash, role_id, is_active)
      VALUES ($1, $2, $3, true)
      RETURNING id, created_at
      `,
      [email.toLowerCase(), hash, roleRow.id],
    );
    if (!row) throw new Error('failed to insert user');
    log.info({ email, role }, 'user registered');
    return {
      id: row.id,
      email: email.toLowerCase(),
      role_id: roleRow.id,
      role_name: role,
      is_active: true,
      created_at: row.created_at.toISOString(),
    };
  }

  /** Validate credentials and issue an access/refresh pair. */
  async login(email: string, password: string): Promise<TokenPair> {
    const user = await postgres.one<UserRow>(
      'SELECT id, email, password_hash, role_id, is_active, created_at FROM users WHERE email = $1',
      [email.toLowerCase()],
    );
    if (!user || !user.is_active) {
      // Same message for "no such user" and "wrong password" — no enumeration.
      throw new AuthError('invalid credentials');
    }
    const ok = await bcrypt.compare(password, user.password_hash);
    if (!ok) throw new AuthError('invalid credentials');

    const roleRow = await postgres.one<RoleRow>(
      'SELECT name, permissions FROM roles WHERE id = $1',
      [user.role_id],
    );
    if (!roleRow) throw new AuthError('user has no role');

    return this.issueTokens({
      id: user.id,
      email: user.email,
      role: roleRow.name,
      permissions: roleRow.permissions,
      is_active: user.is_active,
    });
  }

  /** Issue a brand-new pair from a valid refresh token; revokes the old one. */
  async refreshToken(refreshToken: string): Promise<TokenPair> {
    let payload: JwtPayload;
    try {
      payload = jwt.verify(refreshToken, config.JWT_REFRESH_SECRET) as JwtPayload;
    } catch {
      throw new AuthError('invalid refresh token');
    }
    if (payload.type !== 'refresh') throw new AuthError('not a refresh token');

    const tokenHash = sha256(refreshToken);
    const stored = await postgres.one<{ revoked: boolean; user_id: string }>(
      'SELECT revoked, user_id FROM refresh_tokens WHERE token_hash = $1',
      [tokenHash],
    );
    if (!stored || stored.revoked) throw new AuthError('refresh token revoked');

    // Re-fetch the user (they may have been deactivated).
    const user = await postgres.one<UserRow>(
      'SELECT id, email, password_hash, role_id, is_active, created_at FROM users WHERE id = $1',
      [payload.sub],
    );
    if (!user || !user.is_active) throw new AuthError('user inactive');
    const roleRow = await postgres.one<RoleRow>(
      'SELECT name, permissions FROM roles WHERE id = $1',
      [user.role_id],
    );
    if (!roleRow) throw new AuthError('user has no role');

    // Revoke the old refresh token — single use.
    await postgres.query('UPDATE refresh_tokens SET revoked = true WHERE token_hash = $1', [
      tokenHash,
    ]);

    return this.issueTokens({
      id: user.id,
      email: user.email,
      role: roleRow.name,
      permissions: roleRow.permissions,
      is_active: user.is_active,
    });
  }

  /** Revoke every refresh token for a user (logout everywhere). */
  async revokeAllForUser(userId: string): Promise<void> {
    await postgres.query('UPDATE refresh_tokens SET revoked = true WHERE user_id = $1', [
      userId,
    ]);
    log.info({ userId }, 'revoked all refresh tokens');
  }

  /** Verify an access token (used by the JWT middleware). */
  verifyAccessToken(token: string): JwtPayload {
    let payload: JwtPayload;
    try {
      payload = jwt.verify(token, config.JWT_SECRET) as JwtPayload;
    } catch (err) {
      // jwt.verify throws TokenExpiredError / JsonWebTokenError / NotBeforeError.
      // Translate them into AuthError so the RBAC middleware returns a clean 401
      // with a descriptive message — instead of logging an ERROR for an expected
      // client-side condition (an expired or malformed bearer token).
      if (err instanceof Error) {
        if (err.name === 'TokenExpiredError') throw new AuthError('token expired');
        if (err.name === 'JsonWebTokenError') throw new AuthError('invalid token');
        if (err.name === 'NotBeforeError') throw new AuthError('token not active');
      }
      throw new AuthError('token verification failed');
    }
    if (payload.type !== 'access') throw new AuthError('not an access token');
    return payload;
  }

  /** Issue a pair. Internal helper. */
  private async issueTokens(view: AuthUserView): Promise<TokenPair> {
    const accessPayload: JwtPayload = {
      sub: view.id,
      email: view.email,
      role: view.role,
      type: 'access',
    };
    const refreshPayload: JwtPayload = {
      sub: view.id,
      email: view.email,
      role: view.role,
      type: 'refresh',
    };
    const accessOpts: jwt.SignOptions = {
      expiresIn: config.JWT_ACCESS_TTL as unknown as jwt.SignOptions['expiresIn'],
    };
    const refreshOpts: jwt.SignOptions = {
      expiresIn: config.JWT_REFRESH_TTL as unknown as jwt.SignOptions['expiresIn'],
    };
    const access_token = jwt.sign(accessPayload, config.JWT_SECRET, accessOpts);
    const refresh_token = jwt.sign(refreshPayload, config.JWT_REFRESH_SECRET, refreshOpts);

    // Persist the refresh-token hash so we can revoke it.
    const tokenHash = sha256(refresh_token);
    const ttlSec = ttlToSeconds(config.JWT_REFRESH_TTL);
    await postgres.query(
      `
      INSERT INTO refresh_tokens (user_id, token_hash, expires_at)
      VALUES ($1, $2, now() + ($3 || ' seconds')::interval)
      `,
      [view.id, tokenHash, String(ttlSec)],
    );

    return {
      access_token,
      refresh_token,
      expires_in: ttlToSeconds(config.JWT_ACCESS_TTL),
      user: view,
    };
  }

  /** Generate an opaque API key, persist its hash, return the plaintext once. */
  async generateApiKey(userId: string, label: string, permissions: Permissions): Promise<string> {
    const plain = `mp_${randomBytes(32).toString('hex')}`;
    const hash = sha256(plain);
    await postgres.query(
      `
      INSERT INTO api_keys (user_id, key_hash, label, permissions)
      VALUES ($1, $2, $3, $4)
      `,
      [userId, hash, label, JSON.stringify(permissions ?? {})],
    );
    log.info({ userId, label }, 'api key issued');
    return plain;
  }

  /** Look up an API key by its plaintext value; updates last_used. */
  async resolveApiKey(plain: string): Promise<{
    userId: string;
    role: RoleName;
    permissions: Permissions;
  } | null> {
    const hash = sha256(plain);
    const row = await postgres.one<{
      user_id: string;
      permissions: Permissions;
    }>(
      `
      UPDATE api_keys SET last_used = now()
      WHERE key_hash = $1 AND revoked = false
      RETURNING user_id, permissions
      `,
      [hash],
    );
    if (!row) return null;
    const user = await postgres.one<{ role_id: string } & RoleRow>(
      `
      SELECT u.role_id, r.name, r.permissions
      FROM users u JOIN roles r ON r.id = u.role_id
      WHERE u.id = $1 AND u.is_active = true
      `,
      [row.user_id],
    );
    if (!user) return null;
    return { userId: row.user_id, role: user.name, permissions: { ...user.permissions, ...row.permissions } };
  }
}

export class AuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthError';
  }
}

function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

/** Convert "15m" / "30d" / "3600" to seconds. */
function ttlToSeconds(ttl: string): number {
  const m = /^(\d+)([smhdw]?)$/.exec(ttl.trim());
  if (!m) return 900;
  const n = Number(m[1]);
  switch (m[2]) {
    case 's':
      return n;
    case 'm':
      return n * 60;
    case 'h':
      return n * 3600;
    case 'd':
      return n * 86400;
    case 'w':
      return n * 604800;
    default:
      return n; // bare number = seconds
  }
}

export const authService = new AuthService();
