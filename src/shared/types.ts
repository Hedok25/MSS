/**
 * Shared types used across modules. Kept tiny on purpose — the goal is to have
 * one canonical place for cross-module DTOs so adapters, queue, controllers
 * and the replication service agree on the wire format.
 */
import type { Marketplace } from '../config/index.js';

export type Operation = 'INSERT' | 'UPDATE' | 'DELETE';

/** A row produced by the marketplaces and persisted as JSONB in Postgres. */
export interface MpRecord {
  id: string;
  marketplace: Marketplace;
  /** Source table, e.g. `mp_wb_orders`. */
  table_name: string;
  /** Date partition / logical grouping key from the marketplace. */
  date_key?: string;
  /** SKU / NM / product identifier from the marketplace (optional). */
  sku?: string;
  body: Record<string, unknown>;
  created_at?: string;
  updated_at?: string;
}

/** Outputbox row (1:1 with the `replication_outbox` table). */
export interface OutboxRow {
  id: string;
  table_name: string;
  record_id: string;
  operation: Operation;
  payload: unknown;
  created_at: string;
}

/** Canonical roles. The string must match `roles.name` in Postgres.
 * OWNER is the bootstrap tenant owner (created at first boot, never assignable
 * from the admin UI); ADMIN/DIRECTOR/GUEST join MANAGER/WAREHOUSE/ANALYST as the
 * assignable roles. */
export const ROLE_NAMES = ['OWNER', 'ADMIN', 'MANAGER', 'DIRECTOR', 'ANALYST', 'WAREHOUSE', 'GUEST'] as const;
export type RoleName = (typeof ROLE_NAMES)[number];

/** Shape of `roles.permissions`. Permissions are simple string flags. */
export type Permissions = {
  write?: boolean;
  delete?: boolean;
  manage_users?: boolean;
  manage_settings?: boolean;
  manage_schedules?: boolean;
  view_reports?: boolean;
  export_google?: boolean;
};

export interface User {
  id: string;
  email: string;
  role_id: string;
  role_name: RoleName;
  is_active: boolean;
  created_at: string;
}

/** JWT access-token payload. */
export interface JwtPayload {
  sub: string; // user id
  email: string;
  role: RoleName;
  type: 'access' | 'refresh';
  iat?: number;
  exp?: number;
}

/** A queued job, mirroring the `job_queue` table. */
export interface JobRow {
  id: string;
  task_name: string;
  payload: unknown;
  status: 'PENDING' | 'RUNNING' | 'DONE' | 'FAILED';
  attempts: number;
  max_attempts: number;
  scheduled_at: string;
  locked_by: string | null;
  error: string | null;
}

/** Marketplace API credentials decrypted at boot and held in memory only. */
export interface MpCredentials {
  wb: { token: string } | null;
  ozon: { clientId: string; apiKey: string } | null;
  yandex: { campaignId: string; token: string } | null;
}
