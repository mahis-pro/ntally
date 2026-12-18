import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/index.js";
import { loadConfig } from "../src/config.js";
import { SqliteRepository } from "../src/db/repository.js";
import type { FastifyInstance } from "fastify";

const PHONE = "+2348000000001";
const config = loadConfig({ ...process.env, MERCHANT_PHONE: PHONE });

let repo: SqliteRepository;
let app: FastifyInstance;
let merchantId: number;

beforeEach(async () => {
  repo = new SqliteRepository(":memory:");
  app = await buildApp(config, { repo, seedRepo: true, merchantPhone: PHONE });
  const merchant = await repo.getMerchant();
  merchantId = merchant!.id;
});

async function chat(payload: Record<string, unknown>) {
  return app.inject({
    method: "POST",
    url: `/api/chat?phone=${encodeURIComponent(PHONE)}`,
    payload,
  });
}

async function state() {
  const res = await app.inject({
    method: "GET",
    url: `/api/state?phone=${encodeURIComponent(PHONE)}`,
  });
  return res.json();
}

describe("POST /api/chat", () => {
  it("MENU_HOME button returns 200 with a valid OutboundMessage list", async () => {
    const res = await chat({ buttonId: "MENU_HOME" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(typeof body.bodyText).toBe("string");
    expect(body.bodyText.length).toBeGreaterThan(0);
    expect(body.listButtonLabel).toMatch(/Menu/);
    expect(body.listSections.length).toBeGreaterThan(0);
    expect(body.listSections[0].rows.length).toBeGreaterThan(0);
  });

  it('text "menu" returns the main menu', async () => {
    const res = await chat({ text: "menu" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.listButtonLabel).toMatch(/Menu/);
    const allRows = body.listSections.flatMap((s: any) => s.rows);
    expect(allRows.some((r: any) => r.id === "SALE_NEW")).toBe(true);
  });

  it("voicePath with a missing file returns a graceful response", async () => {
    const res = await chat({ voicePath: "/tmp/does-not-exist.ogg" });
    expect(res.statusCode).toBe(200);
    // Should return a menu since no Gemini key
    expect(res.json().listButtonLabel).toMatch(/Menu/);
  });

  it("imageBase64 with no GEMINI_API_KEY degrades to the menu", async () => {
    const res = await chat({ imageBase64: "aGVsbG8=" });
    expect(res.statusCode).toBe(200);
    expect(res.json().listButtonLabel).toMatch(/Menu/);
  });

  it("rejects an empty body with 400", async () => {
    const res = await chat({});
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("Invalid body");
  });

  it("rejects text and buttonId together with 400", async () => {
    const res = await chat({ text: "menu", buttonId: "MENU_HOME" });
    expect(res.statusCode).toBe(400);
  });

  it("rejects unknown extra fields with 400", async () => {
    const res = await chat({ buttonId: "MENU_HOME", bogus: 1 });
    expect(res.statusCode).toBe(400);
  });

  it("rejects non-string text with 400", async () => {
    const res = await chat({ text: 42 });
    expect(res.statusCode).toBe(400);
  });
});

describe("credit flow over HTTP", () => {
  it("CREDIT_NEW → name → amount → DUE:TOMORROW → LANG:YORUBA creates an open entry and resets to IDLE", async () => {
    const openBefore = (await state()).openCredit.length;

    expect((await chat({ buttonId: "CREDIT_NEW" })).json().bodyText).toMatch(/name/i);
    expect((await chat({ text: "Sister Ngozi" })).json().bodyText).toMatch(/Ngozi/);
    // Extended flow: the debtor's WhatsApp number is collected next (skippable).
    expect((await chat({ buttonId: "PHONE_SKIP" })).json().bodyText).toMatch(/how much/i);
    const amountRes = await chat({ text: "5000" });
    expect(amountRes.json().bodyText).toMatch(/5,000|5000/);

    let s = (await state()).chatSession;
    expect(s.currentStep).toBe("STEP_CREDIT_DUE");

    expect((await chat({ buttonId: "DUE:TOMORROW" })).json().bodyText).toMatch(/language/i);
    s = (await state()).chatSession;
    expect(s.currentStep).toBe("STEP_CREDIT_LANG");

    const finalRes = await chat({ buttonId: "LANG:YORUBA" });
    expect(finalRes.statusCode).toBe(200);
    expect(finalRes.json().bodyText).toMatch(/Ngozi/);

    const snap = await state();
    expect(snap.openCredit.length).toBe(openBefore + 1);
    const entry = snap.openCredit.find((c: any) => c.debtorName === "Sister Ngozi");
    expect(entry.amountNgn).toBe(5000);
    expect(entry.preferredLanguage).toBe("yoruba");
    expect(snap.chatSession.currentStep).toBe("IDLE");
  });
});

describe("sale flow over HTTP", () => {
  it("SALE_NEW → items → PAY:CASH → SALE_CONFIRM commits and decrements stock", async () => {
    await chat({ buttonId: "SALE_NEW" });
    await chat({ text: "2 RICE-PAINT" });
    await chat({ buttonId: "PAY:CASH" });
    const confirm = await chat({ buttonId: "SALE_CONFIRM" });
    expect(confirm.statusCode).toBe(200);
    expect(confirm.json().bodyText).toMatch(/9,600/);

    const snap = await state();
    const rice = snap.products.find((p: any) => p.sku === "RICE-PAINT");
    expect(rice.stock).toBe(16);
    expect(snap.todaySales).toHaveLength(1);
    expect(snap.todaySales[0].totalNgn).toBe(9600);
    expect(snap.dailyAggregates.salesCount).toBe(1);
    expect(snap.chatSession.currentStep).toBe("IDLE");
  });
});

describe("GET /api/state", () => {
  it("returns a compact snapshot with seeded data", async () => {
    const snap = await state();
    expect(snap.merchant.name).toBe("Aunty Fatima");
    expect(snap.products).toHaveLength(15);
    const rice = snap.products.find((p: any) => p.sku === "RICE-PAINT");
    expect(rice).toMatchObject({ name: "Rice (Paint Bucket)", price: 4800, stock: 18, threshold: 5 });
    expect(snap.openCredit).toHaveLength(2);
    expect(snap.chatSession.currentStep).toBe("IDLE");
    expect(snap.dailyAggregates.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("returns 404 for an unknown phone", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/state?phone=${encodeURIComponent("+2340000000099")}`,
    });
    expect(res.statusCode).toBe(404);
  });

  it("reflects today's expenses", async () => {
    await repo.addExpense({ merchantId, description: "transport", amountNgn: 500 });
    const snap = await state();
    expect(snap.todayExpenses).toHaveLength(1);
    expect(snap.todayExpenses[0]).toMatchObject({ description: "transport", amountNgn: 500 });
    expect(snap.dailyAggregates.expensesNgn).toBe(500);
  });
});

afterEach(async () => {
  await app.close();
  repo.close();
});
