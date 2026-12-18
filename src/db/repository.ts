import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";

/**
 * StoreRepository — dialect-neutral, async persistence contract.
 * SQLite-specific SQL lives only in SqliteRepository; the Postgres
 * implementation (SupabasePostgresRepository in postgresRepository.ts)
 * satisfies the same interface (Requirement 7.1 dual-mode parity).
 *
 * Multi-tenant (Requirement 12.1): every data query is scoped by merchantId.
 * getMerchant() (no-arg) returns the first merchant and is kept only for
 * legacy/convenience callers.
 */

export interface Merchant {
  id: number;
  name: string;
  shopName: string;
  location: string;
  phoneNumber: string;
  closingTime: string;
  defaultReorderThreshold?: number;
}

export interface Product {
  id: number;
  merchantId: number;
  skuCode: string;
  name: string;
  category: string;
  aliases: string[];
  unit: string;
  unitPriceNgn: number;
  stockQty: number;
  reorderThreshold: number;
  lowStockAlerted: boolean;
}

export interface ProductUpsert {
  skuCode: string;
  name: string;
  category?: string;
  aliases?: string[];
  unit: string;
  unitPriceNgn?: number;
  /** Applied to existing stock when positive (restock) or starting stock on insert. */
  stockDelta?: number;
  reorderThreshold?: number;
}

export interface SaleItem {
  productId: number;
  skuCode: string;
  name: string;
  qty: number;
  unitPriceNgn: number;
  lineTotalNgn: number;
}

export interface Sale {
  id: number;
  paymentType: "CASH" | "CREDIT";
  totalNgn: number;
  debtorName: string | null;
  createdAt: string;
  items: SaleItem[];
}

export interface SaleItemInput {
  skuCode: string;
  qty: number;
  unitPriceNgn?: number;
}

export interface CommitSaleInput {
  merchantId: number;
  items: SaleItemInput[];
  paymentType: "CASH" | "CREDIT";
  debtorName?: string;
  /** Optional due date for the credit entry; defaults to 7 days after the sale. */
  creditDueDate?: string;
  createdAt?: string;
}

export interface CommitSaleResult {
  saleId: number;
  totalNgn: number;
  /** SKU codes that crossed their reorder threshold in this sale and have not been alerted yet. */
  lowStockCrossed: string[];
}

export interface Expense {
  id: number;
  description: string;
  amountNgn: number;
  createdAt: string;
}

export interface CreditEntry {
  id: number;
  debtorName: string;
  debtorPhone: string | null;
  amountNgn: number;
  dueDate: string;
  preferredLanguage: string;
  status: "OPEN" | "SETTLED";
  createdAt: string;
  settledAt: string | null;
}

export interface CreditInput {
  merchantId: number;
  debtorName: string;
  debtorPhone?: string;
  amountNgn: number;
  dueDate: string;
  preferredLanguage?: string;
  createdAt?: string;
}

export interface ChatSession {
  phoneNumber: string;
  currentStep: string;
  draftPayload: unknown;
}

export interface TopItem {
  skuCode: string;
  name: string;
  qty: number;
  revenueNgn: number;
}

export interface DailyAggregates {
  date: string;
  salesCount: number;
  revenueNgn: number;
  expensesNgn: number;
  profitNgn: number;
  topItems: TopItem[];
  lowStock: { skuCode: string; name: string; stockQty: number; reorderThreshold: number }[];
  openCreditNgn: number;
}

export class InsufficientStockError extends Error {
  readonly shortages: { skuCode: string; requested: number; available: number }[];

  constructor(shortages: { skuCode: string; requested: number; available: number }[]) {
    super(
      `Insufficient stock: ${shortages
        .map((s) => `${s.skuCode} (want ${s.requested}, have ${s.available})`)
        .join("; ")}`,
    );
    this.name = "InsufficientStockError";
    this.shortages = shortages;
  }
}

export interface StoreRepository {
  // merchant — multi-tenant
  /** Look up a merchant by normalised phone number. */
  getMerchantByPhone(phone: string): Promise<Merchant | null>;
  /** Create a new merchant row. */
  createMerchant(input: { name: string; shopName: string; location: string; phoneNumber: string; closingTime?: string; defaultReorderThreshold?: number }): Promise<Merchant>;
  /** Admin/debug: list all merchants. */
  listMerchants(): Promise<Merchant[]>;
  /** Updates a merchant's global default reorder threshold (extended onboarding). */
  updateMerchantDefaultThreshold(merchantId: number, threshold: number): Promise<void>;
  /** Merchants who have a chat_session row updated today (WAT). Used by daily brief cron. */
  listMerchantsActiveToday(): Promise<Merchant[]>;

  // --- legacy / convenience (kept for backward-compat; returns first merchant) ---
  getMerchant(): Promise<Merchant | null>;
  ensureMerchant(input: Omit<Merchant, "id">): Promise<Merchant>;

  // products (all scoped by merchantId)
  listProducts(merchantId: number): Promise<Product[]>;
  getProductBySku(merchantId: number, skuCode: string): Promise<Product | null>;
  upsertProduct(merchantId: number, input: ProductUpsert): Promise<Product>;
  adjustStock(merchantId: number, skuCode: string, delta: number): Promise<Product>;
  listLowStock(merchantId: number): Promise<Product[]>;
  markLowStockAlerted(merchantId: number, skuCodes: string[]): Promise<void>;

  // sales (scoped by merchantId)
  commitSale(input: CommitSaleInput): Promise<CommitSaleResult>;
  listSales(merchantId: number, fromDate: string, toDate: string): Promise<Sale[]>;

  // expenses (scoped by merchantId)
  addExpense(input: { merchantId: number; description: string; amountNgn: number; createdAt?: string }): Promise<number>;
  listExpenses(merchantId: number, fromDate: string, toDate: string): Promise<Expense[]>;

  // credit (scoped by merchantId)
  addCredit(input: CreditInput): Promise<CreditEntry>;
  settleCredit(merchantId: number, opts: { id?: number; debtorName?: string }): Promise<number>;
  listOpenCredit(merchantId: number): Promise<CreditEntry[]>;
  getCreditDueOn(merchantId: number, dateStr: string): Promise<CreditEntry[]>;

  // sessions (keyed by phone — implicitly per-merchant)
  getSession(phoneNumber: string): Promise<ChatSession | null>;
  saveSession(phoneNumber: string, currentStep: string, draftPayload: unknown): Promise<void>;
  /** True when the chat session row was updated at/after the given ISO instant. */
  hasSessionActivitySince(phoneNumber: string, sinceIso: string): Promise<boolean>;

  // idempotency
  markProcessed(messageId: string): Promise<void>;
  isProcessed(messageId: string): Promise<boolean>;

  // reporting (scoped by merchantId)
  dailyAggregates(merchantId: number, dateStr: string): Promise<DailyAggregates>;
}

const DDL = `
CREATE TABLE IF NOT EXISTS merchants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  shop_name TEXT NOT NULL,
  location TEXT NOT NULL,
  phone_number TEXT UNIQUE NOT NULL,
  closing_time TEXT NOT NULL DEFAULT '19:30',
  default_reorder_threshold INTEGER NOT NULL DEFAULT 5
);

CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  merchant_id INTEGER NOT NULL REFERENCES merchants(id),
  sku_code TEXT NOT NULL,
  name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'Grains & Staples',
  aliases TEXT NOT NULL DEFAULT '[]',
  unit TEXT NOT NULL,
  unit_price_ngn INTEGER NOT NULL,
  stock_qty INTEGER NOT NULL DEFAULT 0,
  reorder_threshold INTEGER NOT NULL DEFAULT 5,
  low_stock_alerted INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(merchant_id, sku_code)
);

CREATE TABLE IF NOT EXISTS sales (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  merchant_id INTEGER NOT NULL REFERENCES merchants(id),
  payment_type TEXT NOT NULL CHECK (payment_type IN ('CASH','CREDIT')),
  total_ngn INTEGER NOT NULL,
  debtor_name TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sale_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sale_id INTEGER NOT NULL REFERENCES sales(id),
  product_id INTEGER NOT NULL REFERENCES products(id),
  qty INTEGER NOT NULL,
  unit_price_ngn INTEGER NOT NULL,
  line_total_ngn INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS expenses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  merchant_id INTEGER NOT NULL REFERENCES merchants(id),
  description TEXT NOT NULL,
  amount_ngn INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS credit_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  merchant_id INTEGER NOT NULL REFERENCES merchants(id),
  debtor_name TEXT NOT NULL,
  debtor_phone TEXT,
  amount_ngn INTEGER NOT NULL,
  due_date TEXT NOT NULL,
  preferred_language TEXT NOT NULL DEFAULT 'pidgin',
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','SETTLED')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  settled_at TEXT
);

CREATE TABLE IF NOT EXISTS chat_sessions (
  phone_number TEXT PRIMARY KEY,
  current_step TEXT NOT NULL DEFAULT 'IDLE',
  draft_payload TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS processed_messages (
  message_id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`;

function addDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** YYYY-MM-DD in West Africa Time (UTC+1). */
function watToday(): string {
  return new Date(Date.now() + 60 * 60 * 1000).toISOString().slice(0, 10);
}

export class SqliteRepository implements StoreRepository {
  private readonly db: DatabaseType;

  constructor(source: DatabaseType | ":memory:" | (string & {})) {
    this.db =
      typeof source === "string" ? new Database(source) : (source as DatabaseType);
    this.db.pragma("foreign_keys = ON");
    this.db.exec(DDL);
    this.ensureLegacyColumns();
  }

  /**
   * Migration safety for databases created before the extended onboarding
   * columns existed: SQLite has no `ADD COLUMN IF NOT EXISTS`, so check
   * table_info and ALTER TABLE ADD COLUMN only when the column is missing.
   */
  private ensureLegacyColumns(): void {
    const addIfMissing = (table: string, column: string, ddl: string): void => {
      const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as any[];
      if (!cols.some((c) => c.name === column)) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
      }
    };
    addIfMissing("merchants", "closing_time", "closing_time TEXT NOT NULL DEFAULT '19:30'");
    addIfMissing("merchants", "default_reorder_threshold", "default_reorder_threshold INTEGER NOT NULL DEFAULT 5");
    addIfMissing("credit_ledger", "debtor_phone", "debtor_phone TEXT");
    addIfMissing("products", "reorder_threshold", "reorder_threshold INTEGER NOT NULL DEFAULT 5");
    addIfMissing("products", "low_stock_alerted", "low_stock_alerted INTEGER NOT NULL DEFAULT 0");
  }

  /** Exposed for seed/close lifecycle. */
  get database(): DatabaseType {
    return this.db;
  }

  close(): void {
    this.db.close();
  }

  // ---- merchant -----------------------------------------------------------

  async getMerchantByPhone(phone: string): Promise<Merchant | null> {
    // Normalise: strip non-digits then compare with and without leading +
    const norm = normalizePhone(phone);
    const row = this.db
      .prepare("SELECT * FROM merchants WHERE replace(replace(phone_number, '+', ''), ' ', '') = ? OR phone_number = ?")
      .get(norm.replace("+", ""), norm) as any;
    return row ? this.toMerchant(row) : null;
  }

  async createMerchant(input: { name: string; shopName: string; location: string; phoneNumber: string; closingTime?: string; defaultReorderThreshold?: number }): Promise<Merchant> {
    const threshold = input.defaultReorderThreshold ?? 5;
    const info = this.db
      .prepare(
        "INSERT INTO merchants (name, shop_name, location, phone_number, closing_time, default_reorder_threshold) VALUES (?,?,?,?,?,?)",
      )
      .run(input.name, input.shopName, input.location, input.phoneNumber, input.closingTime ?? "19:30", threshold);
    return {
      id: Number(info.lastInsertRowid),
      name: input.name,
      shopName: input.shopName,
      location: input.location,
      phoneNumber: input.phoneNumber,
      closingTime: input.closingTime ?? "19:30",
      defaultReorderThreshold: threshold,
    };
  }

  async listMerchants(): Promise<Merchant[]> {
    const rows = this.db.prepare("SELECT * FROM merchants ORDER BY id").all() as any[];
    return rows.map((r) => this.toMerchant(r));
  }

  async updateMerchantDefaultThreshold(merchantId: number, threshold: number): Promise<void> {
    this.db
      .prepare("UPDATE merchants SET default_reorder_threshold=? WHERE id=?")
      .run(Math.max(1, Math.round(threshold)), merchantId);
  }

  async listMerchantsActiveToday(): Promise<Merchant[]> {
    const today = watToday();
    const sinceIso = `${today}T00:00:00+01:00`;
    // Convert to UTC equivalent for comparison
    const sinceUtc = new Date(sinceIso).toISOString().split(".")[0].replace("T", " ");
    const rows = this.db
      .prepare(
        `SELECT DISTINCT m.* FROM merchants m
         JOIN chat_sessions cs ON cs.phone_number = m.phone_number
         WHERE cs.updated_at >= ?
         ORDER BY m.id`,
      )
      .all(sinceUtc) as any[];
    return rows.map((r) => this.toMerchant(r));
  }

  async getMerchant(): Promise<Merchant | null> {
    const row = this.db
      .prepare("SELECT * FROM merchants ORDER BY id LIMIT 1")
      .get() as any;
    return row ? this.toMerchant(row) : null;
  }

  async ensureMerchant(input: Omit<Merchant, "id">): Promise<Merchant> {
    const existing = await this.getMerchant();
    if (existing) {
      this.db
        .prepare(
          "UPDATE merchants SET name=?, shop_name=?, location=?, phone_number=?, closing_time=?, default_reorder_threshold=? WHERE id=?",
        )
        .run(
          input.name,
          input.shopName,
          input.location,
          input.phoneNumber,
          input.closingTime,
          input.defaultReorderThreshold ?? 5,
          existing.id,
        );
      return { ...input, id: existing.id };
    }
    const info = this.db
      .prepare(
        "INSERT INTO merchants (name, shop_name, location, phone_number, closing_time, default_reorder_threshold) VALUES (?,?,?,?,?,?)",
      )
      .run(input.name, input.shopName, input.location, input.phoneNumber, input.closingTime, input.defaultReorderThreshold ?? 5);
    return { ...input, id: Number(info.lastInsertRowid) };
  }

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

  // ---- products ----------------------------------------------------------

  async listProducts(merchantId: number): Promise<Product[]> {
    const rows = this.db.prepare("SELECT * FROM products WHERE merchant_id = ? ORDER BY name").all(merchantId) as any[];
    return rows.map((r) => this.toProduct(r));
  }

  async getProductBySku(merchantId: number, skuCode: string): Promise<Product | null> {
    const row = this.db
      .prepare("SELECT * FROM products WHERE merchant_id = ? AND sku_code = ?")
      .get(merchantId, skuCode) as any;
    return row ? this.toProduct(row) : null;
  }

  async upsertProduct(merchantId: number, input: ProductUpsert): Promise<Product> {
    const existing = await this.getProductBySku(merchantId, input.skuCode);
    if (!existing) {
      const stock = input.stockDelta ?? 0;
      this.db
        .prepare(
          `INSERT INTO products
           (merchant_id, sku_code, name, category, aliases, unit, unit_price_ngn, stock_qty, reorder_threshold, low_stock_alerted)
           VALUES (?,?,?,?,?,?,?,?,?,0)`,
        )
        .run(
          merchantId,
          input.skuCode,
          input.name,
          input.category ?? "Grains & Staples",
          JSON.stringify(input.aliases ?? []),
          input.unit,
          input.unitPriceNgn ?? 0,
          stock,
          input.reorderThreshold ?? 5,
        );
    } else {
      const newStock = existing.stockQty + (input.stockDelta ?? 0);
      const alerted = (input.stockDelta ?? 0) > 0 ? 0 : existing.lowStockAlerted;
      this.db
        .prepare(
          `UPDATE products SET name=?, category=?, aliases=?, unit=?, unit_price_ngn=?,
           stock_qty=?, reorder_threshold=?, low_stock_alerted=?, updated_at=datetime('now')
           WHERE merchant_id=? AND id=?`,
        )
        .run(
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
        );
    }
    return (await this.getProductBySku(merchantId, input.skuCode))!;
  }

  async adjustStock(merchantId: number, skuCode: string, delta: number): Promise<Product> {
    const product = await this.getProductBySku(merchantId, skuCode);
    if (!product) throw new Error(`Unknown SKU: ${skuCode}`);
    // Positive delta is a restock: reset the once-per-crossing alert flag.
    const alerted = delta > 0 ? 0 : product.lowStockAlerted;
    this.db
      .prepare(
        "UPDATE products SET stock_qty=?, low_stock_alerted=?, updated_at=datetime('now') WHERE merchant_id=? AND id=?",
      )
      .run(product.stockQty + delta, alerted ? 1 : 0, merchantId, product.id);
    return (await this.getProductBySku(merchantId, skuCode))!;
  }

  async listLowStock(merchantId: number): Promise<Product[]> {
    const rows = this.db
      .prepare("SELECT * FROM products WHERE merchant_id = ? AND stock_qty <= reorder_threshold ORDER BY sku_code")
      .all(merchantId) as any[];
    return rows.map((r) => this.toProduct(r));
  }

  async markLowStockAlerted(merchantId: number, skuCodes: string[]): Promise<void> {
    if (skuCodes.length === 0) return;
    const stmt = this.db.prepare(
      "UPDATE products SET low_stock_alerted=1, updated_at=datetime('now') WHERE merchant_id=? AND sku_code=?",
    );
    const tx = this.db.transaction((codes: string[]) => {
      for (const c of codes) stmt.run(merchantId, c);
    });
    tx(skuCodes);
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

  // ---- sales -------------------------------------------------------------

  async commitSale(input: CommitSaleInput): Promise<CommitSaleResult> {
    if (input.items.length === 0) throw new Error("Sale must contain at least one item");
    if (input.items.some((i) => i.qty <= 0)) throw new Error("Item quantities must be positive");
    if (input.paymentType === "CREDIT" && !input.debtorName) {
      throw new Error("Credit sale requires a debtor name");
    }

    const { merchantId } = input;
    const createdAt = input.createdAt ?? new Date().toISOString();
    // Load products (outside the transaction; nothing else can change between).
    const products: { item: SaleItemInput; product: Product }[] = [];
    for (const item of input.items) {
      const p = await this.getProductBySku(merchantId, item.skuCode);
      if (!p) throw new Error(`Unknown SKU: ${item.skuCode}`);
      products.push({ item, product: p });
    }

    const shortages = products
      .filter(({ item, product }) => item.qty > product.stockQty)
      .map(({ item, product }) => ({
        skuCode: item.skuCode,
        requested: item.qty,
        available: product.stockQty,
      }));
    if (shortages.length > 0) throw new InsufficientStockError(shortages);

    const totalNgn = products.reduce(
      (sum, { item, product }) =>
        sum + (item.unitPriceNgn ?? product.unitPriceNgn) * item.qty,
      0,
    );

    const insertSale = this.db.prepare(
      "INSERT INTO sales (merchant_id, payment_type, total_ngn, debtor_name, created_at) VALUES (?,?,?,?,?)",
    );
    const insertItem = this.db.prepare(
      "INSERT INTO sale_items (sale_id, product_id, qty, unit_price_ngn, line_total_ngn) VALUES (?,?,?,?,?)",
    );
    const decStock = this.db.prepare(
      "UPDATE products SET stock_qty=stock_qty-?, updated_at=datetime('now') WHERE id=?",
    );

    const run = this.db.transaction(() => {
      const saleInfo = insertSale.run(
        merchantId,
        input.paymentType,
        totalNgn,
        input.debtorName ?? null,
        createdAt,
      );
      const saleId = Number(saleInfo.lastInsertRowid);
      for (const { item, product } of products) {
        const price = item.unitPriceNgn ?? product.unitPriceNgn;
        insertItem.run(saleId, product.id, item.qty, price, price * item.qty);
        decStock.run(item.qty, product.id);
      }
      // Collect crossings AFTER decrement, before flags are set.
      const after = this.db
        .prepare(
          "SELECT sku_code FROM products WHERE merchant_id=? AND stock_qty <= reorder_threshold AND low_stock_alerted = 0",
        )
        .all(merchantId) as any[];
      const crossed: string[] = after.map((row) => row.sku_code);

      if (input.paymentType === "CREDIT") {
        const dueDate =
          input.creditDueDate ?? addDays(createdAt.slice(0, 10), 7);
        this.upsertOpenCredit(merchantId, input.debtorName!, null, totalNgn, dueDate, createdAt);
      }
      return { saleId, totalNgn, lowStockCrossed: crossed };
    });

    return run();
  }

  /** Adds to the debtor's OPEN entry or creates one. Runs inside a caller transaction. */
  private upsertOpenCredit(
    merchantId: number,
    debtorName: string,
    debtorPhone: string | null,
    amountNgn: number,
    dueDate: string,
    createdAt: string,
    preferredLanguage = "pidgin",
  ): void {
    const open = this.db
      .prepare("SELECT * FROM credit_ledger WHERE merchant_id=? AND debtor_name=? AND status='OPEN' ORDER BY id DESC LIMIT 1")
      .get(merchantId, debtorName) as any;
    if (open) {
      this.db
        .prepare("UPDATE credit_ledger SET amount_ngn=amount_ngn+?, due_date=? WHERE id=?")
        .run(amountNgn, dueDate, open.id);
    } else {
      this.db
        .prepare(
          `INSERT INTO credit_ledger
           (merchant_id, debtor_name, debtor_phone, amount_ngn, due_date, preferred_language, status, created_at)
           VALUES (?,?,?,?,?,?,'OPEN',?)`,
        )
        .run(merchantId, debtorName, debtorPhone, amountNgn, dueDate, preferredLanguage, createdAt);
    }
  }

  async listSales(merchantId: number, fromDate: string, toDate: string): Promise<Sale[]> {
    const saleRows = this.db
      .prepare(
        "SELECT * FROM sales WHERE merchant_id=? AND date(created_at) BETWEEN ? AND ? ORDER BY id",
      )
      .all(merchantId, fromDate, toDate) as any[];
    if (saleRows.length === 0) return [];
    const itemStmt = this.db.prepare(
      `SELECT si.*, p.sku_code, p.name FROM sale_items si
       JOIN products p ON p.id = si.product_id WHERE si.sale_id = ?`,
    );
    return saleRows.map((s) => ({
      id: s.id,
      paymentType: s.payment_type as "CASH" | "CREDIT",
      totalNgn: s.total_ngn,
      debtorName: s.debtor_name,
      createdAt: s.created_at,
      items: (itemStmt.all(s.id) as any[]).map((i) => ({
        productId: i.product_id,
        skuCode: i.sku_code,
        name: i.name,
        qty: i.qty,
        unitPriceNgn: i.unit_price_ngn,
        lineTotalNgn: i.line_total_ngn,
      })),
    }));
  }

  // ---- expenses ----------------------------------------------------------

  async addExpense(input: { merchantId: number; description: string; amountNgn: number; createdAt?: string }): Promise<number> {
    if (input.amountNgn <= 0) throw new Error("Expense amount must be positive");
    const info = this.db
      .prepare("INSERT INTO expenses (merchant_id, description, amount_ngn, created_at) VALUES (?,?,?,?)")
      .run(input.merchantId, input.description, input.amountNgn, input.createdAt ?? new Date().toISOString());
    return Number(info.lastInsertRowid);
  }

  async listExpenses(merchantId: number, fromDate: string, toDate: string): Promise<Expense[]> {
    const rows = this.db
      .prepare("SELECT * FROM expenses WHERE merchant_id=? AND date(created_at) BETWEEN ? AND ? ORDER BY id")
      .all(merchantId, fromDate, toDate) as any[];
    return rows.map((r) => ({
      id: r.id,
      description: r.description,
      amountNgn: r.amount_ngn,
      createdAt: r.created_at,
    }));
  }

  // ---- credit ------------------------------------------------------------

  async addCredit(input: CreditInput): Promise<CreditEntry> {
    if (input.amountNgn <= 0) throw new Error("Credit amount must be positive");
    const { merchantId } = input;
    const createdAt = input.createdAt ?? new Date().toISOString();
    // Reuse an open entry for the same debtor, like credit sales do.
    const open = this.db
      .prepare("SELECT * FROM credit_ledger WHERE merchant_id=? AND debtor_name=? AND status='OPEN' ORDER BY id DESC LIMIT 1")
      .get(merchantId, input.debtorName) as any;
    if (open) {
      this.db
        .prepare(
          "UPDATE credit_ledger SET amount_ngn=amount_ngn+?, due_date=?, preferred_language=?, debtor_phone=COALESCE(?, debtor_phone) WHERE id=?",
        )
        .run(
          input.amountNgn,
          input.dueDate,
          input.preferredLanguage ?? "pidgin",
          input.debtorPhone ?? null,
          open.id,
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO credit_ledger
           (merchant_id, debtor_name, debtor_phone, amount_ngn, due_date, preferred_language, status, created_at)
           VALUES (?,?,?,?,?,?,'OPEN',?)`,
        )
        .run(
          merchantId,
          input.debtorName,
          input.debtorPhone ?? null,
          input.amountNgn,
          input.dueDate,
          input.preferredLanguage ?? "pidgin",
          createdAt,
        );
    }
    const row = this.db
      .prepare("SELECT * FROM credit_ledger WHERE merchant_id=? AND debtor_name=? AND status='OPEN' ORDER BY id DESC LIMIT 1")
      .get(merchantId, input.debtorName) as any;
    return this.toCredit(row);
  }

  async settleCredit(merchantId: number, opts: { id?: number; debtorName?: string }): Promise<number> {
    const where =
      opts.id !== undefined
        ? "merchant_id=? AND id=?"
        : opts.debtorName !== undefined
          ? "merchant_id=? AND debtor_name=?"
          : null;
    if (!where) throw new Error("settleCredit requires id or debtorName");
    const info = this.db
      .prepare(
        `UPDATE credit_ledger SET status='SETTLED', settled_at=datetime('now') WHERE ${where} AND status='OPEN'`,
      )
      .run(merchantId, opts.id ?? opts.debtorName);
    return Number(info.changes);
  }

  async listOpenCredit(merchantId: number): Promise<CreditEntry[]> {
    const rows = this.db
      .prepare("SELECT * FROM credit_ledger WHERE merchant_id=? AND status='OPEN' ORDER BY due_date")
      .all(merchantId) as any[];
    return rows.map((r) => this.toCredit(r));
  }

  async getCreditDueOn(merchantId: number, dateStr: string): Promise<CreditEntry[]> {
    const rows = this.db
      .prepare("SELECT * FROM credit_ledger WHERE merchant_id=? AND status='OPEN' AND due_date = ? ORDER BY due_date")
      .all(merchantId, dateStr) as any[];
    return rows.map((r) => this.toCredit(r));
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
      createdAt: r.created_at,
      settledAt: r.settled_at,
    };
  }

  // ---- sessions ----------------------------------------------------------

  async getSession(phoneNumber: string): Promise<ChatSession | null> {
    const row = this.db
      .prepare("SELECT * FROM chat_sessions WHERE phone_number = ?")
      .get(phoneNumber) as any;
    if (!row) return null;
    return {
      phoneNumber: row.phone_number,
      currentStep: row.current_step,
      draftPayload: JSON.parse(row.draft_payload ?? "{}"),
    };
  }

  async saveSession(phoneNumber: string, currentStep: string, draftPayload: unknown): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO chat_sessions (phone_number, current_step, draft_payload, updated_at)
         VALUES (?,?,?,datetime('now'))
         ON CONFLICT(phone_number) DO UPDATE SET
           current_step=excluded.current_step,
           draft_payload=excluded.draft_payload,
           updated_at=excluded.updated_at`,
      )
      .run(phoneNumber, currentStep, JSON.stringify(draftPayload ?? {}));
  }

  async hasSessionActivitySince(phoneNumber: string, sinceIso: string): Promise<boolean> {
    // Normalize the ISO instant (strip millis / Z, space separator) so the
    // text comparison against SQLite's `YYYY-MM-DD HH:MM:SS` is correct.
    const since = sinceIso.split(".")[0].replace("T", " ").replace(/Z$/, "");
    const row = this.db
      .prepare(
        "SELECT 1 AS x FROM chat_sessions WHERE phone_number = ? AND updated_at >= ?",
      )
      .get(phoneNumber, since) as any;
    return row !== undefined;
  }

  // ---- idempotency -------------------------------------------------------

  async markProcessed(messageId: string): Promise<void> {
    this.db
      .prepare("INSERT OR IGNORE INTO processed_messages (message_id) VALUES (?)")
      .run(messageId);
  }

  async isProcessed(messageId: string): Promise<boolean> {
    const row = this.db
      .prepare("SELECT 1 AS x FROM processed_messages WHERE message_id = ?")
      .get(messageId) as any;
    return row !== undefined;
  }

  // ---- reporting ---------------------------------------------------------

  async dailyAggregates(merchantId: number, dateStr: string): Promise<DailyAggregates> {
    const sales = this.db
      .prepare(
        "SELECT COUNT(*) AS c, COALESCE(SUM(total_ngn), 0) AS revenue FROM sales WHERE merchant_id=? AND date(created_at) = ?",
      )
      .get(merchantId, dateStr) as any;
    const expenses = this.db
      .prepare("SELECT COALESCE(SUM(amount_ngn), 0) AS total FROM expenses WHERE merchant_id=? AND date(created_at) = ?")
      .get(merchantId, dateStr) as any;
    const topItems = (
      this.db
        .prepare(
          `SELECT p.sku_code, p.name, SUM(si.qty) AS qty, SUM(si.line_total_ngn) AS revenue_ngn
           FROM sale_items si
           JOIN sales s ON s.id = si.sale_id
           JOIN products p ON p.id = si.product_id
           WHERE s.merchant_id=? AND date(s.created_at) = ?
           GROUP BY p.sku_code, p.name
           ORDER BY revenue_ngn DESC, qty DESC
           LIMIT 3`,
        )
        .all(merchantId, dateStr) as any[]
    ).map((r) => ({
      skuCode: r.sku_code,
      name: r.name,
      qty: r.qty,
      revenueNgn: r.revenue_ngn,
    }));
    const lowStock = (
      this.db
        .prepare(
          "SELECT sku_code, name, stock_qty, reorder_threshold FROM products WHERE merchant_id=? AND stock_qty <= reorder_threshold ORDER BY sku_code",
        )
        .all(merchantId) as any[]
    ).map((r) => ({
      skuCode: r.sku_code,
      name: r.name,
      stockQty: r.stock_qty,
      reorderThreshold: r.reorder_threshold,
    }));
    const openCredit = this.db
      .prepare("SELECT COALESCE(SUM(amount_ngn), 0) AS total FROM credit_ledger WHERE merchant_id=? AND status='OPEN'")
      .get(merchantId) as any;
    const revenueNgn = sales.revenue as number;
    const expensesNgn = expenses.total as number;
    return {
      date: dateStr,
      salesCount: sales.c as number,
      revenueNgn,
      expensesNgn,
      profitNgn: revenueNgn - expensesNgn,
      topItems,
      lowStock,
      openCreditNgn: openCredit.total as number,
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

/** Normalize a phone number to E.164 format for comparison (strip spaces, ensure +). */
function normalizePhone(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  return `+${digits}`;
}
