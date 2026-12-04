-- 006_mp_tables.sql
-- Seed canonical marketplace tables. All MP tables share the same shape:
-- a stable identity column + a JSONB `body` for the raw marketplace payload.
-- Additional tables are created at runtime by the TableRegistryService.

-- Common shape for an MP "orders" table.
CREATE TABLE IF NOT EXISTS mp_wb_orders (
  id          TEXT PRIMARY KEY,
  date_key    DATE NOT NULL,
  sku         TEXT,
  body        JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_mp_wb_orders_date ON mp_wb_orders(date_key DESC);
CREATE INDEX IF NOT EXISTS idx_mp_wb_orders_sku  ON mp_wb_orders(sku);

CREATE TABLE IF NOT EXISTS mp_wb_stocks (
  id          TEXT PRIMARY KEY,
  date_key    DATE NOT NULL,
  sku         TEXT,
  body        JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_mp_wb_stocks_date ON mp_wb_stocks(date_key DESC);

CREATE TABLE IF NOT EXISTS mp_ozon_orders (
  id          TEXT PRIMARY KEY,
  date_key    DATE NOT NULL,
  sku         TEXT,
  body        JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_mp_ozon_orders_date ON mp_ozon_orders(date_key DESC);

CREATE TABLE IF NOT EXISTS mp_ozon_stocks (
  id          TEXT PRIMARY KEY,
  date_key    DATE NOT NULL,
  sku         TEXT,
  body        JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_mp_ozon_stocks_date ON mp_ozon_stocks(date_key DESC);

CREATE TABLE IF NOT EXISTS mp_yandex_orders (
  id          TEXT PRIMARY KEY,
  date_key    DATE NOT NULL,
  sku         TEXT,
  body        JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_mp_yandex_orders_date ON mp_yandex_orders(date_key DESC);

CREATE TABLE IF NOT EXISTS mp_yandex_stocks (
  id          TEXT PRIMARY KEY,
  date_key    DATE NOT NULL,
  sku         TEXT,
  body        JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_mp_yandex_stocks_date ON mp_yandex_stocks(date_key DESC);

-- Register the seeded tables in the registry so the CRUD controller serves them.
INSERT INTO table_registry (table_name, marketplace, branch, pattern, unique_keys, config)
VALUES
  ('mp_wb_orders',     'wb',     'orders',  'mp_wb_%',     ARRAY['id'], '{"requiredRoles":["OWNER","MANAGER","ANALYST","WAREHOUSE"]}'::jsonb),
  ('mp_wb_stocks',     'wb',     'stocks',  'mp_wb_%',     ARRAY['id'], '{"requiredRoles":["OWNER","MANAGER","ANALYST","WAREHOUSE"]}'::jsonb),
  ('mp_ozon_orders',   'ozon',   'orders',  'mp_ozon_%',   ARRAY['id'], '{"requiredRoles":["OWNER","MANAGER","ANALYST","WAREHOUSE"]}'::jsonb),
  ('mp_ozon_stocks',   'ozon',   'stocks',  'mp_ozon_%',   ARRAY['id'], '{"requiredRoles":["OWNER","MANAGER","ANALYST","WAREHOUSE"]}'::jsonb),
  ('mp_yandex_orders', 'yandex', 'orders',  'mp_yandex_%', ARRAY['id'], '{"requiredRoles":["OWNER","MANAGER","ANALYST","WAREHOUSE"]}'::jsonb),
  ('mp_yandex_stocks', 'yandex', 'stocks',  'mp_yandex_%', ARRAY['id'], '{"requiredRoles":["OWNER","MANAGER","ANALYST","WAREHOUSE"]}'::jsonb)
ON CONFLICT (table_name) DO NOTHING;

-- Mark these tables as initialised in update_flags.
INSERT INTO update_flags (table_name, last_op)
SELECT table_name, 'INIT'
FROM (VALUES
  ('mp_wb_orders'),('mp_wb_stocks'),
  ('mp_ozon_orders'),('mp_ozon_stocks'),
  ('mp_yandex_orders'),('mp_yandex_stocks'),
  ('agg_sales'),('agg_stocks'),('agg_finance'),
  ('users'),('roles'),('settings'),('table_registry')
) AS t(table_name)
ON CONFLICT (table_name) DO NOTHING;
