import type { StoreRepository } from "../db/repository.js";
import { formatNgn } from "./creditService.js";

/**
 * briefService (Task 7.1, Requirements 5.1–5.3, Property 6) — assembles the
 * daily closing tally text from SQL aggregates: sales count & revenue,
 * expenses total, PROFIT (revenue − expenses), top 3 items, low stock,
 * open credit total, and cash expected tomorrow from credit due. Every naira
 * figure comes from repo.dailyAggregates (SQL) — never an LLM.
 */

const hourMs = 60 * 60 * 1000;

/** YYYY-MM-DD in West Africa Time (UTC+1). */
function watToday(): string {
  return new Date(Date.now() + hourMs).toISOString().slice(0, 10);
}

function addDays(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function createBriefService(repo: StoreRepository, merchantId: number) {
  /**
   * Renders the daily brief for a date (defaults to today, WAT).
   * Property 6: profit is exactly revenueNgn − expensesNgn from one
   * SQL aggregate over the day.
   */
  async function render(dateStr?: string): Promise<string> {
    const date = dateStr ?? watToday();
    const a = await repo.dailyAggregates(merchantId, date);
    const dueTomorrow = await repo.getCreditDueOn(merchantId, addDays(date, 1));

    const topItems =
      a.topItems.map((t) => `${t.qty} × ${t.name}`).join(", ") || "—";
    const lowStock =
      a.lowStock.map((l) => `${l.name} (${l.stockQty} left)`).join(", ") ||
      "none 🎉";
    const cashTomorrow =
      dueTomorrow
        .map((d) => `${d.debtorName} ${formatNgn(d.amountNgn)}`)
        .join(", ") || "—";
    const cashTomorrowTotal = dueTomorrow.reduce((s, d) => s + d.amountNgn, 0);

    return (
      `📊 *Today's Tally* (${date})\n` +
      `Sales: ${a.salesCount} • Revenue ${formatNgn(a.revenueNgn)}\n` +
      `Expenses: ${formatNgn(a.expensesNgn)}\n` +
      `PROFIT: ${formatNgn(a.profitNgn)}\n` +
      `Top items: ${topItems}\n` +
      `Low stock: ${lowStock}\n` +
      `Open credit: ${formatNgn(a.openCreditNgn)}\n` +
      `Cash expected tomorrow: ${cashTomorrow}` +
      (dueTomorrow.length > 1
        ? ` (total ${formatNgn(cashTomorrowTotal)})`
        : "") +
      `\n\nWell done Aunty! Owo ti wa 🎉`
    );
  }

  return { render };
}

export type BriefService = ReturnType<typeof createBriefService>;
