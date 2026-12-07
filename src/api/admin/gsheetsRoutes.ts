/**
 * Admin routes for Google Sheets configuration (Tasks 4 + 5).
 *
 * Visible to OWNER / ADMIN / DIRECTOR.
 *
 * Service accounts (creds encrypted with AES-256-GCM, stored ONLY in Postgres):
 *   GET /api/v1/admin/gsheets/service-accounts
 *   PUT /api/v1/admin/gsheets/service-accounts/:key   body: { name, creds_json, is_active? }
 *
 * Sheets (spreadsheet + tab, addressed by a stable unique_key):
 *   GET /api/v1/admin/gsheets/sheets
 *   PUT /api/v1/admin/gsheets/sheets/:key             body: { account_key, spreadsheet_id, sheet_id?, sheet_name, name }
 *
 * Ranges ("named ranges" à la Excel, scoped to a sheet):
 *   GET /api/v1/admin/gsheets/ranges
 *   PUT /api/v1/admin/gsheets/ranges/:key             body: { sheet_key, range, name }
 *
 * `creds_json` is the full service-account JSON (the file you'd otherwise keep on
 * disk). It is encrypted before storage and never returned by GET.
 */
import type { FastifyInstance, FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import { rbac } from '../../security/RbacMiddleware.js';
import { postgres } from '../../database/PostgresManager.js';
import { cryptoService } from '../../security/CryptoService.js';
import { googleSheetsClient } from '../../core/google/GoogleSheetsClient.js';

const saSchema = z.object({
  name: z.string().min(1),
  creds_json: z.string().min(1),
  is_active: z.boolean().optional().default(true),
});
const sheetSchema = z.object({
  account_key: z.string().min(1),
  spreadsheet_id: z.string().min(1),
  sheet_id: z.number().nullable().optional(),
  sheet_name: z.string().min(1),
  name: z.string().min(1),
});
const rangeSchema = z.object({
  sheet_key: z.string().min(1),
  range: z.string().min(1),
  name: z.string().min(1),
});

export const gsheetsRoutes: FastifyPluginCallback = (app: FastifyInstance, _opts, done) => {
  app.addHook('preHandler', rbac({ roles: ['OWNER', 'ADMIN', 'DIRECTOR'] }));

  // ---- service accounts ----
  app.get('/api/v1/admin/gsheets/service-accounts', async (_req, reply) => {
    const data = await postgres.many(
      `SELECT id, unique_key, name, is_active, created_at, updated_at
         FROM gsheets_service_accounts ORDER BY unique_key`,
    );
    return reply.send({ data });
  });

  app.put('/api/v1/admin/gsheets/service-accounts/:key', async (req, reply) => {
    const { key } = req.params as { key: string };
    const parsed = saSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_body', issues: parsed.error.issues });
    const blob = cryptoService.encrypt(parsed.data.creds_json);
    await postgres.query(
      `INSERT INTO gsheets_service_accounts (unique_key, name, encrypted_value, iv, auth_tag, is_active)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (unique_key) DO UPDATE SET
         name=EXCLUDED.name, encrypted_value=EXCLUDED.encrypted_value,
         iv=EXCLUDED.iv, auth_tag=EXCLUDED.auth_tag, is_active=EXCLUDED.is_active,
         updated_at=now()`,
      [key, parsed.data.name, blob.encrypted_value, blob.iv, blob.auth_tag, parsed.data.is_active],
    );
    googleSheetsClient.invalidate();
    return reply.send({ ok: true });
  });

  app.delete('/api/v1/admin/gsheets/service-accounts/:key', async (req, reply) => {
    const { key } = req.params as { key: string };
    // ON DELETE CASCADE drops this account's sheets + ranges automatically.
    await postgres.query('DELETE FROM gsheets_service_accounts WHERE unique_key = $1', [key]);
    googleSheetsClient.invalidate();
    return reply.send({ ok: true });
  });

  // ---- sheets ----
  app.get('/api/v1/admin/gsheets/sheets', async (_req, reply) => {
    const data = await postgres.many(
      `SELECT s.id, s.unique_key, s.spreadsheet_id, s.sheet_id, s.sheet_name, s.name,
              sa.unique_key AS account_key, s.created_at, s.updated_at
         FROM gsheets_sheets s
         JOIN gsheets_service_accounts sa ON sa.id = s.account_id
         ORDER BY s.unique_key`,
    );
    return reply.send({ data });
  });

  app.put('/api/v1/admin/gsheets/sheets/:key', async (req, reply) => {
    const { key } = req.params as { key: string };
    const parsed = sheetSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_body', issues: parsed.error.issues });
    const acc = await postgres.one<{ id: string }>(
      'SELECT id::text FROM gsheets_service_accounts WHERE unique_key = $1',
      [parsed.data.account_key],
    );
    if (!acc) return reply.code(400).send({ error: 'unknown_account_key' });
    await postgres.query(
      `INSERT INTO gsheets_sheets (account_id, unique_key, spreadsheet_id, sheet_id, sheet_name, name)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (unique_key) DO UPDATE SET
         account_id=EXCLUDED.account_id, spreadsheet_id=EXCLUDED.spreadsheet_id,
         sheet_id=EXCLUDED.sheet_id, sheet_name=EXCLUDED.sheet_name, name=EXCLUDED.name,
         updated_at=now()`,
      [acc.id, key, parsed.data.spreadsheet_id, parsed.data.sheet_id ?? null,
       parsed.data.sheet_name, parsed.data.name],
    );
    googleSheetsClient.invalidate(key);
    return reply.send({ ok: true });
  });

  app.delete('/api/v1/admin/gsheets/sheets/:key', async (req, reply) => {
    const { key } = req.params as { key: string };
    // Cascade drops this sheet's ranges automatically.
    await postgres.query('DELETE FROM gsheets_sheets WHERE unique_key = $1', [key]);
    googleSheetsClient.invalidate(key);
    return reply.send({ ok: true });
  });

  // ---- ranges ----
  app.get('/api/v1/admin/gsheets/ranges', async (_req, reply) => {
    const data = await postgres.many(
      `SELECT r.id, r.unique_key, r.range, r.name,
              sh.unique_key AS sheet_key, r.created_at, r.updated_at
         FROM gsheets_ranges r
         JOIN gsheets_sheets sh ON sh.id = r.sheet_id
         ORDER BY r.unique_key`,
    );
    return reply.send({ data });
  });

  app.put('/api/v1/admin/gsheets/ranges/:key', async (req, reply) => {
    const { key } = req.params as { key: string };
    const parsed = rangeSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_body', issues: parsed.error.issues });
    const sh = await postgres.one<{ id: string }>(
      'SELECT id::text FROM gsheets_sheets WHERE unique_key = $1',
      [parsed.data.sheet_key],
    );
    if (!sh) return reply.code(400).send({ error: 'unknown_sheet_key' });
    await postgres.query(
      `INSERT INTO gsheets_ranges (sheet_id, unique_key, range, name)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (unique_key) DO UPDATE SET
         sheet_id=EXCLUDED.sheet_id, range=EXCLUDED.range, name=EXCLUDED.name,
         updated_at=now()`,
      [sh.id, key, parsed.data.range, parsed.data.name],
    );
    googleSheetsClient.invalidate();
    return reply.send({ ok: true });
  });

  app.delete('/api/v1/admin/gsheets/ranges/:key', async (req, reply) => {
    const { key } = req.params as { key: string };
    await postgres.query('DELETE FROM gsheets_ranges WHERE unique_key = $1', [key]);
    googleSheetsClient.invalidate();
    return reply.send({ ok: true });
  });

  done();
};
