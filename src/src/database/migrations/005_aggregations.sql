-- 005_aggregations.sql
-- Aggregation result tables. Written by AggregatorService from Postgres
-- (current data), replicated to seller.sqlite for fast dashboard reads.

CREATE TABLE IF NOT EXISTS agg_sales (
  id           BIGSERIAL PRIMARY KEY,
  marketplace  TEXT NOT NULL CHECK (marketplace IN ('wb','ozon','yandex')),
  date_key     DATE NOT NULL,
  granularity  TEXT NOT NULL CHECK (granularity IN ('day','week','month')),
  orders       BIGINT NOT NULL DEFAULT 0,
  revenue      NUMERIC(18,2) NOT NULL DEFAULT 0,
  units        BIGINT NOT NULL DEFAULT 0,
  avg_check    NUMERIC(18,2) NOT NULL DEFAULT 0,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (marketplace, date_key, granularity)
);
CREATE INDEX IF NOT EXISTS idx_agg_sales_date ON agg_sales(date_key DESC);

CREATE TABLE IF NOT EXISTS agg_stocks (
  id           BIGSERIAL PRIMARY KEY,
  marketplace  TEXT NOT NULL CHECK (marketplace IN ('wb','ozon','yandex')),
  date_key     DATE NOT NULL,
  warehouse    TEXT,
  sku          TEXT,
  quantity     BIGINT NOT NULL DEFAULT 0,
  in_transit   BIGINT NOT NULL DEFAULT 0,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (marketplace, date_key, sku, warehouse)
);
CREATE INDEX IF NOT EXISTS idx_agg_stocks_date ON agg_stocks(date_key DESC);

CREATE TABLE IF NOT EXISTS agg_finance (
  id           BIGSERIAL PRIMARY KEY,
  marketplace  TEXT NOT NULL CHECK (marketplace IN ('wb','ozon','yandex')),
  date_key     DATE NOT NULL,
  revenue      NUMERIC(18,2) NOT NULL DEFAULT 0,
  commission   NUMERIC(18,2) NOT NULL DEFAULT 0,
  logistics    NUMERIC(18,2) NOT NULL DEFAULT 0,
  returns      NUMERIC(18,2) NOT NULL DEFAULT 0,
  net_profit   NUMERIC(18,2) NOT NULL DEFAULT 0,
  margin       NUMERIC(6,2)  NOT NULL DEFAULT 0,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (marketplace, date_key)
);
CREATE INDEX IF NOT EXISTS idx_agg_finance_date ON agg_finance(date_key DESC);
