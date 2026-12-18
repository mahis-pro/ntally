import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp, sendDailyBriefIfActive } from "../src/index.js";
import { loadConfig } from "../src/config.js";
import { SqliteRepository } from "../src/db/repository.js";
import { createExpenseService } from "../src/services/expenseService.js";
import { createBriefService } from "../src/services/briefService.js";
import { createCreditService, formatNgn } from "../src/services/creditService.js";
import type { OrchestratorModel } from "../src/ai/orchestrator.js";
import type { FastifyInstance } from "fastify";

const PHONE = "+2348000000002";
const config = loadConfig({ ...process.env, MERCHANT_PHONE: PHONE });

let repo: SqliteRepository;
let app: FastifyInstance;
let merchantId: number;

beforeEach(async () => {
  repo = new SqliteRepository(":memory:");
  // buildApp with seedRepo=true creates the demo merchant via seedIfEmpty
  app = await buildApp(config, { repo, seedRepo: true, merchantPhone: PHONE });
  const merchant = await repo.getMerchant();
  merchantId = merchant!.id;
});

async function chat(payload: Record<string, unknown>) {
  return app.inject({ method: "POST", url: `/api/chat?phone=${encodeURIComponent(PHONE)}`, payload });
}

async function state() {
  const res = await app.inject({ method: "GET", url: `/api/state?phone=${encodeURIComponent(PHONE)}` });
  return res.json();
}

const SECTIONS = [
  /Sales: \d+ • Revenue ₦/,
  /Expenses: ₦/,
  /PROFIT: ₦/,
  /Top items: /,
  /Low stock: /,
  /Open credit: ₦/,
  /Cash expected tomorrow: /,
];

afterEach(async () => {
  await app.close();
  repo.close();
});

describe("expenseService", () => {
  it("adds a valid expense and lists it under today", async () => {
    const svc = createExpenseService(repo);
    const id = await svc.add({ merchantId, description: "Transport fuel", amountNgn: 3000 });
    expect(id).toBeGreaterThan(0);
    const today = await svc.listToday(merchantId);
    expect(today).toHaveLength(1);
    expect(today[0]).toMatchObject({ description: "Transport fuel", amountNgn: 3000 });
  });

  it("rejects an empty description and a non-positive amount", async () => {
    const svc = createExpenseService(repo);
    await expect(svc.add({ merchantId, description: "   ", amountNgn: 500 })).rejects.toThrow(/description/i);
    await expect(svc.add({ merchantId, description: "ok", amountNgn: 0 })).rejects.toThrow(/positive/i);
    await expect(svc.add({ merchantId, description: "ok", amountNgn: -10 })).rejects.toThrow(/positive/i);
  });

  it("listToday excludes expenses from previous days", async () => {
    const svc = createExpenseService(repo);
    const today = new Date(Date.now() + 60 * 60 * 1000).toISOString().slice(0, 10);
    await svc.add({ merchantId, description: "today one", amountNgn: 200, createdAt: `${today}T08:00:00Z` });
    await svc.add({
      merchantId,
      description: "old one",
      amountNgn: 100,
      createdAt: "2020-01-01T08:00:00Z",
    });
    const listed = await svc.listToday(merchantId);
    expect(listed).toHaveLength(1);
    expect(listed[0].description).toBe("today one");
  });
});

describe("briefService — Requirements 5.1–5.2, Property 6 (profit correctness)", () => {
  async function seedDay(): Promise<string> {
    // Two cash sales: 2 × RICE-PAINT (₦9,600) + 1 × SUGAR-PAINT (₦4,600)
    await repo.commitSale({ merchantId, items: [{ skuCode: "RICE-PAINT", qty: 2 }], paymentType: "CASH" });
    await repo.commitSale({ merchantId, items: [{ skuCode: "SUGAR-PAINT", qty: 1 }], paymentType: "CASH" });
    // Expenses: ₦3,000 + ₦1,200
    await repo.addExpense({ merchantId, description: "Transport fuel", amountNgn: 3000 });
    await repo.addExpense({ merchantId, description: "Nylon bags", amountNgn: 1200 });
    return createBriefService(repo, merchantId).render();
  }

  it("profit = revenue − expenses exactly (₦14,200 − ₦4,200 = ₦10,000)", async () => {
    const brief = await seedDay();
    expect(brief).toContain("Revenue " + formatNgn(14200));
    expect(brief).toContain("Expenses: " + formatNgn(4200));
    expect(brief).toContain("PROFIT: " + formatNgn(10000));
    const a = await repo.dailyAggregates(
      merchantId,
      new Date(Date.now() + 60 * 60 * 1000).toISOString().slice(0, 10),
    );
    expect(a.profitNgn).toBe(a.revenueNgn - a.expensesNgn);
  });

  it("brief contains all 7 sections plus the warm closing", async () => {
    const brief = await seedDay();
    for (const re of SECTIONS) expect(brief).toMatch(re);
    expect(brief).toContain("Well done Aunty! Owo ti wa 🎉");
  });

  it("top items are rendered as qty × name", async () => {
    const brief = await seedDay();
    expect(brief).toContain("2 × Rice (Paint Bucket)");
    expect(brief).toContain("1 × Granulated Sugar (Paint)");
  });

  it("open credit total and cash expected tomorrow come from the ledger", async () => {
    const brief = await seedDay();
    expect(brief).toContain("Open credit: " + formatNgn(22500)); // Mama Bola + Brother Tunde
    expect(brief).toContain("Cash expected tomorrow: Mama Bola " + formatNgn(14500));
  });

  it("low stock items appear in the brief", async () => {
    await seedDay();
    await repo.adjustStock(merchantId, "RICE-PAINT", -14); // 18 - 2 sold - 14 → 2 left
    const brief = await createBriefService(repo, merchantId).render();
    expect(brief).toMatch(/Low stock: .*Rice \(Paint Bucket\) \(\d+ left\)/);
  });

  /**
   * Property: for ANY random combination of daily sales and expenses, the
   * brief's PROFIT is exactly revenue − expenses from the SQL aggregate
   * (no drift, no LLM). **Validates: Requirements 5.1, 5.2**
   */
  it("PROFIT always equals revenue − expenses for random days", async () => {
    let seed = 987654321;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed;
    };
    const today = new Date(Date.now() + 60 * 60 * 1000).toISOString().slice(0, 10);
    for (let day = 0; day < 40; day++) {
      // Fresh in-memory day: use a distinct repo per iteration.
      const r = new SqliteRepository(":memory:");
      const m = await r.createMerchant({
        name: "Aunty Fatima",
        shopName: "Fatima Foodstuff & Provisions",
        location: "Oja Oba Market, Ilorin",
        phoneNumber: "+2348000000009",
        closingTime: "19:30",
      });
      for (const p of [
        { sku: "RICE-PAINT", name: "Rice (Paint Bucket)", cat: "Grains", unit: "paint", price: 4800 },
      ]) {
        await r.upsertProduct(m.id, { skuCode: p.sku, name: p.name, category: p.cat, unit: p.unit, unitPriceNgn: p.price, stockDelta: 1000 });
      }
      const qty = 1 + (rand() % 20);
      const exp1 = 1 + (rand() % 5000);
      const exp2 = 1 + (rand() % 5000);
      const created = `${today}T10:00:00Z`;
      await r.commitSale({ merchantId: m.id, items: [{ skuCode: "RICE-PAINT", qty }], paymentType: "CASH", createdAt: created });
      await r.addExpense({ merchantId: m.id, description: "a", amountNgn: exp1, createdAt: created });
      await r.addExpense({ merchantId: m.id, description: "b", amountNgn: exp2, createdAt: created });
      const a = await r.dailyAggregates(m.id, today);
      expect(a.revenueNgn).toBe(4800 * qty);
      const text = await createBriefService(r, m.id).render(today);
      expect(text).toContain("PROFIT: " + formatNgn(4800 * qty - exp1 - exp2));
      r.close();
    }
  });
});

describe("briefService.renderIntelligent (Feature 5)", () => {
  it("falls back to render() when no model is provided", async () => {
    const brief = createBriefService(repo, merchantId);
    const intelligent = await brief.renderIntelligent();
    expect(intelligent).toBe(await brief.render());
    expect(intelligent).toContain("PROFIT:");
  });

  it("returns the model's conversational summary when the model answers", async () => {
    const model: OrchestratorModel = {
      async generateContent() {
        return { text: "You try well well today — rice carry the day. Restock am abeg!" };
      },
    };
    const text = await createBriefService(repo, merchantId).renderIntelligent(undefined, model);
    expect(text).toContain("You try well well today");
  });

  it("falls back to render() when the model throws", async () => {
    const model: OrchestratorModel = {
      async generateContent() {
        throw new Error("quota exhausted");
      },
    };
    const brief = createBriefService(repo, merchantId);
    expect(await brief.renderIntelligent(undefined, model)).toBe(await brief.render());
  });

  it("sends the model summary to the LLM with the day's metrics", async () => {
    await repo.commitSale({ merchantId, items: [{ skuCode: "RICE-PAINT", qty: 1 }], paymentType: "CASH" });
    const prompts: string[] = [];
    const model: OrchestratorModel = {
      async generateContent(req) {
        prompts.push(String((req.contents[0] as { parts?: Array<{ text?: string }> })?.parts?.[0]?.text ?? ""));
        return { text: "ok" };
      },
    };
    await createBriefService(repo, merchantId).renderIntelligent(undefined, model);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("Revenue");
    expect(prompts[0]).toContain("Rice (Paint Bucket)");
  });
});

describe("expenses + tally over HTTP (POST /api/chat, GET /api/state)", () => {
  it("EXPENSE_NEW → description → amount → EXPENSE_CONFIRM saves and shows in the tally", async () => {
    // A cash sale first so the tally has revenue.
    await chat({ buttonId: "SALE_NEW" });
    await chat({ text: "2 RICE-PAINT" });
    await chat({ buttonId: "PAY:CASH" });
    await chat({ buttonId: "SALE_CONFIRM" });

    expect((await chat({ buttonId: "EXPENSE_NEW" })).json().bodyText).toMatch(/spend money on/i);
    expect((await chat({ text: "Transport fuel" })).json().bodyText).toContain("Transport fuel");
    expect((await chat({ text: "3000" })).json().bodyText).toContain("3,000");
    const confirmed = await chat({ buttonId: "EXPENSE_CONFIRM" });
    expect(confirmed.json().bodyText).toContain("saved");

    const snap = await state();
    expect(snap.todayExpenses).toHaveLength(1);
    expect(snap.todayExpenses[0]).toMatchObject({ description: "Transport fuel", amountNgn: 3000 });
    expect(snap.dailyAggregates.expensesNgn).toBe(3000);

    const tally = await chat({ buttonId: "MENU_TALLY" });
    expect(tally.statusCode).toBe(200);
    const body = tally.json().bodyText;
    expect(body).toContain("Expenses: " + formatNgn(3000));
    expect(body).toContain("PROFIT: " + formatNgn(9600 - 3000));
    expect(body).toContain("Well done Aunty! Owo ti wa 🎉");
  });

  it("CREDIT_REMIND:1 returns the creditService yoruba text with the forward hint", async () => {
    const res = await chat({ buttonId: "CREDIT_REMIND:1" });
    expect(res.statusCode).toBe(200);
    const body = res.json().bodyText;
    const bola = (await repo.listOpenCredit(merchantId)).find((c) => c.debtorName === "Mama Bola")!;
    expect(bola.amountNgn).toBe(14500);
    expect(body).toContain("Mama Bola");
    expect(body).toContain("₦14,500");
    expect(body).toContain("Forward this to Mama Bola");
    // The reminder body itself is the creditService yoruba template.
    expect(body).toContain(createCreditService(repo).remind(bola));
  });
});

describe("scheduled daily brief gating (Requirement 5.3)", () => {
  it("skips sending when the merchant was not active today, sends when active", async () => {
    const brief = createBriefService(repo, merchantId);
    const sent: string[] = [];
    const send = (t: string) => {
      sent.push(t);
    };

    // No session row yet → nothing sent.
    expect(await sendDailyBriefIfActive(repo, (d) => brief.render(d), send)).toBe(false);
    expect(sent).toHaveLength(0);

    // Merchant taps the menu (session updated_at = now).
    await chat({ buttonId: "MENU_HOME" });

    expect(await sendDailyBriefIfActive(repo, (d) => brief.render(d), send)).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("PROFIT:");
    expect(sent[0]).toContain("Well done Aunty! Owo ti wa 🎉");
  });

  it("uses the injected sender (default logs to console, WhatsApp adapter in prod)", async () => {
    await chat({ buttonId: "MENU_HOME" });
    let captured = false;
    const ok = await sendDailyBriefIfActive(
      repo,
      () => "brief",
      (t) => {
        captured = t === "brief";
      },
    );
    expect(ok).toBe(true);
    expect(captured).toBe(true);
  });
});
