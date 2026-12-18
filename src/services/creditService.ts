import type {
  CreditEntry,
  CreditInput,
  StoreRepository,
} from "../db/repository.js";

/**
 * creditService — standalone Owó mi (credit) ledger + multilingual reminders
 * (Requirements 4.1–4.3, design Key Flow 3, Property 4).
 *
 * All amounts are formatted deterministically in TypeScript (no LLM ever
 * touches a naira figure). Reminder templates are hardcoded per language:
 * yoruba, hausa, pidgin (fallback for anything unknown), english.
 */

export const SHOP_NAME = "Fatima Foodstuff & Provisions";
export const SHOP_LOCATION = "Oja Oba Market, Ilorin";

export type ReminderLanguage = "yoruba" | "hausa" | "pidgin" | "english";

/** Formats an integer naira amount with thousands separators: 14500 → "₦14,500". */
export function formatNgn(n: number): string {
  const sign = n < 0 ? "-" : "";
  const digits = Math.round(Math.abs(n)).toString();
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${sign}₦${grouped}`;
}

/** Normalizes any stored language string to a known template, pidgin fallback. */
export function normalizeLanguage(raw: string | undefined): ReminderLanguage {
  const key = (raw ?? "pidgin").trim().toLowerCase();
  if (key.startsWith("yor")) return "yoruba";
  if (key.startsWith("hau")) return "hausa";
  if (key.startsWith("eng")) return "english";
  return "pidgin"; // includes "pidgin", unknown, missing
}

/** Today's date in West Africa Time (UTC+1) as YYYY-MM-DD. */
function watToday(): string {
  return new Date(Date.now() + 60 * 60 * 1000).toISOString().slice(0, 10);
}

function isOverdue(entry: Pick<CreditEntry, "dueDate">): boolean {
  return entry.dueDate < watToday();
}

interface ReminderContext {
  name: string;
  amount: string; // formatted naira
  dueDate: string;
  overdue: boolean;
}

/** Language-specific, culturally warm templates. Hardcoded — never LLM output. */
const TEMPLATES: Record<ReminderLanguage, (c: ReminderContext) => string> = {
  pidgin: (c) =>
    `Abeg ${c.name}, no forget say ${c.amount} still dey for the goods you carry from Aunty Fatima shop — ${SHOP_NAME}, ${SHOP_LOCATION}. ` +
    (c.overdue
      ? `The date wey you suppose pay don pass (${c.dueDate}) — OVERDUE. `
      : `Na ${c.dueDate} you suppose pay am. `) +
    `Abeg try send am soon, Aunty dey count on you. No be small love dey here o! 🙏`,

  yoruba: (c) =>
    `Ẹ kú àárọ̀ ${c.name} ẹgbọ́n mi! ${c.amount} ló ṣì kù lórí ọjà tí ẹ mú kúrò ní ilé ìtajà *Aunty Fatima* — ${SHOP_NAME}, ${SHOP_LOCATION}. ` +
    (c.overdue
      ? `Ọjọ́ lílọ kú (${c.dueDate}) ti kọjá tán — OVERDUE. Ẹ jọ̀wọ́ kí ẹ tọ̀ owó náà sí ọ̀nà láì ìdíwọ́.`
      : `Ọjọ́ tí owó yọrí sí ni ${c.dueDate}.`) +
    ` Ẹ ṣé púpọ̀, kí Ọlọ́run ṣì bù ẹ́ lọ́rọ̀! A dúpẹ́ fún ẹ̀jọ́ rẹ. 🙏`,

  hausa: (c) =>
    `Sannu ${c.name}, barka da zuwa! Kuna da ƙimar ${c.amount} akan kayan da kuka ɗauka daga shagon Aunty Fatima — ${SHOP_NAME}, ${SHOP_LOCATION}. ` +
    (c.overdue
      ? `Ranar biyan kuɗi (${c.dueDate}) ta wuce — OVERDUE. A ɗaukaka, a gwammada biyan kuɗi ɗan gajere.`
      : `Ranar biyan kuɗi ita ce ${c.dueDate}.`) +
    ` Na gode sosai, Allah Ya ƙara mu a lafiya. Mun girmama ku! 🙏`,

  english: (c) =>
    `Hello ${c.name}, a friendly reminder from Aunty Fatima: an outstanding balance of ${c.amount} for goods from ${SHOP_NAME}, ${SHOP_LOCATION}, is still open. ` +
    (c.overdue
      ? `The due date (${c.dueDate}) has passed — OVERDUE. Kindly arrange payment at your earliest convenience.`
      : `Payment is due on ${c.dueDate}.`) +
    ` We truly appreciate your patronage. Warm regards! 🙏`,
};

export interface CreateCreditInput {
  merchantId: number;
  debtorName: string;
  debtorPhone?: string;
  amountNgn: number;
  dueDate: string;
  preferredLanguage?: string;
  createdAt?: string;
}

export interface SettleTarget {
  id?: number;
  debtorName?: string;
}

export function createCreditService(repo: StoreRepository) {
  /** Records (or upserts, same-debtor) a standalone credit entry. Req 4.1. */
  async function create(input: CreateCreditInput): Promise<CreditEntry> {
    if (!input.debtorName || input.debtorName.trim().length < 2) {
      throw new Error("Credit entry requires a debtor name");
    }
    if (!Number.isFinite(input.amountNgn) || input.amountNgn <= 0) {
      throw new Error("Credit amount must be positive");
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.dueDate)) {
      throw new Error("Due date must be YYYY-MM-DD");
    }
    return repo.addCredit({
      merchantId: input.merchantId,
      debtorName: input.debtorName.trim(),
      debtorPhone: input.debtorPhone,
      amountNgn: Math.round(input.amountNgn),
      dueDate: input.dueDate,
      preferredLanguage: normalizeLanguage(input.preferredLanguage),
      createdAt: input.createdAt,
    });
  }

  /**
   * Settles by id or debtor name. Accepts a target object, a numeric id,
   * or a debtor-name string. Returns the number of entries settled. Req 4.3.
   */
  async function settle(merchantId: number, target: SettleTarget | number | string): Promise<number> {
    const opts: SettleTarget =
      typeof target === "number"
        ? { id: target }
        : typeof target === "string"
          ? { debtorName: target }
          : target;
    if (opts.id === undefined && !opts.debtorName) {
      throw new Error("settle requires an id or debtor name");
    }
    return repo.settleCredit(merchantId, opts);
  }

  async function listOpen(merchantId: number): Promise<CreditEntry[]> {
    return repo.listOpenCredit(merchantId);
  }

  /**
   * Renders the forwardable reminder text for an entry, in the debtor's
   * preferred language (pidgin fallback). Exact balance, never LLM. Req 4.2.
   */
  function remind(entry: CreditEntry): string {
    const lang = normalizeLanguage(entry.preferredLanguage);
    return TEMPLATES[lang]({
      name: entry.debtorName,
      amount: formatNgn(entry.amountNgn),
      dueDate: entry.dueDate,
      overdue: isOverdue(entry),
    });
  }

  /** Looks up an open entry by id and renders its reminder. */
  async function renderReminder(merchantId: number, id: number): Promise<string> {
    const open = await repo.listOpenCredit(merchantId);
    const entry = open.find((c) => c.id === id);
    if (!entry) throw new Error(`No open credit entry with id ${id}`);
    return remind(entry);
  }

  /**
   * Generates a wa.me deep link for a credit entry with a phone number,
   * carrying a pre-filled reminder text. Returns null when no phone is set.
   * Local formats are normalized: leading '0' (and bare 10-digit local
   * numbers) get the 234 country code prefixed.
   */
  function generateWaLink(entry: CreditEntry): string | null {
    if (!entry.debtorPhone) return null;
    let digits = entry.debtorPhone.replace(/\D/g, "");
    if (!digits) return null;
    if (digits.startsWith("0")) digits = `234${digits.slice(1)}`;
    else if (digits.length === 10 && /^[789]/.test(digits)) digits = `234${digits}`;
    const reminderText = remind(entry);
    return `https://wa.me/${digits}?text=${encodeURIComponent(reminderText)}`;
  }

  return { create, settle, listOpen, remind, renderReminder, generateWaLink };
}

export type CreditService = ReturnType<typeof createCreditService>;
