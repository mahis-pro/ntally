import pg from "pg";
import type { Pool, PoolClient } from "pg";
import {
  InsufficientStockError,
  type CommitSaleInput,
  type CommitSaleResult,
  type CreditEntry,
  type CreditInput,
  type DailyAggregates,
  type Expense,
  type Merchant,
  type Product,
  type ProductUpsert,
  type Sale,
  type SaleItemInput,
  type StoreRepository,
  type ChatSession,
} from "./repository.js";

// DATE columns (oid 1082) must round-trip as plain 'YYYY-MM-DD' strings,
// not JS Date objects (the pg default) — the interface exposes strings.
pg.types.setTypeParser(1082, (v: string) => v);
// COUNT(*) / SUM(...) come back as bigint strings — parse centrally too.
pg.types.setTypeParser(20, (v: string) => Number(v));
pg.types.setTypeParser(21, (v: string) => Number(v));

export interface PostgresRepoOptions {
  /** Full connection string (Supabase session pooler recommended). */
  connectionString: string;
  /** Schema the tables live in. Defaults to "public". Tests use a dedicated schema. */
  schema?: string;
  poolSize?: number;
}

function addDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Normalizes a plain `YYYY-MM-DDTHH:MM:SS` (assumed UTC) to a full ISO instant. */
function toInstant(iso: string): string {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(iso) ? `${iso}Z` : iso;
}

/** Renders a timestamptz value (Date or string) as a UTC ISO string. */
function iso(v: Date | string | null | undefined): string | null {
  if (v == null) return null;
  const d = v instanceof Date ? v : new Date(v);
  return d.toISOString();
}

/** YYYY-MM-DD in West Africa Time (UTC+1). */
function watToday(): string {
  return new Date(Date.now() + 60 * 60 * 1000).toISOString().slice(0, 10);
}

/**
 * DDL statements for one schema (idempotent — all IF NOT EXISTS).
 * Mirrors the SQLite schema semantics: SERIAL ids, BOOLEAN low_stock_alerted,
 * TIMESTAMPTZ now() defaults, DATE due dates, TEXT aliases (JSON).
 */
export function postgresDdlStatements(schema: string): string[] {
  const q = (t: string) => `"${schema}".${t}`;
  return [
    `CREATE TABLE IF NOT EXISTS ${q("merchants")} (
       id SERIAL PRIMARY KEY,
       name TEXT NOT NULL,
       shop_name TEXT NOT NULL,
       location TEXT NOT NULL,
       phone_number TEXT UNIQUE NOT NULL,
       closing_time TEXT NOT NULL DEFAULT '19:30',
       default_reorder_threshold INTEGER NOT NULL DEFAULT 5
     )`,
    `CREATE TABLE IF NOT EXISTS ${q("products")} (
       id SERIAL PRIMARY KEY,
       merchant_id INTEGER NOT NULL REFERENCES ${q("merchants")}(id),
       sku_code TEXT NOT NULL,
       name TEXT NOT NULL,
       category TEXT NOT NULL DEFAULT 'Grains & Staples',
       aliases TEXT NOT NULL DEFAULT '[]',
       unit TEXT NOT NULL,
       unit_price_ngn INTEGER NOT NULL,
       stock_qty INTEGER NOT NULL DEFAULT 0,
       reorder_threshold INTEGER NOT NULL DEFAULT 5,
       low_stock_alerted BOOLEAN NOT NULL DEFAULT FALSE,
       updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
       UNIQUE(merchant_id, sku_code)
     )`,
    `CREATE TABLE IF NOT EXISTS ${q("sales")} (
       id SERIAL PRIMARY KEY,
       merchant_id INTEGER NOT NULL REFERENCES ${q("merchants")}(id),
       payment_type TEXT NOT NULL CHECK (payment_type IN ('CASH','CREDIT')),
       total_ngn INTEGER NOT NULL,
       debtor_name TEXT,
       created_at TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    `CREATE TABLE IF NOT EXISTS ${q("sale_items")} (
       id SERIAL PRIMARY KEY,
       sale_id INTEGER NOT NULL REFERENCES ${q("sales")}(id),
       product_id INTEGER NOT NULL REFERENCES ${q("products")}(id),
       qty INTEGER NOT NULL,
       unit_price_ngn INTEGER NOT NULL,
       line_total_ngn INTEGER NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS ${q("expenses")} (
       id SERIAL PRIMARY KEY,
       merchant_id INTEGER NOT NULL REFERENCES ${q("merchants")}(id),
       description TEXT NOT NULL,
       amount_ngn INTEGER NOT NULL,
       created_at TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    `CREATE TABLE IF NOT EXISTS ${q("credit_ledger")} (
       id SERIAL PRIMARY KEY,
       merchant_id INTEGER NOT NULL REFERENCES ${q("merchants")}(id),
       debtor_name TEXT NOT NULL,
       debtor_phone TEXT,
       amount_ngn INTEGER NOT NULL,
       due_date DATE NOT NULL,
       preferred_language TEXT NOT NULL DEFAULT 'pidgin',
       status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','SETTLED')),
       created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
       settled_at TIMESTAMPTZ
     )`,
    `CREATE TABLE IF NOT EXISTS ${q("chat_sessions")} (
       phone_number TEXT PRIMARY KEY,
       current_step TEXT NOT NULL DEFAULT 'IDLE',
       draft_payload TEXT NOT NULL DEFAULT '{}',
       updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    `CREATE TABLE IF NOT EXISTS ${q("processed_messages")} (
       message_id TEXT PRIMARY KEY,
       created_at TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
  ];
}

/**
 * SupabasePostgresRepository (Task 10) — StoreRepository over a pg Pool
 * (Requirement 7.1: same interface and semantics as SqliteRepository).
 *
 * Key dialect differences handled here:
 * - INSERT ... RETURNING id (no lastInsertRowid)
 * - commitSale is a real BEGIN/COMMIT/ROLLBACK transaction with row locks
 *   (SELECT ... FOR UPDATE) on the affected products
 * - low_stock_alerted is BOOLEAN
 * - credit due dates are DATE (returned as YYYY-MM-DD strings)
 * - date filters use `(created_at AT TIME ZONE 'UTC')::date`
 */
export class SupabasePostgresRepository implements StoreRepository {
  private readonly pool: Pool;
  private readonly schema: string;
  private initPromise: Promise<void> | undefined;

  constructor(opts: PostgresRepoOptions) {
    this.schema = opts.schema ?? "public";
    this.pool = new pg.Pool({
      connectionString: opts.connectionString,
      max: opts.poolSize ?? 5,
      connectionTimeoutMillis: 15_000,
    });
  }

  /** Table name qualified with the active schema. */
  private t(name: string): string {
    return `"${this.schema}".${name}`;
  }

  /** Creates the schema (when not public) and applies the DDL when tables are missing. */
  private ensure(): Promise<void> {
    this.initPromise ??= (async () => {
      if (this.schema !== "public") {
        await this.pool.query(`CREATE SCHEMA IF NOT EXISTS "${this.schema}"`);
      }
      const reg = await this.pool.query(
        `SELECT to_regclass($1) AS reg`,
        [`"${this.schema}".merchants`],
      );
      if (reg.rows[0]?.reg == null) {
        for (const stmt of postgresDdlStatements(this.schema)) {
          await this.pool.query(stmt);
        }
      }
      // Migration safety for pre-existing databases: additive columns with
      // Postgres' ADD COLUMN IF NOT EXISTS (idempotent on every boot).
      await this.pool.query(
        `ALTER TABLE ${this.t("merchants")} ADD COLUMN IF NOT EXISTS default_reorder_threshold INTEGER NOT NULL DEFAULT 5`,
      );
      await this.pool.query(
        `ALTER TABLE ${this.t("credit_ledger")} ADD COLUMN IF NOT EXISTS debtor_phone TEXT`,
      );
    })().catch((err) => {
      this.initPromise = undefined; // retry on the next call
      throw err;
    });
    return this.initPromise;
  }

  private async one<T = any>(sql: string, params: unknown[] = []): Promise<T | null> {
    await this.ensure();
    const res = await this.pool.query(sql, params);
    return (res.rows[0] ?? null) as T | null;
  }

  private async all<T = any>(sql: string, params: unknown[] = []): Promise<T[]> {
    await this.ensure();
    const res = await this.pool.query(sql, params);
    return res.rows as T[];
  }

  private async run(sql: string, params: unknown[] = []): Promise<number> {
    await this.ensure();
    const res = await this.pool.query(sql, params);
    return res.rowCount ?? 0;
  }

  /** Ends the pool. Fire-and-forget from the sync close() wrapper. */
  async close(): Promise<void> {
    await this.pool.end();
  }

  /** Empties every table in the active schema (tests only). */
  async truncateAll(): Promise<void> {
    const tables = [
      "merchants",
      "products",
      "sales",
      "sale_items",
      "expenses",
      "credit_ledger",
      "chat_sessions",
      "processed_messages",
    ];
    await this.pool.query(
      `TRUNCATE ${tables.map((t) => `"${this.schema}".${t}`).join(", ")} RESTART IDENTITY CASCADE`,
    );
  }

  /** Drops the whole active schema (tests only). */
  async dropAll(): Promise<void> {
    await this.pool.query(`DROP SCHEMA IF EXISTS "${this.schema}" CASCADE`);
  }

  // ---- mapping helpers ----------------------------------------------------

  private toMerchant(r: any): Merchant {
    return {
      id: r.id,
      name: r.name,
      shopName: r.shop_name,
      location: r.location,
      phoneNumber: r.phone_number,
      closingTime: r.closing_time,
      defaultReorderThreshold: r.default_reorder_threshold ?? 5,
    };
  }

  private toProduct(r: any): Product {
    return {
      id: r.id,
      merchantId: r.merchant_id,
      skuCode: r.sku_code,
      name: r.name,
      category: r.category,
      aliases: parseAliases(r.aliases),
      unit: r.unit,
      unitPriceNgn: r.unit_price_ngn,
      stockQty: r.stock_qty,
      reorderThreshold: r.reorder_threshold,
      lowStockAlerted: Boolean(r.low_stock_alerted),
    };
  }

  private toCredit(r: any): CreditEntry {
    return {
      id: r.id,
      debtorName: r.debtor_name,
      debtorPhone: r.debtor_phone,
      amountNgn: r.amount_ngn,
      dueDate: r.due_date,
      preferredLanguage: r.preferred_language,
      status: r.status,
      createdAt: iso(r.created_at) ?? "",
      settledAt: iso(r.settled_at),
    };
  }

  // ---- merchant (multi-tenant) -------------------------------------------

  async getMerchantByPhone(phone: string): Promise<Merchant | null> {
    // Normalize: strip non-digits for comparison
    const digits = phone.replace(/\D/g, "");
    const row = await this.one(
      `SELECT * FROM ${this.t("merchants")}
       WHERE regexp_replace(phone_number, '[^0-9]', '', 'g') = $1
       LIMIT 1`,
      [digits],
    );
    return row ? this.toMerchant(row) : null;
  }

  async createMerchant(input: { name: string; shopName: string; location: string; phoneNumber: string; closingTime?: string; defaultReorderThreshold?: number }): Promise<Merchant> {
    const row = await this.one(
      `INSERT INTO ${this.t("merchants")} (name, shop_name, location, phone_number, closing_time, default_reorder_threshold)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [input.name, input.shopName, input.location, input.phoneNumber, input.closingTime ?? "19:30", input.defaultReorderThreshold ?? 5],
    );
    return this.toMerchant(row);
  }

  async listMerchants(): Promise<Merchant[]> {
    const rows = await this.all(`SELECT * FROM ${this.t("merchants")} ORDER BY id`);
    return rows.map((r) => this.toMerchant(r));
  }

  async updateMerchantDefaultThreshold(merchantId: number, threshold: number): Promise<void> {
    await this.run(
      `UPDATE ${this.t("merchants")} SET default_reorder_threshold=$1 WHERE id=$2`,
      [Math.max(1, Math.round(threshold)), merchantId],
    );
  }

  async listMerchantsActiveToday(): Promise<Merchant[]> {
    const today = watToday();
    const sinceIso = new Date(`${today}T00:00:00+01:00`).toISOString();
    const rows = await this.all(
      `SELECT DISTINCT m.* FROM ${this.t("merchants")} m
       JOIN ${this.t("chat_sessions")} cs ON cs.phone_number = m.phone_number
       WHERE cs.updated_at >= $1::timestamptz
       ORDER BY m.id`,
      [sinceIso],
    );
    return rows.map((r) => this.toMerchant(r));
  }

  async getMerchant(): Promise<Merchant | null> {
    const row = await this.one(`SELECT * FROM ${this.t("merchants")} ORDER BY id LIMIT 1`);
    return row ? this.toMerchant(row) : null;
  }

  async ensureMerchant(input: Omit<Merchant, "id">): Promise<Merchant> {
    const existing = await this.getMerchant();
    if (existing) {
      await this.run(
        `UPDATE ${this.t("merchants")} SET name=$1, shop_name=$2, location=$3, phone_number=$4, closing_time=$5, default_reorder_threshold=$6 WHERE id=$7`,
        [input.name, input.shopName, input.location, input.phoneNumber, input.closingTime, input.defaultReorderThreshold ?? 5, existing.id],
      );
      return { ...input, id: existing.id };
    }
    const row = await this.one(
      `INSERT INTO ${this.t("merchants")} (name, shop_name, location, phone_number, closing_time, default_reorder_threshold)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [input.name, input.shopName, input.location, input.phoneNumber, input.closingTime, input.defaultReorderThreshold ?? 5],
    );
    return { ...input, id: row.id };
  }

  // ---- products (all scoped by merchantId) --------------------------------

  async listProducts(merchantId: number): Promise<Product[]> {
    const rows = await this.all(
      `SELECT * FROM ${this.t("products")} WHERE merchant_id = $1 ORDER BY name`,
      [merchantId],
    );
    return rows.map((r) => this.toProduct(r));
  }

  async getProductBySku(merchantId: number, skuCode: string): Promise<Product | null> {
    const row = await this.one(
      `SELECT * FROM ${this.t("products")} WHERE merchant_id = $1 AND sku_code = $2`,
      [merchantId, skuCode],
    );
    return row ? this.toProduct(row) : null;
  }

  async upsertProduct(merchantId: number, input: ProductUpsert): Promise<Product> {
    const existing = await this.getProductBySku(merchantId, input.skuCode);
    if (!existing) {
      const stock = input.stockDelta ?? 0;
      await this.run(
        `INSERT INTO ${this.t("products")}
         (merchant_id, sku_code, name, category, aliases, unit, unit_price_ngn, stock_qty, reorder_threshold, low_stock_alerted)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,FALSE)`,
        [
          merchantId,
          input.skuCode,
          input.name,
          input.category ?? "Grains & Staples",
          JSON.stringify(input.aliases ?? []),
          input.unit,
          input.unitPriceNgn ?? 0,
          stock,
          input.reorderThreshold ?? 5,
        ],
      );
    } else {
      const newStock = existing.stockQty + (input.stockDelta ?? 0);
      const alerted = (input.stockDelta ?? 0) > 0 ? false : existing.lowStockAlerted;
      await this.run(
        `UPDATE ${this.t("products")} SET name=$1, category=$2, aliases=$3, unit=$4, unit_price_ngn=$5,
         stock_qty=$6, reorder_threshold=$7, low_stock_alerted=$8, updated_at=now()
         WHERE merchant_id=$9 AND id=$10`,
        [
          input.name,
          input.category ?? existing.category,
          JSON.stringify(input.aliases ?? existing.aliases),
          input.unit,
          input.unitPriceNgn ?? existing.unitPriceNgn,
          newStock,
          input.reorderThreshold ?? existing.reorderThreshold,
          alerted,
          merchantId,
          existing.id,
        ],
      );
    }
    return (await this.getProductBySku(merchantId, input.skuCode))!;
  }

  async adjustStock(merchantId: number, skuCode: string, delta: number): Promise<Product> {
    const product = await this.getProductBySku(merchantId, skuCode);
    if (!product) throw new Error(`Unknown SKU: ${skuCode}`);
    const alerted = delta > 0 ? false : product.lowStockAlerted;
    await this.run(
      `UPDATE ${this.t("products")} SET stock_qty=$1, low_stock_alerted=$2, updated_at=now()
       WHERE merchant_id=$3 AND id=$4`,
      [product.stockQty + delta, alerted, merchantId, product.id],
    );
    return (await this.getProductBySku(merchantId, skuCode))!;
  }

  async listLowStock(merchantId: number): Promise<Product[]> {
    const rows = await this.all(
      `SELECT * FROM ${this.t("products")} WHERE merchant_id=$1 AND stock_qty <= reorder_threshold ORDER BY sku_code`,
      [merchantId],
    );
    return rows.map((r) => this.toProduct(r));
  }

  async markLowStockAlerted(merchantId: number, skuCodes: string[]): Promise<void> {
    if (skuCodes.length === 0) return;
    await this.run(
      `UPDATE ${this.t("products")} SET low_stock_alerted=TRUE, updated_at=now()
       WHERE merchant_id=$1 AND sku_code = ANY($2)`,
      [merchantId, skuCodes],
    );
  }

  // ---- sales (scoped by merchantId) --------------------------------------

  async commitSale(input: CommitSaleInput): Promise<CommitSaleResult> {
    if (input.items.length === 0) throw new Error("Sale must contain at least one item");
    if (input.items.some((i) => i.qty <= 0)) throw new Error("Item quantities must be positive");
    if (input.paymentType === "CREDIT" && !input.debtorName) {
      throw new Error("Credit sale requires a debtor name");
    }

    const { merchantId } = input;
    const createdAt = toInstant(input.createdAt ?? new Date().toISOString());
    const skus = input.items.map((i) => i.skuCode);

    const client: PoolClient = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // Lock the affected product rows for the duration of the transaction.
      const { rows: productRows } = await client.query(
        `SELECT * FROM ${this.t("products")}
         WHERE merchant_id = $1 AND sku_code = ANY($2)
         ORDER BY id FOR UPDATE`,
        [merchantId, skus],
      );
      const bySku = new Map(productRows.map((r: any) => [r.sku_code, r]));

      const pairs: { item: SaleItemInput; product: any }[] = [];
      for (const item of input.items) {
        const p = bySku.get(item.skuCode);
        if (!p) throw new Error(`Unknown SKU: ${item.skuCode}`);
        pairs.push({ item, product: p });
      }

      const shortages = pairs
        .filter(({ item, product }) => item.qty > product.stock_qty)
        .map(({ item, product }) => ({
          skuCode: item.skuCode,
          requested: item.qty,
          available: product.stock_qty,
        }));
      if (shortages.length > 0) throw new InsufficientStockError(shortages);

      const totalNgn = pairs.reduce(
        (sum, { item, product }) =>
          sum + (item.unitPriceNgn ?? product.unit_price_ngn) * item.qty,
        0,
      );

      const sale = await client.query(
        `INSERT INTO ${this.t("sales")} (merchant_id, payment_type, total_ngn, debtor_name, created_at)
         VALUES ($1,$2,$3,$4,$5::timestamptz) RETURNING id`,
        [merchantId, input.paymentType, totalNgn, input.debtorName ?? null, createdAt],
      );
      const saleId = sale.rows[0].id;

      const crossed: string[] = [];
      for (const { item, product } of pairs) {
        const price = item.unitPriceNgn ?? product.unit_price_ngn;
        await client.query(
          `INSERT INTO ${this.t("sale_items")} (sale_id, product_id, qty, unit_price_ngn, line_total_ngn)
           VALUES ($1,$2,$3,$4,$5)`,
          [saleId, product.id, item.qty, price, price * item.qty],
        );
        await client.query(
          `UPDATE ${this.t("products")} SET stock_qty = stock_qty - $2, updated_at = now()
           WHERE merchant_id = $3 AND id = $1`,
          [product.id, item.qty, merchantId],
        );
      }

      // Crossings AFTER decrement, before flags are set (mirrors SQLite).
      const after = await client.query(
        `SELECT sku_code FROM ${this.t("products")}
         WHERE merchant_id = $1 AND stock_qty <= reorder_threshold AND low_stock_alerted = FALSE
         ORDER BY sku_code`,
        [merchantId],
      );
      for (const row of after.rows) crossed.push(row.sku_code);

      if (input.paymentType === "CREDIT") {
        const dueDate = input.creditDueDate ?? addDays(createdAt.slice(0, 10), 7);
        await this.upsertOpenCreditTx(client, merchantId, input.debtorName!, null, totalNgn, dueDate, createdAt);
      }

      await client.query("COMMIT");
      return { saleId, totalNgn, lowStockCrossed: crossed };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /** Adds to the debtor's OPEN entry or creates one — inside the caller's transaction. */
  private async upsertOpenCreditTx(
    client: PoolClient,
    merchantId: number,
    debtorName: string,
    debtorPhone: string | null,
    amountNgn: number,
    dueDate: string,
    createdAt: string,
    preferredLanguage = "pidgin",
  ): Promise<void> {
    const open = await client.query(
      `SELECT id FROM ${this.t("credit_ledger")}
       WHERE merchant_id=$1 AND debtor_name=$2 AND status='OPEN'
       ORDER BY id DESC LIMIT 1 FOR UPDATE`,
      [merchantId, debtorName],
    );
    if (open.rows.length > 0) {
      await client.query(
        `UPDATE ${this.t("credit_ledger")}
         SET amount_ngn = amount_ngn + $1, due_date = $2::date WHERE id = $3`,
        [amountNgn, dueDate, open.rows[0].id],
      );
    } else {
      await client.query(
        `INSERT INTO ${this.t("credit_ledger")}
         (merchant_id, debtor_name, debtor_phone, amount_ngn, due_date, preferred_language, status, created_at)
         VALUES ($1,$2,$3,$4,$5::date,$6,'OPEN',$7::timestamptz)`,
        [merchantId, debtorName, debtorPhone, amountNgn, dueDate, preferredLanguage, createdAt],
      );
    }
  }

  async listSales(merchantId: number, fromDate: string, toDate: string): Promise<Sale[]> {
    const saleRows = await this.all(
      `SELECT * FROM ${this.t("sales")}
       WHERE merchant_id=$1 AND (created_at AT TIME ZONE 'UTC')::date BETWEEN $2::date AND $3::date
       ORDER BY id`,
      [merchantId, fromDate, toDate],
    );
    if (saleRows.length === 0) return [];
    const itemRows = await this.all(
      `SELECT si.*, p.sku_code, p.name FROM ${this.t("sale_items")} si
       JOIN ${this.t("products")} p ON p.id = si.product_id
       WHERE si.sale_id = ANY($1) ORDER BY si.id`,
      [saleRows.map((s: any) => s.id)],
    );
    const bySale = new Map<number, any[]>();
    for (const i of itemRows) {
      const list = bySale.get(i.sale_id) ?? [];
      list.push(i);
      bySale.set(i.sale_id, list);
    }
    return saleRows.map((s: any) => ({
      id: s.id,
      paymentType: s.payment_type as "CASH" | "CREDIT",
      totalNgn: s.total_ngn,
      debtorName: s.debtor_name,
      createdAt: iso(s.created_at) ?? "",
      items: (bySale.get(s.id) ?? []).map((i: any) => ({
        productId: i.product_id,
        skuCode: i.sku_code,
        name: i.name,
        qty: i.qty,
        unitPriceNgn: i.unit_price_ngn,
        lineTotalNgn: i.line_total_ngn,
      })),
    }));
  }

  // ---- expenses (scoped by merchantId) -----------------------------------

  async addExpense(input: { merchantId: number; description: string; amountNgn: number; createdAt?: string }): Promise<number> {
    if (input.amountNgn <= 0) throw new Error("Expense amount must be positive");
    const row = await this.one(
      `INSERT INTO ${this.t("expenses")} (merchant_id, description, amount_ngn, created_at)
       VALUES ($1,$2,$3,$4::timestamptz) RETURNING id`,
      [input.merchantId, input.description, input.amountNgn, toInstant(input.createdAt ?? new Date().toISOString())],
    );
    return row.id;
  }

  async listExpenses(merchantId: number, fromDate: string, toDate: string): Promise<Expense[]> {
    const rows = await this.all(
      `SELECT * FROM ${this.t("expenses")}
       WHERE merchant_id=$1 AND (created_at AT TIME ZONE 'UTC')::date BETWEEN $2::date AND $3::date
       ORDER BY id`,
      [merchantId, fromDate, toDate],
    );
    return rows.map((r: any) => ({
      id: r.id,
      description: r.description,
      amountNgn: r.amount_ngn,
      createdAt: iso(r.created_at) ?? "",
    }));
  }

  // ---- credit (scoped by merchantId) -------------------------------------

  async addCredit(input: CreditInput): Promise<CreditEntry> {
    if (input.amountNgn <= 0) throw new Error("Credit amount must be positive");
    const { merchantId } = input;
    const createdAt = toInstant(input.createdAt ?? new Date().toISOString());
    const lang = input.preferredLanguage ?? "pidgin";
    const open = await this.one(
      `SELECT id FROM ${this.t("credit_ledger")}
       WHERE merchant_id=$1 AND debtor_name=$2 AND status='OPEN' ORDER BY id DESC LIMIT 1`,
      [merchantId, input.debtorName],
    );
    if (open) {
      await this.run(
        `UPDATE ${this.t("credit_ledger")}
         SET amount_ngn = amount_ngn + $1, due_date = $2::date, preferred_language = $3,
             debtor_phone = COALESCE($4, debtor_phone)
         WHERE id = $5`,
        [input.amountNgn, input.dueDate, lang, input.debtorPhone ?? null, open.id],
      );
    } else {
      await this.run(
        `INSERT INTO ${this.t("credit_ledger")}
         (merchant_id, debtor_name, debtor_phone, amount_ngn, due_date, preferred_language, status, created_at)
         VALUES ($1,$2,$3,$4,$5::date,$6,'OPEN',$7::timestamptz)`,
        [merchantId, input.debtorName, input.debtorPhone ?? null, input.amountNgn, input.dueDate, lang, createdAt],
      );
    }
    const row = await this.one(
      `SELECT * FROM ${this.t("credit_ledger")}
       WHERE merchant_id=$1 AND debtor_name=$2 AND status='OPEN' ORDER BY id DESC LIMIT 1`,
      [merchantId, input.debtorName],
    );
    return this.toCredit(row);
  }

  async settleCredit(merchantId: number, opts: { id?: number; debtorName?: string }): Promise<number> {
    const where =
      opts.id !== undefined
        ? "merchant_id=$1 AND id=$2"
        : opts.debtorName !== undefined
          ? "merchant_id=$1 AND debtor_name=$2"
          : null;
    if (!where) throw new Error("settleCredit requires id or debtorName");
    return this.run(
      `UPDATE ${this.t("credit_ledger")} SET status='SETTLED', settled_at=now()
       WHERE ${where} AND status='OPEN'`,
      [merchantId, opts.id ?? opts.debtorName],
    );
  }

  async listOpenCredit(merchantId: number): Promise<CreditEntry[]> {
    const rows = await this.all(
      `SELECT * FROM ${this.t("credit_ledger")}
       WHERE merchant_id=$1 AND status='OPEN' ORDER BY due_date`,
      [merchantId],
    );
    return rows.map((r) => this.toCredit(r));
  }

  async getCreditDueOn(merchantId: number, dateStr: string): Promise<CreditEntry[]> {
    const rows = await this.all(
      `SELECT * FROM ${this.t("credit_ledger")}
       WHERE merchant_id=$1 AND status='OPEN' AND due_date=$2::date ORDER BY due_date`,
      [merchantId, dateStr],
    );
    return rows.map((r) => this.toCredit(r));
  }

  // ---- sessions ----------------------------------------------------------

  async getSession(phoneNumber: string): Promise<ChatSession | null> {
    const row = await this.one(
      `SELECT * FROM ${this.t("chat_sessions")} WHERE phone_number = $1`,
      [phoneNumber],
    );
    if (!row) return null;
    return {
      phoneNumber: row.phone_number,
      currentStep: row.current_step,
      draftPayload: safeJson(row.draft_payload ?? "{}"),
    };
  }

  async saveSession(phoneNumber: string, currentStep: string, draftPayload: unknown): Promise<void> {
    await this.run(
      `INSERT INTO ${this.t("chat_sessions")} (phone_number, current_step, draft_payload, updated_at)
       VALUES ($1,$2,$3,now())
       ON CONFLICT (phone_number) DO UPDATE SET
         current_step = EXCLUDED.current_step,
         draft_payload = EXCLUDED.draft_payload,
         updated_at = now()`,
      [phoneNumber, currentStep, JSON.stringify(draftPayload ?? {})],
    );
  }

  async hasSessionActivitySince(phoneNumber: string, sinceIso: string): Promise<boolean> {
    const row = await this.one(
      `SELECT 1 AS x FROM ${this.t("chat_sessions")}
       WHERE phone_number = $1 AND updated_at >= $2::timestamptz`,
      [phoneNumber, sinceIso],
    );
    return row !== null;
  }

  // ---- idempotency -------------------------------------------------------

  async markProcessed(messageId: string): Promise<void> {
    await this.run(
      `INSERT INTO ${this.t("processed_messages")} (message_id) VALUES ($1) ON CONFLICT (message_id) DO NOTHING`,
      [messageId],
    );
  }

  async isProcessed(messageId: string): Promise<boolean> {
    const row = await this.one(
      `SELECT 1 AS x FROM ${this.t("processed_messages")} WHERE message_id = $1`,
      [messageId],
    );
    return row !== null;
  }

  // ---- reporting (scoped by merchantId) ----------------------------------

  async dailyAggregates(merchantId: number, dateStr: string): Promise<DailyAggregates> {
    const sales = await this.one(
      `SELECT COUNT(*) AS c, COALESCE(SUM(total_ngn), 0) AS revenue
       FROM ${this.t("sales")}
       WHERE merchant_id=$1 AND (created_at AT TIME ZONE 'UTC')::date = $2::date`,
      [merchantId, dateStr],
    );
    const expenses = await this.one(
      `SELECT COALESCE(SUM(amount_ngn), 0) AS total
       FROM ${this.t("expenses")}
       WHERE merchant_id=$1 AND (created_at AT TIME ZONE 'UTC')::date = $2::date`,
      [merchantId, dateStr],
    );
    const topItems = await this.all(
      `SELECT p.sku_code, p.name, SUM(si.qty) AS qty, SUM(si.line_total_ngn) AS revenue_ngn
       FROM ${this.t("sale_items")} si
       JOIN ${this.t("sales")} s ON s.id = si.sale_id
       JOIN ${this.t("products")} p ON p.id = si.product_id
       WHERE s.merchant_id=$1 AND (s.created_at AT TIME ZONE 'UTC')::date = $2::date
       GROUP BY p.sku_code, p.name
       ORDER BY revenue_ngn DESC, qty DESC
       LIMIT 3`,
      [merchantId, dateStr],
    );
    const lowStock = await this.all(
      `SELECT sku_code, name, stock_qty, reorder_threshold
       FROM ${this.t("products")}
       WHERE merchant_id=$1 AND stock_qty <= reorder_threshold ORDER BY sku_code`,
      [merchantId],
    );
    const openCredit = await this.one(
      `SELECT COALESCE(SUM(amount_ngn), 0) AS total
       FROM ${this.t("credit_ledger")}
       WHERE merchant_id=$1 AND status='OPEN'`,
      [merchantId],
    );
    const revenueNgn = Number(sales.revenue);
    const expensesNgn = Number(expenses.total);
    return {
      date: dateStr,
      salesCount: Number(sales.c),
      revenueNgn,
      expensesNgn,
      profitNgn: revenueNgn - expensesNgn,
      topItems: topItems.map((r: any) => ({
        skuCode: r.sku_code,
        name: r.name,
        qty: Number(r.qty),
        revenueNgn: Number(r.revenue_ngn),
      })),
      lowStock: lowStock.map((r: any) => ({
        skuCode: r.sku_code,
        name: r.name,
        stockQty: r.stock_qty,
        reorderThreshold: r.reorder_threshold,
      })),
      openCreditNgn: Number(openCredit.total),
    };
  }
}

function parseAliases(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}
