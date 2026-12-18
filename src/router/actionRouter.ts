import { makeOutbound, type OutboundMessage } from "../types.js";
import {
  createSalesService,
  SaleRejectedError,
} from "../services/salesService.js";
import { createBriefService } from "../services/briefService.js";
import { createCreditService } from "../services/creditService.js";
import { seedStarterCatalogue } from "../db/seed.js";
import type {
  ChatSession,
  CommitSaleInput,
  CreditEntry,
  Product,
  StoreRepository,
} from "../db/repository.js";

/**
 * Deterministic action router (Requirements 2.1–2.3, 12.1).
 * Button / list taps dispatch by action ID with zero LLM calls.
 * Free text is routed to step handlers while a guided flow is active;
 * only IDLE text reaches the injected onFreeText hook (Gemini, Task 8).
 *
 * Multi-tenant: handle() accepts { phone, merchantId } context.
 * When merchantId is null, the onboarding flow runs instead of the main menu.
 */

// ---------------------------------------------------------------------------
// Ports (services plug in later — Tasks 5/6/7)
// ---------------------------------------------------------------------------

export interface SalePortResult {
  saleId: number;
  totalNgn: number;
  /** Ready-to-forward low-stock restock drafts (empty when nothing crossed). */
  lowStockAlerts: string[];
}

export interface SalePort {
  /** Atomic sale commit (salesService in Task 5) with low-stock drafts. */
  commit(input: CommitSaleInput): Promise<SalePortResult>;
}

export interface ExpensePort {
  add(input: { merchantId: number; description: string; amountNgn: number }): Promise<number>;
}

export interface CreditPort {
  /** Returns the forwardable reminder text in the debtor's language. */
  remind(entry: CreditEntry): string;
}

export interface TallyPort {
  /** Renders the daily brief text for a date (defaults to today, WAT). */
  render(dateStr?: string): Promise<string>;
}

export type FreeTextHandler = (
  text: string,
  session: ChatSession,
) => OutboundMessage | Promise<OutboundMessage>;

// ---------------------------------------------------------------------------
// Steps & drafts
// ---------------------------------------------------------------------------

export type StepId =
  | "IDLE"
  | "STEP_SALE_ITEMS"
  | "STEP_SALE_PAYMENT"
  | "STEP_SALE_DEBTOR"
  | "STEP_SALE_CONFIRM"
  | "STEP_CREDIT_NAME"
  | "STEP_CREDIT_PHONE"
  | "STEP_CREDIT_AMOUNT"
  | "STEP_CREDIT_DUE"
  | "STEP_CREDIT_LANG"
  | "STEP_EXPENSE_DESC"
  | "STEP_EXPENSE_AMOUNT"
  | "STEP_EXPENSE_CONFIRM"
  /** LLM (Task 8): ambiguous SKU tap pending with a quantity held in the draft. */
  | "STEP_SALE_PICK"
  /** LLM (Task 8): product upsert preview awaiting STOCK_SAVE / free-text edit. */
  | "STEP_STOCK_UPSERT"
  | "STEP_STOCK_QTY"
  | "STEP_SALE_QTY"
  // --- Onboarding steps (Requirement 12.1) ---
  | "STEP_ONBOARD_WELCOME"
  | "STEP_ONBOARD_NAME"
  | "STEP_ONBOARD_SHOP"
  | "STEP_ONBOARD_LOCATION"
  | "STEP_ONBOARD_THRESHOLD"
  | "STEP_ONBOARD_CLOSING";

interface SaleDraft {
  items: { skuCode: string; qty: number }[];
  paymentType?: "CASH" | "CREDIT";
  debtorName?: string;
}

interface CreditDraft {
  debtorName?: string;
  debtorPhone?: string;
  amountNgn?: number;
  dueDate?: string;
}

interface ExpenseDraft {
  description?: string;
  amountNgn?: number;
}

interface StockQtyDraft { skuCode: string }
interface SaleQtyDraft { skuCode: string; items?: { skuCode: string; qty: number }[] }

interface OnboardDraft {
  name?: string;
  shopName?: string;
  location?: string;
  threshold?: number;
  closingTime?: string;
}

type Draft = SaleDraft | CreditDraft | ExpenseDraft | OnboardDraft | StockQtyDraft | SaleQtyDraft | Record<string, never>;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const naira = (n: number) => `₦${n.toLocaleString("en-NG")}`;

/** YYYY-MM-DD in West Africa Time (UTC+1). */
function watToday(): string {
  return new Date(Date.now() + 60 * 60 * 1000).toISOString().slice(0, 10);
}

function addDays(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function thisFriday(today: string): string {
  const dow = new Date(`${today}T00:00:00Z`).getUTCDay(); // 0=Sun
  const delta = (5 - dow + 7) % 7;
  return addDays(today, delta === 0 ? 0 : delta);
}

const clip = (s: string, max: number) =>
  s.length <= max ? s : `${s.slice(0, max - 1)}…`;

/** Parses "2 RICE-PAINT, GARRI-PAINT, 3 indomie" into sale items. */
export async function parseSaleLines(
  text: string,
  repo: StoreRepository,
  merchantId: number,
): Promise<{ skuCode: string; qty: number }[]> {
  const aliasToSku = new Map<string, string>();
  for (const p of await repo.listProducts(merchantId)) {
    aliasToSku.set(p.skuCode.toLowerCase(), p.skuCode);
    for (const a of p.aliases) aliasToSku.set(a.toLowerCase(), p.skuCode);
    aliasToSku.set(p.name.toLowerCase(), p.skuCode);
  }

  const out: { skuCode: string; qty: number }[] = [];
  for (const token of text.split(/[,;\n]+/)) {
    const tok = token.trim().toLowerCase();
    if (!tok) continue;
    const m = tok.match(/^(\d+)\s+(.+)$/);
    const qty = m ? Number(m[1]) : 1;
    const key = (m ? m[2] : tok).trim();
    const sku = aliasToSku.get(key);
    if (sku) out.push({ skuCode: sku, qty });
  }
  return out;
}

function parseAmount(text: string): number | null {
  const m = text.match(/(\d[\d,]*)/);
  if (!m) return null;
  const n = Number(m[1].replace(/,/g, ""));
  return Number.isFinite(n) && n > 0 ? n : null;
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

export interface RouterDeps {
  repo: StoreRepository;
  /** LLM hook for IDLE free text (Task 8). Default: deterministic fallback menu. */
  onFreeText?: FreeTextHandler;
  salePort?: SalePort;
  expensePort?: ExpensePort;
  creditPort?: CreditPort;
  /** Daily brief renderer (briefService in Task 7.1). Default: briefService built from the repo. */
  tallyPort?: TallyPort;
}

export type RouterInput =
  | { kind: "button"; id: string }
  | { kind: "text"; text: string };

/** Context passed to router.handle(). */
export interface RouterContext {
  /** Caller's phone number (E.164). Used for session keying. */
  phone: string;
  /** null means the sender is not yet onboarded — start the onboarding flow. */
  merchantId: number | null;
}

const MENU_CANCEL = { id: "CANCEL", title: "❌ Cancel" } as const;

export function createRouter(deps: RouterDeps) {
  const { repo } = deps;

  // The salePort default needs merchantId at call time — built per-call below.
  const expensePort: ExpensePort =
    deps.expensePort ?? {
      add: (input) => repo.addExpense(input),
    };
  const creditPort: CreditPort =
    deps.creditPort ??
    {
      remind: (entry) =>
        `Owó mi reminder: ${entry.debtorName} still owe ${naira(
          entry.amountNgn,
        )}, due ${entry.dueDate}. Abeg no forget am 🙏`,
    };
  const onFreeText: FreeTextHandler =
    deps.onFreeText ??
    (async (_text, _session) =>
      makeOutbound({
        bodyText: "AI assistant no dey available right now 🤖\nUse the guided buttons below 👇",
        ...homeList(),
      }));

  async function session(phone: string): Promise<ChatSession> {
    return (await repo.getSession(phone)) ?? { phoneNumber: phone, currentStep: "IDLE", draftPayload: {} };
  }

  async function setStep(phone: string, step: StepId, draft: Draft): Promise<void> {
    await repo.saveSession(phone, step, draft);
  }

  async function reset(phone: string): Promise<void> {
    await setStep(phone, "IDLE", {});
  }

  // ---- screen builders ----------------------------------------------------

  function homeList(): Pick<OutboundMessage, "listButtonLabel" | "listSections"> {
    return {
      listButtonLabel: "☰ Menu",
      listSections: [
        {
          title: "Shop Menu",
          rows: [
            { id: "MENU_STOCK", title: "📦 Stock", description: "Wetin dey shop, add stock" },
            { id: "MENU_CREDIT", title: "📒 Owó Mi", description: "Who owe you — remind & settle" },
            { id: "MENU_TALLY", title: "📊 Today's Tally", description: "Sales, expenses & profit" },
          ],
        },
        {
          title: "➕ New Entry",
          rows: [
            { id: "SALE_NEW", title: "💵 New Sale", description: "Log wetin customer buy" },
            { id: "CREDIT_NEW", title: "➕ New Credit", description: "Record Owó mi (debt)" },
            { id: "EXPENSE_NEW", title: "💸 New Expense", description: "Money wey comot" },
          ],
        },
      ],
    };
  }

  async function home(phone: string): Promise<OutboundMessage> {
    await reset(phone);
    return makeOutbound({
      bodyText: "Welcome! 👋 Wetin you wan do today?",
      ...homeList(),
    });
  }

  async function stockMenu(phone: string, merchantId: number): Promise<OutboundMessage> {
    await reset(phone);
    const products = await repo.listProducts(merchantId);
    const byCategory = new Map<string, Product[]>();
    for (const p of products) {
      const list = byCategory.get(p.category) ?? [];
      list.push(p);
      byCategory.set(p.category, list);
    }
    // WhatsApp caps total rows across all sections at 10.
    // Show up to 9 products + 1 "Add Stock" action row = 10 max.
    const MAX_PRODUCT_ROWS = 9;
    const allRows = products.slice(0, MAX_PRODUCT_ROWS).map((p) => ({
      id: `STOCK_VIEW:${p.skuCode}`,
      title: clip(p.name, 24),
      description: clip(`${naira(p.unitPriceNgn)} • ${p.stockQty} in stock`, 72),
    }));
    const suffix = products.length > MAX_PRODUCT_ROWS ? ` (showing first ${MAX_PRODUCT_ROWS})` : "";
    const sections = [
      { title: "Products", rows: allRows },
      { title: "Actions", rows: [{ id: "STOCK_ADD", title: "➕ Add Stock", description: "Restock or add new product" }] },
    ];
    return makeOutbound({
      bodyText: `📦 *Stock* — ${products.length} products${suffix}. Tap one to see details 👇`,
      listButtonLabel: "📦 Stock",
      listSections: sections,
    });
  }

  async function stockView(phone: string, merchantId: number, sku: string): Promise<OutboundMessage> {
    const p = await repo.getProductBySku(merchantId, sku);
    if (!p) return home(phone);
    await reset(phone);
    return makeOutbound({
      bodyText:
        `📦 *${p.name}* (${p.skuCode})
` +
        `Price: ${naira(p.unitPriceNgn)} per ${p.unit}
` +
        `In stock: ${p.stockQty} (reorder at ${p.reorderThreshold})
` +
        `Also known as: ${p.aliases.join(", ") || "—"}`,
      buttons: [
        { id: "STOCK_QTY:" + p.skuCode, title: "➕ Add Stock" },
        { id: "MENU_HOME", title: "⬅️ Menu" },
      ],
    });
  }

  async function stockAddStub(phone: string): Promise<OutboundMessage> {
    await reset(phone);
    return makeOutbound({
      bodyText:
        "➕ Type the restock / new product like:\n" +
        "*RICE-PAINT +10*\n" +
        "or *PEPPER-PAINT +5 @ 2500*",
      buttons: [{ id: "MENU_HOME", title: "⬅️ Menu" }],
    });
  }

  async function creditMenu(phone: string, merchantId: number): Promise<OutboundMessage> {
    await reset(phone);
    const open = await repo.listOpenCredit(merchantId);
    const MAX_DEBT_ROWS = 9;
    const debtRows = open.slice(0, MAX_DEBT_ROWS).map((c) => ({
      id: `CREDIT_VIEW:${c.id}`,
      title: clip(c.debtorName, 24),
      description: clip(`${naira(c.amountNgn)} • due ${c.dueDate}`, 72),
    }));
    const sections = [
      {
        title: `Open Debts (${open.length})`,
        rows: debtRows.length > 0 ? debtRows : [{ id: "MENU_HOME", title: "🎉 No open debts", description: "Everybody don pay!" }],
      },
      { title: "Actions", rows: [{ id: "CREDIT_NEW", title: "➕ New Credit", description: "Record new Owó mi" }] },
    ];
    return makeOutbound({
      bodyText: "📒 *Owó Mi* — who still owe you 👇",
      listButtonLabel: "📒 Owó Mi",
      listSections: sections,
    });
  }

  async function findOpenCredit(merchantId: number, id: number): Promise<CreditEntry | undefined> {
    const open = await repo.listOpenCredit(merchantId);
    return open.find((c) => c.id === id);
  }

  async function creditView(phone: string, merchantId: number, id: number): Promise<OutboundMessage> {
    const entry = await findOpenCredit(merchantId, id);
    if (!entry) return home(phone);
    await reset(phone);
    const waLink = createCreditService(repo).generateWaLink(entry);
    const waLine = waLink ? `\n📲 Send reminder: ${waLink}` : "";
    return makeOutbound({
      bodyText:
        `📒 *${entry.debtorName}*\n` +
        `Owes: ${naira(entry.amountNgn)}\n` +
        `Due: ${entry.dueDate}\n` +
        `Remind in: ${entry.preferredLanguage}` +
        waLine,
      buttons: [
        { id: `CREDIT_REMIND:${entry.id}`, title: "📨 Remind" },
        { id: `CREDIT_SETTLE:${entry.id}`, title: "✅ Mark Paid" },
        { id: "MENU_HOME", title: "⬅️ Menu" },
      ],
    });
  }

  async function creditRemind(phone: string, merchantId: number, id: number): Promise<OutboundMessage> {
    const entry = await findOpenCredit(merchantId, id);
    if (!entry) return home(phone);
    const reminderText = creditPort.remind(entry);
    const waLink = createCreditService(repo).generateWaLink(entry);
    const waLine = waLink ? `\n\n📲 Send reminder: ${waLink}` : "";
    return makeOutbound({
      bodyText: `📨 Forward this to ${entry.debtorName}:\n\n${reminderText}${waLine}`,
      buttons: [{ id: "MENU_CREDIT", title: "⬅️ Owó Mi" }],
    });
  }

  async function creditSettle(phone: string, merchantId: number, id: number): Promise<OutboundMessage> {
    const entry = await findOpenCredit(merchantId, id);
    if (!entry) return home(phone);
    await repo.settleCredit(merchantId, { id });
    await reset(phone);
    return makeOutbound({
      bodyText: `✅ *${entry.debtorName}* don pay ${naira(entry.amountNgn)}. Debt cleared!`,
      buttons: [
        { id: "MENU_CREDIT", title: "📒 Owó Mi" },
        { id: "MENU_HOME", title: "⬅️ Menu" },
      ],
    });
  }

  function getTallyPort(merchantId: number): TallyPort {
    return deps.tallyPort ?? createBriefService(repo, merchantId);
  }

  async function tally(phone: string, merchantId: number): Promise<OutboundMessage> {
    await reset(phone);
    return makeOutbound({
      bodyText: await getTallyPort(merchantId).render(),
      buttons: [
        { id: "MENU_HOME", title: "⬅️ Menu" },
        { id: "SALE_NEW", title: "➕ New Sale" },
      ],
    });
  }

  // ---- onboarding ---------------------------------------------------------

  async function startOnboarding(phone: string): Promise<OutboundMessage> {
    await setStep(phone, "STEP_ONBOARD_NAME", {});
    return makeOutbound({
      bodyText:
        "Welcome to Ntally! 🎉 I'll help you keep your shop records right here on WhatsApp.\n\nWhat's your name?",
    });
  }

  function thresholdList(): Pick<OutboundMessage, "listButtonLabel" | "listSections"> {
    return {
      listButtonLabel: "⚙️ Threshold",
      listSections: [
        {
          title: "Alert threshold",
          rows: [
            { id: "THRESHOLD:3", title: "3 units", description: "Alert when stock hits 3" },
            { id: "THRESHOLD:5", title: "5 units", description: "Alert when stock hits 5" },
            { id: "THRESHOLD:10", title: "10 units", description: "Alert when stock hits 10" },
            { id: "THRESHOLD:SKIP", title: "Skip (use 5)", description: "Use the default of 5" },
          ],
        },
      ],
    };
  }

  const closingButtons = () => [
    { id: "CLOSE:18:00", title: "6:00 PM" },
    { id: "CLOSE:19:00", title: "7:00 PM" },
    { id: "CLOSE:SKIP", title: "Skip" },
  ];

  async function askClosingTime(phone: string, d: OnboardDraft, threshold: number): Promise<OutboundMessage> {
    await setStep(phone, "STEP_ONBOARD_CLOSING", { ...d, threshold });
    return makeOutbound({
      bodyText: "🕐 What time do you usually close your shop?",
      buttons: closingButtons(),
    });
  }

  async function completeOnboarding(phone: string, d: OnboardDraft, closingTime: string): Promise<OutboundMessage> {
    const threshold = d.threshold ?? 5;
    const merchant = await repo.createMerchant({
      name: d.name!,
      shopName: d.shopName!,
      location: d.location!,
      phoneNumber: phone,
      closingTime,
      defaultReorderThreshold: threshold,
    });
    await seedStarterCatalogue(repo, merchant.id, threshold);
    await setStep(phone, "IDLE", {});
    return makeOutbound({
      bodyText:
        `✅ You're all set, ${merchant.name}! Your shop *${merchant.shopName}* is live on Ntally.\n\n` +
        `You have 15 starter products — edit them anytime. Tap below to get started 👇`,
      ...homeList(),
    });
  }

  async function onOnboardText(phone: string, merchantId: number, text: string): Promise<OutboundMessage> {
    const s = await session(phone);
    const step = s.currentStep as StepId;
    const d = (s.draftPayload ?? {}) as OnboardDraft;

    switch (step) {
      case "STEP_ONBOARD_NAME": {
        const name = text.trim();
        if (name.length < 2) {
          return makeOutbound({ bodyText: "Please type your full name 👤" });
        }
        await setStep(phone, "STEP_ONBOARD_SHOP", { name });
        return makeOutbound({
          bodyText: `Nice to meet you ${name}! What's your shop name?`,
        });
      }
      case "STEP_ONBOARD_SHOP": {
        const shopName = text.trim();
        if (shopName.length < 2) {
          return makeOutbound({ bodyText: "Please type your shop name 🏪" });
        }
        await setStep(phone, "STEP_ONBOARD_LOCATION", { ...d, shopName });
        return makeOutbound({
          bodyText: `Great! Which market or area is your shop? (e.g. Oja Oba Market, Ilorin)`,
        });
      }
      case "STEP_ONBOARD_LOCATION": {
        const location = text.trim();
        if (location.length < 2) {
          return makeOutbound({ bodyText: "Please type your market or area 📍" });
        }
        await setStep(phone, "STEP_ONBOARD_THRESHOLD", { ...d, location });
        return makeOutbound({
          bodyText: "⚙️ At what stock level should I alert you that a product is running low? This will apply to all your products.",
          ...thresholdList(),
        });
      }
      case "STEP_ONBOARD_THRESHOLD": {
        // Text input: parse a threshold between 1 and 50.
        const val = Number(text.replace(/[^0-9]/g, ""));
        if (!val || val < 1 || val > 50) {
          return makeOutbound({
            bodyText: "Please type a number between 1 and 50, or tap a choice below 👇",
            ...thresholdList(),
          });
        }
        if (merchantId > 0) {
          // Existing merchant quick-setup: persist and finish.
          await repo.updateMerchantDefaultThreshold(merchantId, val);
          await reset(phone);
          return makeOutbound({
            bodyText: `✅ Got it! I'll alert you when any product drops to ${val} units or below 👍`,
            ...homeList(),
          });
        }
        return askClosingTime(phone, d, val);
      }
      default:
        // Shouldn't reach here, but handle gracefully
        return startOnboarding(phone);
    }
  }

  // ---- guided flows --------------------------------------------------------

  async function startSale(phone: string, merchantId?: number): Promise<OutboundMessage> {
    await setStep(phone, "STEP_SALE_ITEMS", { items: [] });
    if (merchantId) {
      const products = await repo.listProducts(merchantId);
      const rows = products.filter((p) => p.stockQty > 0).slice(0, 9).map((p) => ({
        id: "SALE_PICK:" + p.skuCode,
        title: clip(p.name, 24),
        description: clip(naira(p.unitPriceNgn) + " • " + p.stockQty + " in stock", 72),
      }));
      if (rows.length > 0) {
        return makeOutbound({
          bodyText: "💵 Which item did customer buy? Tap from the list below 👇\n(Or type manually: *2 RICE-PAINT*)",
          listButtonLabel: "🛒 Pick Item",
          listSections: [
            { title: "In Stock", rows },
            { title: "Other", rows: [{ id: "SALE_TYPE_ITEM", title: "Type item name", description: "Type the item and qty manually" }] },
          ],
        });
      }
    }
    return makeOutbound({
      bodyText: "💵 Wetin customer buy? Type like:\n*2 RICE-PAINT, 1 GARRI-PAINT*",
      buttons: [MENU_CANCEL],
    });
  }

  async function saleDraftCard(phone: string, merchantId: number, d: SaleDraft): Promise<OutboundMessage> {
    const products = await Promise.all(d.items.map((i) => repo.getProductBySku(merchantId, i.skuCode)));
    const lines = d.items.map((i, idx) => {
      const p = products[idx]!;
      return `${i.qty} × ${p.name} — ${naira(p.unitPriceNgn * i.qty)}`;
    });
    const total = d.items.reduce((sum, i, idx) => {
      const p = products[idx]!;
      return sum + p.unitPriceNgn * i.qty;
    }, 0);
    const payment =
      d.paymentType === "CREDIT" ? `On credit — ${d.debtorName}` : "Cash";
    await setStep(phone, "STEP_SALE_CONFIRM", d);
    return makeOutbound({
      bodyText:
        `📝 *Confirm sale*\n${lines.join("\n")}\n` +
        `*Total: ${naira(total)}*\nPayment: ${payment}`,
      buttons: [
        { id: "SALE_CONFIRM", title: "✅ Confirm" },
        { id: "SALE_NEW", title: "✏️ Restart" },
        MENU_CANCEL,
      ],
    });
  }

  async function startCredit(phone: string): Promise<OutboundMessage> {
    await setStep(phone, "STEP_CREDIT_NAME", {});
    return makeOutbound({
      bodyText: "📒 Wetin be the customer name?",
      buttons: [MENU_CANCEL],
    });
  }

  async function startExpense(phone: string): Promise<OutboundMessage> {
    await setStep(phone, "STEP_EXPENSE_DESC", {});
    return makeOutbound({
      bodyText: "💸 Wetin you spend money on? (description)",
      buttons: [MENU_CANCEL],
    });
  }

  async function askSalePayment(phone: string, d: SaleDraft): Promise<OutboundMessage> {
    await setStep(phone, "STEP_SALE_PAYMENT", d);
    return makeOutbound({
      bodyText: "💳 How dem pay?",
      buttons: [
        { id: "PAY:CASH", title: "💵 Cash" },
        { id: "PAY:CREDIT", title: "📒 Credit" },
        MENU_CANCEL,
      ],
    });
  }

  // ---- text step handling -------------------------------------------------

  async function onText(phone: string, merchantId: number, text: string): Promise<OutboundMessage> {
    const s = await session(phone);
    const step = s.currentStep as StepId;
    const d = (s.draftPayload ?? {}) as Draft;

    // Onboarding steps
    if (
      step === "STEP_ONBOARD_NAME" ||
      step === "STEP_ONBOARD_SHOP" ||
      step === "STEP_ONBOARD_LOCATION" ||
      step === "STEP_ONBOARD_THRESHOLD"
    ) {
      return onOnboardText(phone, merchantId, text);
    }

    switch (step) {
      case "STEP_SALE_ITEMS": {
        const items = await parseSaleLines(text, repo, merchantId);
        if (items.length === 0) {
          return makeOutbound({
            bodyText: "I no see any product inside 😅 Try: *2 RICE-PAINT, 1 GARRI-PAINT*",
            buttons: [MENU_CANCEL],
          });
        }
const existing = (d as SaleDraft).items ?? [];
        const merged = [...existing, ...items];
        return askSalePayment(phone, { items: merged });
      }
      case "STEP_SALE_PAYMENT":
        return askSalePayment(phone, d as SaleDraft); // buttons only — re-ask
      case "STEP_SALE_DEBTOR": {
        const name = text.trim();
        if (name.length < 2) {
          return makeOutbound({
            bodyText: "Type the customer full name 👤",
            buttons: [MENU_CANCEL],
          });
        }
        const draft = { ...(d as SaleDraft), debtorName: name, paymentType: "CREDIT" as const };
        return saleDraftCard(phone, merchantId, draft);
      }
      case "STEP_SALE_CONFIRM":
        return saleDraftCard(phone, merchantId, d as SaleDraft); // buttons only — re-ask
      case "STEP_CREDIT_NAME": {
        const name = text.trim();
        if (name.length < 2 || parseAmount(name)) {
          return makeOutbound({
            bodyText: "Type the customer *name* (no be amount) 👤",
            buttons: [MENU_CANCEL],
          });
        }
        await setStep(phone, "STEP_CREDIT_PHONE", { debtorName: name });
        return makeOutbound({
          bodyText: `📒 What's ${name}'s WhatsApp number? (so I can help you send reminders directly)`,
          buttons: [
            { id: "PHONE_SKIP", title: "Skip for now" },
            MENU_CANCEL,
          ],
        });
      }
      case "STEP_CREDIT_PHONE": {
        const cd = d as CreditDraft;
        const digits = text.replace(/\D/g, "");
        if (digits.length < 7) {
          return makeOutbound({
            bodyText: "Type a valid phone number (at least 7 digits), or tap Skip 👇",
            buttons: [
              { id: "PHONE_SKIP", title: "Skip for now" },
              MENU_CANCEL,
            ],
          });
        }
        // Normalise Nigerian numbers: 08031234567 -> +2348031234567
        const phoneStr = digits.startsWith("0") ? "+234" + digits.slice(1) : digits.startsWith("+") ? digits : "+" + digits;
        await setStep(phone, "STEP_CREDIT_AMOUNT", { ...cd, debtorPhone: phoneStr });
        return makeOutbound({
          bodyText: `📒 ${cd.debtorName} owe how much (₦)?`,
          buttons: [MENU_CANCEL],
        });
      }
      case "STEP_CREDIT_AMOUNT": {
        const amount = parseAmount(text);
        if (!amount) {
          return makeOutbound({
            bodyText: "Type the amount in naira, e.g. *5000* 💰",
            buttons: [MENU_CANCEL],
          });
        }
        const draft = { ...(d as CreditDraft), amountNgn: amount };
        await setStep(phone, "STEP_CREDIT_DUE", draft);
        return makeOutbound({
          bodyText: `📅 When ${draft.debtorName} go pay ${naira(amount)}?`,
          buttons: [
            { id: "DUE:TOMORROW", title: "🌅 Tomorrow" },
            { id: "DUE:FRIDAY", title: "📅 This Friday" },
            { id: "DUE:NEXTWEEK", title: "🗓 Next Week" },
          ],
        });
      }
      case "STEP_CREDIT_DUE":
      case "STEP_CREDIT_LANG":
        return makeOutbound({
          bodyText: "👆 Tap one of the buttons below",
          buttons: [MENU_CANCEL],
        });
      case "STEP_EXPENSE_DESC": {
        const desc = text.trim();
        if (desc.length < 2) {
          return makeOutbound({
            bodyText: "Describe the small small expense abeg 🙏",
            buttons: [MENU_CANCEL],
          });
        }
        await setStep(phone, "STEP_EXPENSE_AMOUNT", { description: desc });
        return makeOutbound({
          bodyText: `💸 How much you spend on *${desc}* (₦)?`,
          buttons: [MENU_CANCEL],
        });
      }
      case "STEP_EXPENSE_AMOUNT": {
        const amount = parseAmount(text);
        if (!amount) {
          return makeOutbound({
            bodyText: "Type the amount in naira, e.g. *500* 💰",
            buttons: [MENU_CANCEL],
          });
        }
        const draft = { ...(d as ExpenseDraft), amountNgn: amount };
        await setStep(phone, "STEP_EXPENSE_CONFIRM", draft);
        return makeOutbound({
          bodyText:
            `📝 *Confirm expense*\n${draft.description} — ${naira(amount)}`,
          buttons: [
            { id: "EXPENSE_CONFIRM", title: "✅ Confirm" },
            { id: "EXPENSE_NEW", title: "✏️ Restart" },
            MENU_CANCEL,
          ],
        });
      }
      case "STEP_EXPENSE_CONFIRM":
        return makeOutbound({
          bodyText: "👆 Tap ✅ Confirm to save the expense",
          buttons: [MENU_CANCEL],
        });
      case "STEP_SALE_QTY": {
        const qty = Number(text.replace(/[^0-9]/g, ""));
        if (!qty || qty < 1) {
          return makeOutbound({ bodyText: "Type a number e.g. *5* 🔢", buttons: [MENU_CANCEL] });
        }
        const qd = d as SaleQtyDraft;
        const updatedItems = [...(qd.items ?? []), { skuCode: qd.skuCode, qty }];
        await setStep(phone, "STEP_SALE_ITEMS", { items: updatedItems });
        const names = updatedItems.map((i) => i.qty + "x " + i.skuCode).join(", ");
        return makeOutbound({
          bodyText: "Items so far: " + names + "\nAdd another item or confirm?",
          buttons: [
            { id: "PAY:CONFIRM_LIST", title: "✅ Done — Pay" },
            { id: "SALE_TYPE_ITEM", title: "Add another" },
            MENU_CANCEL,
          ],
        });
      }

      case "STEP_STOCK_QTY": {
        const qty = Number(text.replace(/[^0-9]/g, ""));
        if (!qty || qty < 1) {
          return makeOutbound({ bodyText: "Type a number e.g. *10* 🔢", buttons: [MENU_CANCEL] });
        }
        const sd = d as StockQtyDraft;
        const p = await repo.getProductBySku(merchantId, sd.skuCode);
        if (!p) return home(phone);
        await repo.adjustStock(merchantId, sd.skuCode, qty);
        await reset(phone);
        const updated = await repo.getProductBySku(merchantId, sd.skuCode);
        return makeOutbound({
          bodyText: "✅ Stock updated — *" + p.name + "* now has " + (updated?.stockQty ?? p.stockQty + qty) + " " + p.unit + "s.",
          buttons: [
            { id: "MENU_STOCK", title: "📦 Stock" },
            { id: "MENU_HOME", title: "⬅️ Menu" },
          ],
        });
      }

            default: {
        // Greeting interceptor: only fires at IDLE (not mid-transaction)
        const greetings = /^(hi|hello|hey|howdy|hola|good morning|good afternoon|good evening|good day|how far|wetin|oya|yo|sup|hiya|start|menu|help|home|start over)[\s!?.]*$/i;
        if (step === "IDLE" && greetings.test(text.trim())) {
          return home(phone);
        }
        // IDLE: free text goes to the LLM hook (or deterministic fallback).
        return onFreeText(text, s);
      }
    }
  }

  // ---- commit handlers -----------------------------------------------------

  async function commitSale(phone: string, merchantId: number): Promise<OutboundMessage> {
    const s = await session(phone);
    const d = s.draftPayload as SaleDraft;
    if (s.currentStep !== "STEP_SALE_CONFIRM" || !d.items?.length) return home(phone);

    const salePort: SalePort =
      deps.salePort ?? {
        commit: (input) =>
          createSalesService(repo).commitSale({
            merchantId: input.merchantId,
            items: input.items.map((i) => ({ skuCode: i.skuCode, qty: i.qty })),
            paymentType: input.paymentType,
            debtorName: input.debtorName,
            creditDueDate: input.creditDueDate,
            createdAt: input.createdAt,
          }),
      };

    let result: SalePortResult;
    try {
      result = await salePort.commit({
        merchantId,
        items: d.items.map((i) => ({ skuCode: i.skuCode, qty: i.qty })),
        paymentType: d.paymentType ?? "CASH",
        debtorName: d.paymentType === "CREDIT" ? d.debtorName : undefined,
      });
    } catch (err) {
      if (err instanceof SaleRejectedError) {
        await reset(phone);
        return makeOutbound({
          bodyText: err.outboundText,
          buttons: [
            { id: "SALE_NEW", title: "✏️ Redo" },
            { id: "MENU_HOME", title: "⬅️ Menu" },
          ],
        });
      }
      throw err;
    }
    const alerts = result.lowStockAlerts;
    const payment =
      d.paymentType === "CREDIT"
        ? `On credit — ${d.debtorName} 📒 Owó Mi`
        : "Cash 💵";
    await reset(phone);
    const base = `✅ Sale saved — ${naira(result.totalNgn)} (${payment}). Eku owo! 🎉`;
    const bodyText =
      alerts.length > 0
        ? `${base}\n\n⚠️ Low stock — restock needed:\n${alerts.join("\n")}`
        : base;
    return makeOutbound({
      bodyText,
      buttons: [
        { id: "MENU_HOME", title: "⬅️ Menu" },
        { id: "SALE_NEW", title: "➕ New Sale" },
      ],
    });
  }

  async function commitExpense(phone: string, merchantId: number): Promise<OutboundMessage> {
    const s = await session(phone);
    const d = s.draftPayload as ExpenseDraft;
    if (s.currentStep !== "STEP_EXPENSE_CONFIRM" || !d.description || !d.amountNgn) {
      return home(phone);
    }
    await expensePort.add({ merchantId, description: d.description, amountNgn: d.amountNgn });
    await reset(phone);
    return makeOutbound({
      bodyText: `✅ Expense saved — ${d.description} (${naira(d.amountNgn)}).`,
      buttons: [{ id: "MENU_HOME", title: "⬅️ Menu" }],
    });
  }

  async function commitCredit(phone: string, merchantId: number, lang: string): Promise<OutboundMessage> {
    const s = await session(phone);
    const d = s.draftPayload as CreditDraft;
    if (s.currentStep !== "STEP_CREDIT_LANG" || !d.debtorName || !d.amountNgn || !d.dueDate) {
      return home(phone);
    }
    const entry = await repo.addCredit({
      merchantId,
      debtorName: d.debtorName,
      debtorPhone: d.debtorPhone,
      amountNgn: d.amountNgn,
      dueDate: d.dueDate,
      preferredLanguage: lang,
    });
    await reset(phone);
    return makeOutbound({
      bodyText:
        `✅ Owó mi recorded\n📒 *${entry.debtorName}* owes ${naira(entry.amountNgn)}, due ${entry.dueDate}.`,
      buttons: [
        { id: `CREDIT_REMIND:${entry.id}`, title: "📨 Remind" },
        { id: `CREDIT_SETTLE:${entry.id}`, title: "✅ Mark Paid" },
        { id: "MENU_HOME", title: "⬅️ Menu" },
      ],
    });
  }

  // ---- button dispatch -----------------------------------------------------

  async function onButton(phone: string, merchantId: number, id: string): Promise<OutboundMessage> {
    const s = await session(phone);
    const step = s.currentStep as StepId;
    const d = (s.draftPayload ?? {}) as Draft;

    if (id === "MENU_HOME") return home(phone);
    if (id === "MENU_STOCK") return stockMenu(phone, merchantId);
    if (id === "MENU_CREDIT") return creditMenu(phone, merchantId);
    if (id === "MENU_TALLY") return tally(phone, merchantId);
    if (id === "SALE_NEW") return startSale(phone, merchantId);
    if (id === "CREDIT_NEW") return startCredit(phone);
    if (id === "EXPENSE_NEW") return startExpense(phone);
    if (id === "STOCK_ADD") return stockAddStub(phone);
    if (id === "CANCEL") return home(phone);
    if (id === "SALE_CONFIRM") return commitSale(phone, merchantId);
    if (id === "EXPENSE_CONFIRM") return commitExpense(phone, merchantId);

    // Task 8: product upsert commit
    if (id === "STOCK_SAVE") {
      const up = (d as { product?: any }).product;
      if (step !== "STEP_STOCK_UPSERT" || !up) return home(phone);
      const saved = await repo.upsertProduct(merchantId, {
        skuCode: String(up.skuCode ?? up.sku_code ?? ""),
        name: String(up.name ?? ""),
        category: up.category,
        aliases: up.aliases,
        unit: String(up.unit ?? "pack"),
        unitPriceNgn: up.unitPriceNgn ?? up.unit_price_ngn,
        stockDelta: up.stockDelta ?? up.stock_delta,
        reorderThreshold: up.reorderThreshold,
      });
      await reset(phone);
      return makeOutbound({
        bodyText:
          `✅ Product saved — *${saved.name}* (${saved.skuCode})\n` +
          `Price: ${naira(saved.unitPriceNgn)} • Stock: ${saved.stockQty}`,
        buttons: [
          { id: "MENU_STOCK", title: "📦 Stock" },
          { id: "MENU_HOME", title: "⬅️ Menu" },
        ],
      });
    }

    // Task 8: LLM SKU disambiguation tap
    if (id.startsWith("SALE_PICK:")) {
      const sku = id.slice("SALE_PICK:".length).trim();
      const p = await repo.getProductBySku(merchantId, sku);
      if (!p) return home(phone);
      const pick = d as { saleQty?: number; paymentType?: "CASH" | "CREDIT"; debtorName?: string };
      const draft: SaleDraft = {
        items: [{ skuCode: sku, qty: Math.max(1, pick.saleQty ?? 1) }],
        paymentType: pick.paymentType,
        debtorName: pick.debtorName,
      };
      return askSalePayment(phone, draft);
    }

    // Carousel: pick from list -> ask qty
    if (id.startsWith("SALE_PICK:") && step === "STEP_SALE_ITEMS") {
      const sku = id.slice("SALE_PICK:".length).trim();
      const p = await repo.getProductBySku(merchantId, sku);
      if (!p) return home(phone);
      const existing = (d as SaleDraft).items ?? [];
      await setStep(phone, "STEP_SALE_QTY", { skuCode: sku, items: existing });
      return makeOutbound({
        bodyText: "How many *" + p.name + "* (" + p.unit + ") did customer buy?",
        buttons: [
          { id: "SALE_QTY:1", title: "1" },
          { id: "SALE_QTY:2", title: "2" },
          { id: "SALE_QTY:3", title: "3" },
        ],
      });
    }

    // Carousel: qty chosen -> add to basket
    if (id.startsWith("SALE_QTY:")) {
      if (step !== "STEP_SALE_QTY") return home(phone);
      const qty = Number(id.slice("SALE_QTY:".length));
      if (!Number.isFinite(qty) || qty < 1) return home(phone);
      const qd = d as SaleQtyDraft;
      const updatedItems = [...(qd.items ?? []), { skuCode: qd.skuCode, qty }];
      await setStep(phone, "STEP_SALE_ITEMS", { items: updatedItems });
      const names = updatedItems.map((i) => i.qty + "x " + i.skuCode).join(", ");
      return makeOutbound({
        bodyText: "Items so far: " + names + "\nAdd another item or confirm?",
        buttons: [
          { id: "PAY:CONFIRM_LIST", title: "✅ Done — Pay" },
          { id: "SALE_TYPE_ITEM", title: "Add another" },
          MENU_CANCEL,
        ],
      });
    }

    if (id === "PAY:CONFIRM_LIST") {
      if (step !== "STEP_SALE_ITEMS") return home(phone);
      const sd = d as SaleDraft;
      if (!sd.items?.length) return startSale(phone, merchantId);
      return askSalePayment(phone, sd);
    }

    if (id === "SALE_TYPE_ITEM") {
      const existing = (d as SaleDraft).items ?? [];
      await setStep(phone, "STEP_SALE_ITEMS", { items: existing });
      return makeOutbound({
        bodyText: "Type the item + qty, e.g. *2 RICE-PAINT* or *1 indomie*",
        buttons: [MENU_CANCEL],
      });
    }

    // Carousel: stock restock qty buttons
    if (id.startsWith("STOCK_QTY:")) {
      const sku = id.slice("STOCK_QTY:".length).trim();
      const p = await repo.getProductBySku(merchantId, sku);
      if (!p) return home(phone);
      await setStep(phone, "STEP_STOCK_QTY", { skuCode: sku });
      return makeOutbound({
        bodyText: "How many *" + p.unit + "* of *" + p.name + "* are you adding?",
        buttons: [
          { id: "STOCK_QTY_OK:5:" + sku, title: "5" },
          { id: "STOCK_QTY_OK:10:" + sku, title: "10" },
          { id: "STOCK_QTY_OK:20:" + sku, title: "20" },
        ],
      });
    }

    if (id.startsWith("STOCK_QTY_OK:")) {
      const parts = id.split(":");
      const qty = Number(parts[1]);
      const sku = parts.slice(2).join(":");
      const p = await repo.getProductBySku(merchantId, sku);
      if (!p || !Number.isFinite(qty) || qty < 1) return home(phone);
      await repo.adjustStock(merchantId, sku, qty);
      await reset(phone);
      const updatedP = await repo.getProductBySku(merchantId, sku);
      return makeOutbound({
        bodyText: "✅ Stock updated — *" + p.name + "* now has " + (updatedP?.stockQty ?? p.stockQty + qty) + " " + p.unit + "s.",
        buttons: [
          { id: "MENU_STOCK", title: "📦 Stock" },
          { id: "MENU_HOME", title: "⬅️ Menu" },
        ],
      });
    }

        if (id.startsWith("STOCK_VIEW:")) return stockView(phone, merchantId, id.slice("STOCK_VIEW:".length));

    if (id.startsWith("CREDIT_VIEW:")) {
      const cid = Number(id.slice("CREDIT_VIEW:".length));
      return Number.isFinite(cid) ? creditView(phone, merchantId, cid) : home(phone);
    }
    if (id.startsWith("CREDIT_REMIND:")) {
      const cid = Number(id.slice("CREDIT_REMIND:".length));
      return Number.isFinite(cid) ? creditRemind(phone, merchantId, cid) : home(phone);
    }
    if (id.startsWith("CREDIT_SETTLE:")) {
      const cid = Number(id.slice("CREDIT_SETTLE:".length));
      return Number.isFinite(cid) ? creditSettle(phone, merchantId, cid) : home(phone);
    }

    if (id === "PAY:CASH" || id === "PAY:CREDIT") {
      if (step !== "STEP_SALE_PAYMENT") return home(phone);
      const draft: SaleDraft = { ...(d as SaleDraft) };
      if (id === "PAY:CASH") {
        draft.paymentType = "CASH";
        return saleDraftCard(phone, merchantId, draft);
      }
      // LLM-prefilled debtor (Task 8): skip straight to the confirm card.
      if (draft.debtorName) {
        draft.paymentType = "CREDIT";
        return saleDraftCard(phone, merchantId, draft);
      }
      await setStep(phone, "STEP_SALE_DEBTOR", draft);
      return makeOutbound({
        bodyText: "📒 Wetin be the customer name (who owe you)?",
        buttons: [MENU_CANCEL],
      });
    }

    // Onboarding: threshold buttons (also used by the existing-merchant quick setup)
    if (id.startsWith("THRESHOLD:")) {
      if (step !== "STEP_ONBOARD_THRESHOLD") return home(phone);
      const od = d as OnboardDraft;
      const part = id.slice("THRESHOLD:".length);
      // SKIP (and legacy CUSTOM) keep the default of 5.
      const threshold = part === "SKIP" || part === "CUSTOM" ? 5 : Number(part);
      if (!Number.isFinite(threshold) || threshold < 1) return home(phone);
      if (merchantId > 0) {
        // Existing merchant quick-setup: persist the global default and finish.
        await repo.updateMerchantDefaultThreshold(merchantId, threshold);
        await reset(phone);
        return makeOutbound({
          bodyText: `✅ Got it! I'll alert you when any product drops to ${threshold} units or below. You can always change this per-product 👍`,
          ...homeList(),
        });
      }
      return askClosingTime(phone, od, threshold);
    }

    // Onboarding: closing time buttons
    if (id.startsWith("CLOSE:")) {
      if (step !== "STEP_ONBOARD_CLOSING") return home(phone);
      const od = d as OnboardDraft;
      const part = id.slice("CLOSE:".length);
      const closingTime = part === "SKIP" ? "19:30" : part;
      return completeOnboarding(phone, od, closingTime);
    }

    // Credit phone skip
    if (id === "PHONE_SKIP") {
      if (step !== "STEP_CREDIT_PHONE") return home(phone);
      const cd = d as CreditDraft;
      await setStep(phone, "STEP_CREDIT_AMOUNT", { ...cd });
      return makeOutbound({
        bodyText: `📒 ${cd.debtorName} owe how much (₦)?`,
        buttons: [MENU_CANCEL],
      });
    }

    if (id.startsWith("DUE:")) {
      if (step !== "STEP_CREDIT_DUE") return home(phone);
      const today = watToday();
      const dueDate =
        id === "DUE:TOMORROW" ? addDays(today, 1)
        : id === "DUE:FRIDAY" ? thisFriday(today)
        : addDays(today, 7);
      const draft = { ...(d as CreditDraft), dueDate };
      await setStep(phone, "STEP_CREDIT_LANG", draft);
      return makeOutbound({
        bodyText: `🗣 Which language ${draft.debtorName} go understand better?`,
        buttons: [
          { id: "LANG:YORUBA", title: "Yoruba" },
          { id: "LANG:PIDGIN", title: "Pidgin" },
          { id: "LANG:HAUSA", title: "Hausa" },
        ],
      });
    }

    if (id.startsWith("LANG:")) {
      if (step !== "STEP_CREDIT_LANG") return home(phone);
      const lang = id.slice("LANG:".length).toLowerCase();
      return commitCredit(phone, merchantId, lang);
    }

    // Unknown button ID → reset session to IDLE with main menu
    return home(phone);
  }

  /**
   * Main entry point. Accepts a context { phone, merchantId }.
   * When merchantId is null, runs the onboarding flow.
   */
  async function handle(input: RouterInput, ctx: RouterContext): Promise<OutboundMessage> {
    const { phone, merchantId } = ctx;

    // Onboarding: merchantId is null
    if (merchantId === null) {
      const s = await session(phone);
      const step = s.currentStep as StepId;
      // If we're in an onboarding text step, process text input
      if (
        step === "STEP_ONBOARD_NAME" ||
        step === "STEP_ONBOARD_SHOP" ||
        step === "STEP_ONBOARD_LOCATION" ||
        step === "STEP_ONBOARD_THRESHOLD"
      ) {
        if (input.kind === "text") return onOnboardText(phone, merchantId ?? 0, input.text.trim());
        // Allow buttons during STEP_ONBOARD_THRESHOLD (the threshold choices)
        if (input.kind === "button" && step === "STEP_ONBOARD_THRESHOLD") {
          return onButton(phone, 0, input.id);
        }
        return makeOutbound({ bodyText: "Please type your answer 👤" });
      }
      if (step === "STEP_ONBOARD_CLOSING") {
        if (input.kind === "button") return onButton(phone, 0, input.id);
        return makeOutbound({ bodyText: "Please tap a button to select your closing time 👆" });
      }
      // Not yet in an onboarding step — start onboarding
      return startOnboarding(phone);
    }

    // Check for existing merchant missing threshold (one-time setup prompt)
    if (input.kind !== "button" || (input.kind === "button" && !input.id.startsWith("THRESHOLD:"))) {
      const merchant = await repo.getMerchantByPhone(phone);
      if (merchant && (!merchant.defaultReorderThreshold || merchant.defaultReorderThreshold === 0)) {
        const s = await session(phone);
        if (s.currentStep === "IDLE") {
          await repo.saveSession(phone, "STEP_ONBOARD_THRESHOLD", s.draftPayload ?? {});
          return makeOutbound({
            bodyText: "Quick setup: what stock level should trigger low-stock alerts?",
            ...thresholdList(),
          });
        }
      }
    }

    if (input.kind === "button") return onButton(phone, merchantId, input.id);
    if (input.kind === "text" && input.text != null) return onText(phone, merchantId, input.text.trim());
    return home(phone);
  }

  return { handle, onButton, onText };
}

export type Router = ReturnType<typeof createRouter>;
