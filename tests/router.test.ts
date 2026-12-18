import { describe, it, expect, beforeEach } from "vitest";
import { SqliteRepository, type StoreRepository, type CommitSaleInput } from "../src/db/repository.js";
import { seedIfEmpty } from "../src/db/seed.js";
import { createRouter, type Router, type RouterInput, type RouterContext } from "../src/router/actionRouter.js";
import { SaleRejectedError } from "../src/services/salesService.js";
import type { OutboundMessage } from "../src/types.js";

const PHONE = "+2348000000000";

interface Harness {
  repo: StoreRepository;
  router: Router;
  merchantId: number;
  saleCalls: CommitSaleInput[];
  expenseCalls: { merchantId: number; description: string; amountNgn: number }[];
  remindTexts: string[];
}

function ctx(h: Harness): RouterContext {
  return { phone: PHONE, merchantId: h.merchantId };
}

function tap(h: Harness, id: string) {
  return h.router.handle({ kind: "button", id } as RouterInput, ctx(h));
}

/** Default port result: no low-stock crossings, plain cash sale. */
function defaultSaleResult() {
  return { saleId: 99, totalNgn: 9600, lowStockAlerts: [] as string[] };
}

async function build(
  extraRepo?: StoreRepository,
  commitImpl?: (input: CommitSaleInput) => Promise<any> | any,
): Promise<Harness> {
  const repo = extraRepo ?? new SqliteRepository(":memory:");
  await seedIfEmpty(repo, PHONE);
  const merchant = await repo.getMerchant();
  const merchantId = merchant!.id;

  const saleCalls: CommitSaleInput[] = [];
  const expenseCalls: { merchantId: number; description: string; amountNgn: number }[] = [];
  const remindTexts: string[] = [];

  const commit = commitImpl ?? (() => defaultSaleResult());

  const router = createRouter({
    repo,
    salePort: {
      commit: (input) => {
        saleCalls.push(input);
        return commit(input);
      },
    },
    expensePort: {
      add: async (input) => {
        expenseCalls.push(input);
        return 42;
      },
    },
    creditPort: {
      remind: (entry) => {
        remindTexts.push(entry.debtorName);
        const amount = entry.amountNgn.toLocaleString("en-NG");
        return `Wahala dey: ${entry.debtorName} owe ₦${amount}. Biko pay before ${entry.dueDate}.`;
      },
    },
  });
  return { repo, router, merchantId, saleCalls, expenseCalls, remindTexts };
}

const btn = (m: OutboundMessage, id: string) =>
  m.buttons?.some((b) => b.id === id);

const row = (m: OutboundMessage, id: string) =>
  m.listSections?.flatMap((s) => s.rows).find((r) => r.id === id);

async function draftOf(repo: StoreRepository): Promise<any> {
  return (await repo.getSession(PHONE))?.draftPayload;
}

let h: Harness;
beforeEach(async () => {
  h = await build();
});

describe("home menu", () => {
  it("renders the three menu entries plus new-entry rows", async () => {
    const m = await tap(h, "MENU_HOME");
    expect(m.listButtonLabel).toBeTruthy();
    expect(row(m, "MENU_STOCK")).toBeTruthy();
    expect(row(m, "MENU_CREDIT")).toBeTruthy();
    expect(row(m, "MENU_TALLY")).toBeTruthy();
    expect(row(m, "SALE_NEW")).toBeTruthy();
    expect(row(m, "CREDIT_NEW")).toBeTruthy();
    expect(row(m, "EXPENSE_NEW")).toBeTruthy();
  });

  it("resets the session to IDLE", async () => {
    await h.router.handle({ kind: "text", text: "Sister Ayo" }, ctx(h)).catch(() => {});
    await tap(h, "CREDIT_NEW");
    await h.router.handle({ kind: "text", text: "Sister Ayo" }, ctx(h));
    await tap(h, "MENU_HOME");
    expect((await h.repo.getSession(PHONE))?.currentStep).toBe("IDLE");
  });
});

describe("stock menu", () => {
  it("lists the first 9 seeded products (WhatsApp 10-row list cap) plus the Add Stock action", async () => {
    const m = await tap(h, "MENU_STOCK");
    const rows = m.listSections!.flatMap((s) => s.rows);
    expect(rows.filter((r) => r.id.startsWith("STOCK_VIEW:")).length).toBe(9);
    expect(row(m, "STOCK_VIEW:RICE-50KG")?.description).toContain("₦78,000");
    expect(row(m, "STOCK_VIEW:RICE-PAINT")).toBeUndefined(); // beyond the 9-row cap
    expect(row(m, "STOCK_ADD")).toBeTruthy();
    expect(m.bodyText).toContain("showing first 9");
    expect(m.listSections!.length).toBe(2); // Products + Actions
  });

  it("STOCK_VIEW shows detail with Add Stock and Menu buttons", async () => {
    const m = await tap(h, "STOCK_VIEW:RICE-PAINT");
    expect(m.bodyText).toContain("Rice (Paint Bucket)");
    expect(m.buttons?.some(b => b.id.startsWith("STOCK_QTY:"))).toBe(true);
    expect(btn(m, "MENU_HOME")).toBe(true);
  });

  it("STOCK_ADD returns the free-text restock stub", async () => {
    const m = await tap(h, "STOCK_ADD");
    expect(m.bodyText).toContain("RICE-PAINT +10");
    expect((await h.repo.getSession(PHONE))?.currentStep).toBe("IDLE");
  });
});

describe("credit ledger", () => {
  it("MENU_CREDIT lists seeded open debts with view rows", async () => {
    const m = await tap(h, "MENU_CREDIT");
    expect(row(m, "CREDIT_VIEW:1")).toBeTruthy();
    expect(row(m, "CREDIT_VIEW:2")).toBeTruthy();
    expect(row(m, "CREDIT_NEW")).toBeTruthy();
  });

  it("CREDIT_VIEW shows card with Remind, Mark Paid and Menu buttons", async () => {
    const m = await tap(h, "CREDIT_VIEW:1");
    expect(m.bodyText).toContain("Mama Bola");
    expect(m.bodyText).toContain("₦14,500");
    expect(btn(m, "CREDIT_REMIND:1")).toBe(true);
    expect(btn(m, "CREDIT_SETTLE:1")).toBe(true);
    expect(btn(m, "MENU_HOME")).toBe(true);
  });

  it("CREDIT_SETTLE settles the debt in the repo and confirms", async () => {
    const before = (await h.repo.listOpenCredit(h.merchantId)).length;
    const m = await tap(h, "CREDIT_SETTLE:2");
    expect(m.bodyText).toContain("Brother Tunde");
    expect((await h.repo.listOpenCredit(h.merchantId)).length).toBe(before - 1);
    expect((await h.repo.listOpenCredit(h.merchantId)).some((c) => c.debtorName === "Brother Tunde")).toBe(false);
  });

  it("CREDIT_REMIND returns the forwardable reminder text via the port", async () => {
    const m = await tap(h, "CREDIT_REMIND:1");
    expect(m.bodyText).toContain("₦14,500");
    expect(m.bodyText).toContain("Mama Bola");
    expect(h.remindTexts).toEqual(["Mama Bola"]);
  });

  it("full CREDIT_NEW guided flow commits via repo and returns action card", async () => {
    await tap(h, "CREDIT_NEW");
    let m = await h.router.handle({ kind: "text", text: "Sister Ayo" }, ctx(h));
    // Extended flow: the debtor's WhatsApp number is collected before the amount.
    expect(m.bodyText).toContain("WhatsApp number");
    m = await tap(h, "PHONE_SKIP");
    expect(m.bodyText).toContain("owe how much");
    expect(await draftOf(h.repo)).toMatchObject({ debtorName: "Sister Ayo" });

    m = await h.router.handle({ kind: "text", text: "5000" }, ctx(h));
    expect(m.buttons?.map((b) => b.id)).toContain("DUE:TOMORROW");
    expect(await draftOf(h.repo)).toMatchObject({ debtorName: "Sister Ayo", amountNgn: 5000 });

    m = await tap(h, "DUE:TOMORROW");
    expect(m.bodyText).toContain("language");
    // WAT tomorrow = date at (now + 25h) — matches addDays(watToday(), 1).
    const tomorrow = new Date(Date.now() + 25 * 3600 * 1000).toISOString().slice(0, 10);
    expect(await draftOf(h.repo)).toMatchObject({ debtorName: "Sister Ayo", amountNgn: 5000, dueDate: tomorrow });

    m = await tap(h, "LANG:YORUBA");
    const entry = (await h.repo.listOpenCredit(h.merchantId)).find((c) => c.debtorName === "Sister Ayo");
    expect(entry).toMatchObject({ amountNgn: 5000, dueDate: tomorrow, preferredLanguage: "yoruba", status: "OPEN" });
    expect(btn(m, `CREDIT_REMIND:${entry!.id}`)).toBe(true);
    expect(btn(m, `CREDIT_SETTLE:${entry!.id}`)).toBe(true);
    expect(btn(m, "MENU_HOME")).toBe(true);
    expect((await h.repo.getSession(PHONE))?.currentStep).toBe("IDLE");
  });

  it("guards step context: bad amount text re-asks instead of hitting free text", async () => {
    await tap(h, "CREDIT_NEW");
    await h.router.handle({ kind: "text", text: "Sister Ayo" }, ctx(h));
    // Phone step: a typed number is stored, then a bad amount re-asks.
    let m = await h.router.handle({ kind: "text", text: "+2348012345678" }, ctx(h));
    expect(m.bodyText).toContain("owe how much");
    expect(await draftOf(h.repo)).toMatchObject({ debtorName: "Sister Ayo", debtorPhone: "+2348012345678" });
    m = await h.router.handle({ kind: "text", text: "abc" }, ctx(h));
    expect(m.bodyText).toContain("naira");
    expect(await draftOf(h.repo)).not.toHaveProperty("amountNgn");
  });

  it("STEP_CREDIT_PHONE rejects short numbers and keeps the draft intact", async () => {
    await tap(h, "CREDIT_NEW");
    await h.router.handle({ kind: "text", text: "Sister Ayo" }, ctx(h));
    const m = await h.router.handle({ kind: "text", text: "12345" }, ctx(h));
    expect(m.bodyText).toContain("phone number");
    expect(await draftOf(h.repo)).not.toHaveProperty("debtorPhone");
  });
});

describe("sale flow", () => {
  it("parses '2 RICE-PAINT', asks payment, confirms and calls the sale port", async () => {
    await tap(h, "SALE_NEW");
    let m = await h.router.handle({ kind: "text", text: "2 RICE-PAINT" }, ctx(h));
    expect(m.buttons?.map((b) => b.id)).toContain("PAY:CASH");

    m = await tap(h, "PAY:CASH");
    expect(m.bodyText).toContain("₦9,600");
    expect(m.buttons?.map((b) => b.id)).toContain("SALE_CONFIRM");

    const stockBefore = (await h.repo.getProductBySku(h.merchantId, "RICE-PAINT"))!.stockQty;
    m = await tap(h, "SALE_CONFIRM");
    expect(h.saleCalls).toEqual([
      expect.objectContaining({ items: [{ skuCode: "RICE-PAINT", qty: 2 }], paymentType: "CASH", debtorName: undefined }),
    ]);
    expect(m.bodyText).toContain("₦9,600");
    // Port is a stub — repo untouched until Task 5 wiring.
    expect((await h.repo.getProductBySku(h.merchantId, "RICE-PAINT"))!.stockQty).toBe(stockBefore);
    expect((await h.repo.getSession(PHONE))?.currentStep).toBe("IDLE");
  });

  it("credit sale asks for debtor name then commits with it", async () => {
    await tap(h, "SALE_NEW");
    await h.router.handle({ kind: "text", text: "1 GARRI-PAINT" }, ctx(h));
    await tap(h, "PAY:CREDIT");
    let m = await h.router.handle({ kind: "text", text: "Mama Ngozi" }, ctx(h));
    expect(m.bodyText).toContain("Mama Ngozi");

    m = await tap(h, "SALE_CONFIRM");
    expect(h.saleCalls[0]).toMatchObject({
      items: [{ skuCode: "GARRI-PAINT", qty: 1 }],
      paymentType: "CREDIT",
      debtorName: "Mama Ngozi",
    });
  });

  it("restart button clears the draft back to the items step", async () => {
    await tap(h, "SALE_NEW");
    await h.router.handle({ kind: "text", text: "2 RICE-PAINT" }, ctx(h));
    await tap(h, "PAY:CASH");
    const m = await tap(h, "SALE_NEW");
    expect(m.bodyText).toMatch(/Wetin customer buy|Which item/);
    expect((await h.repo.getSession(PHONE))?.currentStep).toBe("STEP_SALE_ITEMS");
    expect(await draftOf(h.repo)).toEqual({ items: [] });
  });
});

describe("expense flow", () => {
  it("records description and amount through the expense port", async () => {
    await tap(h, "EXPENSE_NEW");
    await h.router.handle({ kind: "text", text: "Transport" }, ctx(h));
    const m = await h.router.handle({ kind: "text", text: "500" }, ctx(h));
    expect(m.bodyText).toContain("Transport");

    const done = await tap(h, "EXPENSE_CONFIRM");
    expect(h.expenseCalls).toMatchObject([{ description: "Transport", amountNgn: 500 }]);
    expect(done.bodyText).toContain("saved");
  });
});

describe("tally and error handling", () => {
  it("MENU_TALLY renders the day's aggregates from the repo", async () => {
    await h.repo.commitSale({
      merchantId: h.merchantId,
      items: [{ skuCode: "RICE-PAINT", qty: 1 }],
      paymentType: "CASH",
    });
    await h.repo.addExpense({ merchantId: h.merchantId, description: "Transport", amountNgn: 300 });
    const m = await tap(h, "MENU_TALLY");
    expect(m.bodyText).toContain("₦4,800");
    expect(m.bodyText).toContain("₦300");
    expect(m.bodyText).toContain("₦4,500");
    expect(m.bodyText).toContain("Open credit");
  });

  it("unknown button ID resets to IDLE with the home menu", async () => {
    await tap(h, "CREDIT_NEW");
    await h.router.handle({ kind: "text", text: "Sister Ayo" }, ctx(h));
    const m = await tap(h, "SOME_GARBAGE_ID");
    expect((await h.repo.getSession(PHONE))?.currentStep).toBe("IDLE");
    expect(row(m, "MENU_STOCK")).toBeTruthy();
  });

  it("IDLE free text falls back to the deterministic menu (no LLM)", async () => {
    const m = await h.router.handle({ kind: "text", text: "how far" }, ctx(h));
    expect(m.bodyText).toMatch(/no understand|AI assistant|guided|Wetin you wan|Welcome/);
    expect(row(m, "MENU_STOCK")).toBeTruthy();
  });
});

describe("sale confirmation card wiring (Task 5.1)", () => {
  it("appends low-stock restock drafts to the confirmation body", async () => {
    const h = await build(undefined, () => ({
      saleId: 7,
      totalNgn: 62400,
      lowStockAlerts: [
        "Low stock alert: Rice (Paint Bucket) (RICE-PAINT) down to 5 (reorder at 5). Restock draft: 'Please send me 10 of Rice (Paint Bucket) — Aunty Fatima, Fatima Foodstuff & Provisions'",
      ],
    }));
    await tap(h, "SALE_NEW");
    await h.router.handle({ kind: "text", text: "13 RICE-PAINT" }, ctx(h));
    await tap(h, "PAY:CASH");
    const m = await tap(h, "SALE_CONFIRM");
    expect(m.bodyText).toContain("₦62,400");
    expect(m.bodyText).toContain("Low stock");
    expect(m.bodyText).toContain("Rice (Paint Bucket)");
    expect(m.bodyText).toContain("Restock draft");
    expect((await h.repo.getSession(PHONE))?.currentStep).toBe("IDLE");
  });

  it("credit confirmation shows payment info with the debtor name", async () => {
    const h = await build(undefined, () => ({
      saleId: 8,
      totalNgn: 4600,
      lowStockAlerts: [],
    }));
    await tap(h, "SALE_NEW");
    await h.router.handle({ kind: "text", text: "1 SUGAR-PAINT" }, ctx(h));
    await tap(h, "PAY:CREDIT");
    await h.router.handle({ kind: "text", text: "Mama Nkechi" }, ctx(h));
    const m = await tap(h, "SALE_CONFIRM");
    expect(m.bodyText).toContain("₦4,600");
    expect(m.bodyText).toContain("On credit — Mama Nkechi");
    expect((await h.repo.getSession(PHONE))?.currentStep).toBe("IDLE");
  });

  it("renders a port rejection as a friendly message and resets to IDLE", async () => {
    const h = await build(undefined, () => {
      throw new SaleRejectedError(
        "❌ Stock no reach — I no save the sale at all o:\n• OIL-5L: you want 8, stock na 7\nRestock first (➕ Add Stock), then try again.",
      );
    });
    await tap(h, "SALE_NEW");
    await h.router.handle({ kind: "text", text: "8 OIL-5L" }, ctx(h));
    await tap(h, "PAY:CASH");
    const m = await tap(h, "SALE_CONFIRM");
    expect(m.bodyText).toContain("Stock no reach");
    expect(m.bodyText).toContain("OIL-5L");
    expect(m.bodyText).toContain("you want 8");
    expect(m.bodyText).toContain("stock na 7");
    expect((await h.repo.getSession(PHONE))?.currentStep).toBe("IDLE");
    expect(h.saleCalls).toHaveLength(1);
  });
});

describe("default sale port = real salesService (Task 5.1 wiring)", () => {
  let repo: StoreRepository;
  let router: Router;
  let merchantId: number;
  beforeEach(async () => {
    repo = new SqliteRepository(":memory:");
    await seedIfEmpty(repo, PHONE);
    const merchant = await repo.getMerchant();
    merchantId = merchant!.id;
    router = createRouter({ repo });
  });

  function rCtx(): RouterContext {
    return { phone: PHONE, merchantId };
  }

  it("commits a real cash sale, drops stock and appends the restock draft on crossing", async () => {
    await router.handle({ kind: "button", id: "SALE_NEW" }, rCtx());
    await router.handle({ kind: "text", text: "13 RICE-PAINT" }, rCtx());
    await router.handle({ kind: "button", id: "PAY:CASH" }, rCtx());
    const m = await router.handle({ kind: "button", id: "SALE_CONFIRM" }, rCtx());
    expect(m.bodyText).toContain("₦62,400"); // 13 × 4,800
    expect(m.bodyText).toContain("Low stock");
    expect(m.bodyText).toContain("Rice (Paint Bucket)");
    expect(m.bodyText).toContain("reorder at 5");
    expect((await repo.getProductBySku(merchantId, "RICE-PAINT"))!.stockQty).toBe(5);
    expect((await repo.getProductBySku(merchantId, "RICE-PAINT"))!.lowStockAlerted).toBe(true);
    expect((await repo.getSession(PHONE))?.currentStep).toBe("IDLE");
  });

  it("commits a real credit sale and upserts the ledger for the exact total", async () => {
    const openBefore = (await repo.listOpenCredit(merchantId)).length;
    await router.handle({ kind: "button", id: "SALE_NEW" }, rCtx());
    await router.handle({ kind: "text", text: "1 SUGAR-PAINT" }, rCtx());
    await router.handle({ kind: "button", id: "PAY:CREDIT" }, rCtx());
    await router.handle({ kind: "text", text: "Mama Nkechi" }, rCtx());
    const m = await router.handle({ kind: "button", id: "SALE_CONFIRM" }, rCtx());
    expect(m.bodyText).toContain("₦4,600");
    expect(m.bodyText).toContain("On credit — Mama Nkechi");
    const open = await repo.listOpenCredit(merchantId);
    expect(open).toHaveLength(openBefore + 1);
    expect(open.find((c) => c.debtorName === "Mama Nkechi")).toMatchObject({
      amountNgn: 4600,
      status: "OPEN",
    });
    expect((await repo.getProductBySku(merchantId, "SUGAR-PAINT"))!.stockQty).toBe(9);
  });

  it("rejects an oversized real sale: nothing written, stock unchanged, session IDLE", async () => {
    await router.handle({ kind: "button", id: "SALE_NEW" }, rCtx());
    await router.handle({ kind: "text", text: "100 RICE-PAINT" }, rCtx());
    await router.handle({ kind: "button", id: "PAY:CASH" }, rCtx());
    const m = await router.handle({ kind: "button", id: "SALE_CONFIRM" }, rCtx());
    expect(m.bodyText).toContain("Stock no reach");
    expect(m.bodyText).toContain("RICE-PAINT");
    expect(m.bodyText).toContain("100");
    expect((await repo.getProductBySku(merchantId, "RICE-PAINT"))!.stockQty).toBe(18);
    const today = new Date(Date.now() + 3600 * 1000).toISOString().slice(0, 10);
    expect(await repo.listSales(merchantId, today, today)).toHaveLength(0);
    expect((await repo.getSession(PHONE))?.currentStep).toBe("IDLE");
  });
});

describe("extended onboarding & credit phone (Features 2–3)", () => {
  it("persists a debtor phone collected during the credit flow", async () => {
    const repo = new SqliteRepository(":memory:");
    await seedIfEmpty(repo, PHONE);
    const merchantId = (await repo.getMerchant())!.id;
    const router = createRouter({ repo });
    const c = { phone: PHONE, merchantId };

    await router.handle({ kind: "button", id: "CREDIT_NEW" }, c);
    await router.handle({ kind: "text", text: "Iya Sikira" }, c);
    await router.handle({ kind: "text", text: "08031234567" }, c);
    await router.handle({ kind: "text", text: "7000" }, c);
    await router.handle({ kind: "button", id: "DUE:TOMORROW" }, c);
    await router.handle({ kind: "button", id: "LANG:PIDGIN" }, c);

    const entry = (await repo.listOpenCredit(merchantId)).find((e) => e.debtorName === "Iya Sikira")!;
    expect(entry).toMatchObject({ amountNgn: 7000, debtorPhone: "+2348031234567" });
  });

  it("existing merchant with no threshold gets the one-time quick-setup prompt and persists the choice", async () => {
    const repo = new SqliteRepository(":memory:");
    // Legacy merchant created before default_reorder_threshold existed → 0/undefined.
    const legacy = await repo.createMerchant({
      name: "Legacy Aunty",
      shopName: "Legacy Shop",
      location: "Old Market",
      phoneNumber: PHONE,
      closingTime: "19:30",
      defaultReorderThreshold: 0,
    });
    const router = createRouter({ repo });
    const c = { phone: PHONE, merchantId: legacy.id };

    const prompt = await router.handle({ kind: "text", text: "how far" }, c);
    expect(prompt.bodyText).toContain("Quick setup");
    expect(prompt.listSections!.flatMap((s) => s.rows).some((r) => r.id === "THRESHOLD:3")).toBe(true);
    expect((await repo.getSession(PHONE))?.currentStep).toBe("STEP_ONBOARD_THRESHOLD");

    const done = await router.handle({ kind: "button", id: "THRESHOLD:3" }, c);
    expect(done.bodyText).toContain("3 units");
    expect((await repo.getSession(PHONE))?.currentStep).toBe("IDLE");
    expect((await repo.getMerchantByPhone(PHONE))!.defaultReorderThreshold).toBe(3);
  });
});
