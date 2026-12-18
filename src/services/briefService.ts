import type { StoreRepository } from "../db/repository.js";
import { formatNgn } from "./creditService.js";
import type { OrchestratorModel } from "../ai/orchestrator.js";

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

  /**
   * Renders an intelligent daily brief using the LLM if available.
   * Falls back to the standard render() if no model is provided.
   */
  async function renderIntelligent(dateStr?: string, model?: OrchestratorModel): Promise<string> {
    const baseText = await render(dateStr);
    if (!model) return baseText;
    const date = dateStr ?? watToday();
    const a = await repo.dailyAggregates(merchantId, date);
    const lowStock = await repo.listLowStock(merchantId);
    const openCredit = await repo.listOpenCredit(merchantId);
    const dueTomorrow = await repo.getCreditDueOn(merchantId, addDays(date, 1));

    const metricsText = [
      `Sales today: ${a.salesCount}, Revenue: ${formatNgn(a.revenueNgn)}, Expenses: ${formatNgn(a.expensesNgn)}, Profit: ${formatNgn(a.profitNgn)}`,
      a.topItems.length > 0 ? `Top seller: ${a.topItems[0].name} (${a.topItems[0].qty} sold)` : "No sales today",
      lowStock.length > 0 ? `Low stock items: ${lowStock.map((p) => p.name).join(", ")}` : "No low stock",
      openCredit.length > 0 ? `Open credit: ${openCredit.length} debts totalling ${formatNgn(a.openCreditNgn)}` : "No open credit",
      dueTomorrow.length > 0 ? `Due tomorrow: ${dueTomorrow.map((d) => `${d.debtorName} ${formatNgn(d.amountNgn)}`).join(", ")}` : "",
    ].filter(Boolean).join("\n");

    try {
      const res = await model.generateContent({
        contents: [{ role: "user", parts: [{ text: metricsText }] }],
        config: {
          systemInstruction: "You are Ntally, a friendly shop intelligence assistant. Given these business metrics, write a brief, warm, actionable closing summary in Nigerian English/Pidgin. 2-3 sentences max. Mention the top seller if any, flag low stock if any, mention outstanding credit if any. End with one recommendation.",
        },
      });
      const text = res.text?.trim();
      if (text) return text;
    } catch {
      // LLM failed — fall back to base text
    }
    return baseText;
  }

  return { render, renderIntelligent };
}

export type BriefService = ReturnType<typeof createBriefService>;
