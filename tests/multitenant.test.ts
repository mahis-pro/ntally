import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/index.js";
import { loadConfig } from "../src/config.js";
import { SqliteRepository } from "../src/db/repository.js";
import type { FastifyInstance } from "fastify";

/**
 * Multi-tenant isolation tests (Requirement 12.1).
 *
 * Two merchants onboarded via /api/chat?phone= with different phones:
 * - Each ends up with 15 independent products.
 * - Sales, credit and tally do NOT bleed between merchants.
 * - Full onboarding flow via HTTP (name → shop → location → home menu).
 */

const PHONE_A = "+2341000000001";
const PHONE_B = "+2342000000002";

const config = loadConfig({ ...process.env });

let repo: SqliteRepository;
let app: FastifyInstance;

beforeEach(async () => {
  repo = new SqliteRepository(":memory:");
  // No seedRepo — start empty to test onboarding from scratch
  app = await buildApp(config, { repo });
});

afterEach(async () => {
  await app.close();
  repo.close();
});

function chat(phone: string, payload: Record<string, unknown>) {
  return app.inject({
    method: "POST",
    url: `/api/chat?phone=${encodeURIComponent(phone)}`,
    payload,
  });
}

function state(phone: string) {
  return app.inject({ method: "GET", url: `/api/state?phone=${encodeURIComponent(phone)}` });
}

// ---------------------------------------------------------------------------
// Onboarding flow
// ---------------------------------------------------------------------------

describe("onboarding flow", () => {
  it("unknown phone triggers the welcome message asking for name", async () => {
    const res = await chat(PHONE_A, { text: "hello" });
    expect(res.statusCode).toBe(200);
    expect(res.json().bodyText).toContain("Welcome to Ntally");
    expect(res.json().bodyText).toContain("name");
  });

  it("completes full onboarding: name → shop → location → home menu with 15 products", async () => {
    // Step 1: First contact — welcome message
    let res = await chat(PHONE_A, { text: "hello" });
    expect(res.json().bodyText).toContain("Welcome to Ntally");

    // Step 2: Provide name
    res = await chat(PHONE_A, { text: "Mama Ada" });
    expect(res.json().bodyText).toContain("Mama Ada");
    expect(res.json().bodyText).toContain("shop name");

    // Step 3: Provide shop name
    res = await chat(PHONE_A, { text: "Ada Fresh Goods" });
    expect(res.json().bodyText).toContain("market or area");

    // Step 4: Provide location → extended onboarding asks the alert threshold
    res = await chat(PHONE_A, { text: "Bodija Market, Ibadan" });
    expect(res.json().bodyText).toContain("stock level");
    expect(res.json().listSections).toBeDefined();

    // Step 5: Threshold tap → closing-time question
    res = await chat(PHONE_A, { buttonId: "THRESHOLD:10" });
    expect(res.json().bodyText).toContain("close your shop");
    expect(await repo.getMerchantByPhone(PHONE_A)).toBeNull(); // not created yet

    // Step 6: Closing-time tap → merchant created + 15 products seeded
    res = await chat(PHONE_A, { buttonId: "CLOSE:SKIP" });
    expect(res.json().bodyText).toContain("You're all set");
    expect(res.json().bodyText).toContain("Mama Ada");
    expect(res.json().bodyText).toContain("Ada Fresh Goods");
    expect(res.json().bodyText).toContain("15 starter products");
    // Should show the home menu
    expect(res.json().listSections).toBeDefined();

    // Merchant now exists — threshold + closing time persisted
    const merchant = await repo.getMerchantByPhone(PHONE_A);
    expect(merchant).not.toBeNull();
    expect(merchant!.name).toBe("Mama Ada");
    expect(merchant!.shopName).toBe("Ada Fresh Goods");
    expect(merchant!.location).toBe("Bodija Market, Ibadan");
    expect(merchant!.defaultReorderThreshold).toBe(10);
    expect(merchant!.closingTime).toBe("19:30"); // CLOSE:SKIP default
    const products = await repo.listProducts(merchant!.id);
    expect(products).toHaveLength(15);
    // Every seeded product uses the merchant-wide threshold chosen in onboarding.
    for (const p of products) expect(p.reorderThreshold).toBe(10);
  });

  it("button during onboarding prompts to type text instead", async () => {
    // First contact starts onboarding
    await chat(PHONE_A, { text: "hi" });
    // Try tapping a button during onboarding
    const res = await chat(PHONE_A, { buttonId: "MENU_HOME" });
    expect(res.statusCode).toBe(200);
    // Should prompt to type (not crash)
    expect(res.json().bodyText).toBeTruthy();
    // Should NOT have created a merchant
    expect(await repo.getMerchantByPhone(PHONE_A)).toBeNull();
  });

  it("onboarding validates name length", async () => {
    await chat(PHONE_A, { text: "hi" }); // welcome
    const res = await chat(PHONE_A, { text: "A" }); // too short
    expect(res.json().bodyText).toContain("name");
    expect(await repo.getMerchantByPhone(PHONE_A)).toBeNull();
  });

  it("two merchants onboard independently on the same DB", async () => {
    // Onboard merchant A
    await chat(PHONE_A, { text: "hi" });
    await chat(PHONE_A, { text: "Mama Ada" });
    await chat(PHONE_A, { text: "Ada Fresh Goods" });
    await chat(PHONE_A, { text: "Bodija, Ibadan" });
    await chat(PHONE_A, { buttonId: "THRESHOLD:5" });
    await chat(PHONE_A, { buttonId: "CLOSE:19:00" });

    // Onboard merchant B
    await chat(PHONE_B, { text: "howdy" });
    await chat(PHONE_B, { text: "Uncle Chidi" });
    await chat(PHONE_B, { text: "Chidi Super Store" });
    await chat(PHONE_B, { text: "Onitsha Main Market" });
    await chat(PHONE_B, { buttonId: "THRESHOLD:5" });
    await chat(PHONE_B, { buttonId: "CLOSE:19:00" });

    const mA = await repo.getMerchantByPhone(PHONE_A);
    const mB = await repo.getMerchantByPhone(PHONE_B);
    expect(mA).not.toBeNull();
    expect(mB).not.toBeNull();
    expect(mA!.id).not.toBe(mB!.id);
    expect(mA!.name).toBe("Mama Ada");
    expect(mB!.name).toBe("Uncle Chidi");
  });
});

// ---------------------------------------------------------------------------
// Product isolation
// ---------------------------------------------------------------------------

describe("product isolation between merchants", () => {
  async function onboardBoth() {
    // A
    await chat(PHONE_A, { text: "hi" });
    await chat(PHONE_A, { text: "Mama Ada" });
    await chat(PHONE_A, { text: "Ada Fresh Goods" });
    await chat(PHONE_A, { text: "Bodija, Ibadan" });
    await chat(PHONE_A, { buttonId: "THRESHOLD:5" });
    await chat(PHONE_A, { buttonId: "CLOSE:19:00" });
    // B
    await chat(PHONE_B, { text: "howdy" });
    await chat(PHONE_B, { text: "Uncle Chidi" });
    await chat(PHONE_B, { text: "Chidi Super Store" });
    await chat(PHONE_B, { text: "Onitsha Main Market" });
    await chat(PHONE_B, { buttonId: "THRESHOLD:5" });
    await chat(PHONE_B, { buttonId: "CLOSE:19:00" });
  }

  it("each merchant gets exactly 15 starter products", async () => {
    await onboardBoth();
    const mA = await repo.getMerchantByPhone(PHONE_A);
    const mB = await repo.getMerchantByPhone(PHONE_B);
    expect(await repo.listProducts(mA!.id)).toHaveLength(15);
    expect(await repo.listProducts(mB!.id)).toHaveLength(15);
  });

  it("products belong only to their own merchant (no cross-contamination)", async () => {
    await onboardBoth();
    const mA = await repo.getMerchantByPhone(PHONE_A);
    const mB = await repo.getMerchantByPhone(PHONE_B);
    const pA = await repo.listProducts(mA!.id);
    const pB = await repo.listProducts(mB!.id);
    for (const p of pA) expect(p.merchantId).toBe(mA!.id);
    for (const p of pB) expect(p.merchantId).toBe(mB!.id);
  });

  it("adjusting stock for A does not affect B", async () => {
    await onboardBoth();
    const mA = await repo.getMerchantByPhone(PHONE_A);
    const mB = await repo.getMerchantByPhone(PHONE_B);
    await repo.adjustStock(mA!.id, "RICE-PAINT", -5);
    const riceA = await repo.getProductBySku(mA!.id, "RICE-PAINT");
    const riceB = await repo.getProductBySku(mB!.id, "RICE-PAINT");
    expect(riceA!.stockQty).toBe(13); // 18 - 5
    expect(riceB!.stockQty).toBe(18); // unchanged
  });

  it("/api/state?phone= returns each merchant's own products", async () => {
    await onboardBoth();
    const stateA = (await state(PHONE_A)).json();
    const stateB = (await state(PHONE_B)).json();
    expect(stateA.products).toHaveLength(15);
    expect(stateB.products).toHaveLength(15);
    expect(stateA.merchant.phoneNumber).toBe(PHONE_A);
    expect(stateB.merchant.phoneNumber).toBe(PHONE_B);
  });

  it("/api/state returns 404 for an unknown phone", async () => {
    const res = await state("+2349000000099");
    expect(res.statusCode).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// Sales isolation
// ---------------------------------------------------------------------------

describe("sales isolation", () => {
  let mAId: number;
  let mBId: number;

  beforeEach(async () => {
    // Onboard both merchants
    await chat(PHONE_A, { text: "hi" });
    await chat(PHONE_A, { text: "Mama Ada" });
    await chat(PHONE_A, { text: "Ada Fresh Goods" });
    await chat(PHONE_A, { text: "Bodija, Ibadan" });
    await chat(PHONE_A, { buttonId: "THRESHOLD:5" });
    await chat(PHONE_A, { buttonId: "CLOSE:19:00" });
    await chat(PHONE_B, { text: "howdy" });
    await chat(PHONE_B, { text: "Uncle Chidi" });
    await chat(PHONE_B, { text: "Chidi Super Store" });
    await chat(PHONE_B, { text: "Onitsha Main Market" });
    await chat(PHONE_B, { buttonId: "THRESHOLD:5" });
    await chat(PHONE_B, { buttonId: "CLOSE:19:00" });
    mAId = (await repo.getMerchantByPhone(PHONE_A))!.id;
    mBId = (await repo.getMerchantByPhone(PHONE_B))!.id;
  });

  it("a sale by merchant A does not appear in merchant B's tally", async () => {
    const today = new Date(Date.now() + 60 * 60 * 1000).toISOString().slice(0, 10);

    // Merchant A makes a sale
    await repo.commitSale({
      merchantId: mAId,
      items: [{ skuCode: "RICE-PAINT", qty: 2 }],
      paymentType: "CASH",
    });

    const aggA = await repo.dailyAggregates(mAId, today);
    const aggB = await repo.dailyAggregates(mBId, today);

    expect(aggA.salesCount).toBe(1);
    expect(aggA.revenueNgn).toBe(9600);
    expect(aggB.salesCount).toBe(0);
    expect(aggB.revenueNgn).toBe(0);
  });

  it("sales via /api/chat?phone= are scoped to that merchant", async () => {
    // Merchant A makes a sale
    await chat(PHONE_A, { buttonId: "SALE_NEW" });
    await chat(PHONE_A, { text: "1 RICE-PAINT" });
    await chat(PHONE_A, { buttonId: "PAY:CASH" });
    await chat(PHONE_A, { buttonId: "SALE_CONFIRM" });

    const today = new Date(Date.now() + 60 * 60 * 1000).toISOString().slice(0, 10);
    const salesA = await repo.listSales(mAId, today, today);
    const salesB = await repo.listSales(mBId, today, today);
    expect(salesA).toHaveLength(1);
    expect(salesB).toHaveLength(0);

    // B's stock unchanged
    const riceB = await repo.getProductBySku(mBId, "RICE-PAINT");
    expect(riceB!.stockQty).toBe(18); // untouched
  });

  it("stock only decrements for the merchant making the sale", async () => {
    await chat(PHONE_A, { buttonId: "SALE_NEW" });
    await chat(PHONE_A, { text: "3 RICE-PAINT" });
    await chat(PHONE_A, { buttonId: "PAY:CASH" });
    await chat(PHONE_A, { buttonId: "SALE_CONFIRM" });

    const riceA = await repo.getProductBySku(mAId, "RICE-PAINT");
    const riceB = await repo.getProductBySku(mBId, "RICE-PAINT");
    expect(riceA!.stockQty).toBe(15); // 18 - 3
    expect(riceB!.stockQty).toBe(18); // unchanged
  });
});

// ---------------------------------------------------------------------------
// Credit isolation
// ---------------------------------------------------------------------------

describe("credit isolation", () => {
  let mAId: number;
  let mBId: number;

  beforeEach(async () => {
    await chat(PHONE_A, { text: "hi" });
    await chat(PHONE_A, { text: "Mama Ada" });
    await chat(PHONE_A, { text: "Ada Fresh Goods" });
    await chat(PHONE_A, { text: "Bodija, Ibadan" });
    await chat(PHONE_A, { buttonId: "THRESHOLD:5" });
    await chat(PHONE_A, { buttonId: "CLOSE:19:00" });
    await chat(PHONE_B, { text: "howdy" });
    await chat(PHONE_B, { text: "Uncle Chidi" });
    await chat(PHONE_B, { text: "Chidi Super Store" });
    await chat(PHONE_B, { text: "Onitsha Main Market" });
    await chat(PHONE_B, { buttonId: "THRESHOLD:5" });
    await chat(PHONE_B, { buttonId: "CLOSE:19:00" });
    mAId = (await repo.getMerchantByPhone(PHONE_A))!.id;
    mBId = (await repo.getMerchantByPhone(PHONE_B))!.id;
  });

  it("credit created for merchant A is not visible to merchant B", async () => {
    await repo.addCredit({
      merchantId: mAId,
      debtorName: "Iya Risi",
      amountNgn: 5000,
      dueDate: new Date(Date.now() + 7 * 86400 * 1000).toISOString().slice(0, 10),
    });

    const openA = await repo.listOpenCredit(mAId);
    const openB = await repo.listOpenCredit(mBId);

    expect(openA.map((c) => c.debtorName)).toContain("Iya Risi");
    expect(openB.map((c) => c.debtorName)).not.toContain("Iya Risi");
    expect(openB).toHaveLength(0);
  });

  it("settleCredit for A does not affect B's ledger", async () => {
    // Add same debtor name to both
    const dueDate = new Date(Date.now() + 7 * 86400 * 1000).toISOString().slice(0, 10);
    await repo.addCredit({ merchantId: mAId, debtorName: "Shared Name", amountNgn: 3000, dueDate });
    await repo.addCredit({ merchantId: mBId, debtorName: "Shared Name", amountNgn: 7000, dueDate });

    // Settle A's entry
    await repo.settleCredit(mAId, { debtorName: "Shared Name" });

    expect(await repo.listOpenCredit(mAId)).toHaveLength(0);
    const openB = await repo.listOpenCredit(mBId);
    expect(openB).toHaveLength(1);
    expect(openB[0].amountNgn).toBe(7000);
  });
});

// ---------------------------------------------------------------------------
// Tally isolation
// ---------------------------------------------------------------------------

describe("tally (daily aggregates) isolation", () => {
  let mAId: number;
  let mBId: number;

  beforeEach(async () => {
    await chat(PHONE_A, { text: "hi" });
    await chat(PHONE_A, { text: "Mama Ada" });
    await chat(PHONE_A, { text: "Ada Fresh Goods" });
    await chat(PHONE_A, { text: "Bodija, Ibadan" });
    await chat(PHONE_A, { buttonId: "THRESHOLD:5" });
    await chat(PHONE_A, { buttonId: "CLOSE:19:00" });
    await chat(PHONE_B, { text: "howdy" });
    await chat(PHONE_B, { text: "Uncle Chidi" });
    await chat(PHONE_B, { text: "Chidi Super Store" });
    await chat(PHONE_B, { text: "Onitsha Main Market" });
    await chat(PHONE_B, { buttonId: "THRESHOLD:5" });
    await chat(PHONE_B, { buttonId: "CLOSE:19:00" });
    mAId = (await repo.getMerchantByPhone(PHONE_A))!.id;
    mBId = (await repo.getMerchantByPhone(PHONE_B))!.id;
  });

  it("each merchant's tally via /api/chat?phone= shows only their own data", async () => {
    // A: sell 2 RICE-PAINT, expense 500
    await chat(PHONE_A, { buttonId: "SALE_NEW" });
    await chat(PHONE_A, { text: "2 RICE-PAINT" });
    await chat(PHONE_A, { buttonId: "PAY:CASH" });
    await chat(PHONE_A, { buttonId: "SALE_CONFIRM" });

    // B: sell 1 OIL-1L, expense 1000
    await repo.addExpense({ merchantId: mBId, description: "transport", amountNgn: 1000 });

    const tallyA = await chat(PHONE_A, { buttonId: "MENU_TALLY" });
    const tallyB = await chat(PHONE_B, { buttonId: "MENU_TALLY" });

    const bodyA = tallyA.json().bodyText;
    const bodyB = tallyB.json().bodyText;

    // A has revenue, B has expenses
    expect(bodyA).toContain("₦9,600");     // 2 × RICE-PAINT
    expect(bodyA).toContain("PROFIT: ₦9,600");
    expect(bodyB).toContain("₦1,000");    // expense
    expect(bodyB).toContain("PROFIT: -₦1,000");

    // A's revenue does not appear in B's tally
    expect(bodyB).not.toContain("Rice (Paint Bucket)");
  });

  it("expenses from A do not appear in B's daily aggregates", async () => {
    const today = new Date(Date.now() + 60 * 60 * 1000).toISOString().slice(0, 10);
    await repo.addExpense({ merchantId: mAId, description: "transport", amountNgn: 2000 });

    const aggA = await repo.dailyAggregates(mAId, today);
    const aggB = await repo.dailyAggregates(mBId, today);
    expect(aggA.expensesNgn).toBe(2000);
    expect(aggB.expensesNgn).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Session isolation
// ---------------------------------------------------------------------------

describe("session isolation", () => {
  it("two merchants have independent session states", async () => {
    // Onboard A and B
    await chat(PHONE_A, { text: "hi" });
    await chat(PHONE_A, { text: "Mama Ada" });
    await chat(PHONE_A, { text: "Ada Fresh Goods" });
    await chat(PHONE_A, { text: "Bodija, Ibadan" });
    await chat(PHONE_A, { buttonId: "THRESHOLD:5" });
    await chat(PHONE_A, { buttonId: "CLOSE:19:00" });
    await chat(PHONE_B, { text: "howdy" });
    await chat(PHONE_B, { text: "Uncle Chidi" });
    await chat(PHONE_B, { text: "Chidi Super Store" });
    await chat(PHONE_B, { text: "Onitsha Main Market" });
    await chat(PHONE_B, { buttonId: "THRESHOLD:5" });
    await chat(PHONE_B, { buttonId: "CLOSE:19:00" });

    // A starts a sale
    await chat(PHONE_A, { buttonId: "SALE_NEW" });
    expect((await repo.getSession(PHONE_A))?.currentStep).toBe("STEP_SALE_ITEMS");

    // B is in IDLE
    expect((await repo.getSession(PHONE_B))?.currentStep).toBe("IDLE");

    // B starts credit — should not affect A's session
    await chat(PHONE_B, { buttonId: "CREDIT_NEW" });
    expect((await repo.getSession(PHONE_A))?.currentStep).toBe("STEP_SALE_ITEMS");
    expect((await repo.getSession(PHONE_B))?.currentStep).toBe("STEP_CREDIT_NAME");
  });
});
