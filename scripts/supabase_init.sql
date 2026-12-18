-- ntally — Supabase Postgres schema (Task 10.1, Requirement 7.1)
--
-- Creates the 8 tables with the same semantics as the SQLite schema:
--   merchants, products, sales, sale_items, expenses, credit_ledger,
--   chat_sessions, processed_messages
--
-- Run once in the Supabase Dashboard → SQL Editor (or psql). Idempotent:
-- every statement is IF NOT EXISTS, so re-running is safe. The app also
-- auto-applies the same DDL on boot when the tables are missing, so this
-- file is mainly for review / manual provisioning.

CREATE TABLE IF NOT EXISTS merchants (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  shop_name TEXT NOT NULL,
  location TEXT NOT NULL,
  phone_number TEXT UNIQUE NOT NULL,
  closing_time TEXT NOT NULL DEFAULT '19:30',
  default_reorder_threshold INTEGER NOT NULL DEFAULT 5
);

CREATE TABLE IF NOT EXISTS products (
  id SERIAL PRIMARY KEY,
  merchant_id INTEGER NOT NULL REFERENCES merchants(id),
  sku_code TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'Grains & Staples',
  aliases TEXT NOT NULL DEFAULT '[]',          -- JSON array of alias strings
  unit TEXT NOT NULL,
  unit_price_ngn INTEGER NOT NULL,
  stock_qty INTEGER NOT NULL DEFAULT 0,
  reorder_threshold INTEGER NOT NULL DEFAULT 5,
  low_stock_alerted BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sales (
  id SERIAL PRIMARY KEY,
  merchant_id INTEGER NOT NULL REFERENCES merchants(id),
  payment_type TEXT NOT NULL CHECK (payment_type IN ('CASH','CREDIT')),
  total_ngn INTEGER NOT NULL,
  debtor_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sale_items (
  id SERIAL PRIMARY KEY,
  sale_id INTEGER NOT NULL REFERENCES sales(id),
  product_id INTEGER NOT NULL REFERENCES products(id),
  qty INTEGER NOT NULL,
  unit_price_ngn INTEGER NOT NULL,
  line_total_ngn INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS expenses (
  id SERIAL PRIMARY KEY,
  merchant_id INTEGER NOT NULL REFERENCES merchants(id),
  description TEXT NOT NULL,
  amount_ngn INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS credit_ledger (
  id SERIAL PRIMARY KEY,
  merchant_id INTEGER NOT NULL REFERENCES merchants(id),
  debtor_name TEXT NOT NULL,
  debtor_phone TEXT,
  amount_ngn INTEGER NOT NULL,
  due_date DATE NOT NULL,
  preferred_language TEXT NOT NULL DEFAULT 'pidgin',
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','SETTLED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  settled_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS chat_sessions (
  phone_number TEXT PRIMARY KEY,
  current_step TEXT NOT NULL DEFAULT 'IDLE',
  draft_payload TEXT NOT NULL DEFAULT '{}',    -- JSON object
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS processed_messages (
  message_id TEXT PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS sale_items_sale_id_idx ON sale_items (sale_id);
CREATE INDEX IF NOT EXISTS sales_created_at_idx ON sales ((created_at AT TIME ZONE 'UTC')::date);
CREATE INDEX IF NOT EXISTS expenses_created_at_idx ON expenses ((created_at AT TIME ZONE 'UTC')::date);
CREATE INDEX IF NOT EXISTS credit_ledger_status_due_idx ON credit_ledger (status, due_date);
