import { beforeEach, describe, expect, it } from "vitest";
import type { StoreRepository } from "../src/db/repository.js";
import { InsufficientStockError } from "../src/db/repository.js";
import { seedIfEmpty, seedStarterCatalogue } from "../src/db/seed.js";

/**
 * Shared repository parity suite (Requirement 7.1).
 *
 * The same set of behavioural tests runs against ANY StoreRepository
 * implementation: in-memory SQLite (always — no network needed) and the
 * live Supabase Postgres project in a dedicated throwaway schema (TEST_POSTGRES=1).
 * The factory must return a fresh, EMPTY repository every call.
 */

const DAY = "2025-06-01";
const DAY_AFTER = "2025-06-02";
const MERCHANT_PHONE = "+2348012345678";

export type RepoFactory = () => Promise<StoreRepository>;

/** Create a merchant + two products. Returns the merchantId. */
async function setupBasics(repo: StoreRepository): Promise<number> {
  const merchant = await repo.createMerchant({
    name: "Aunty Fatima",
    shopName: "Fatima Foodstuff & Provisions",
    location: "Oja Oba Market, Ilorin",
    phoneNumber: MERCHANT_PHONE,
    closingTime: "19:30",
  });
  const mid = merchant.id;
  await repo.upsertProduct(mid, {
    skuCode: "RICE-PAINT",
    name: "Rice (Paint Bucket)",
    unit: "paint",
    unitPriceNgn: 4800,
    stockDelta: 10,
    reorderThreshold: 5,
  });
  await repo.upsertProduct(mid, {
    skuCode: "OIL-1L",
    name: "Groundnut Oil (1L)",
    unit: "litre",
    unitPriceNgn: 2600,
    stockDelta: 2,
    reorderThreshold: 4,
  });
  return mid;
}

export function defineRepositorySuite(name: string, newRepo: RepoFactory): void {
  describe(`${name} — repository behaviour`, () => {
    let repo: StoreRepository;
    let mid: number;
    beforeEach(async () => {
      repo = await newRepo();
      mid = await setupBasics(repo);
    });

    it("boots DDL and creates the merchant", async () => {
      const merchant = await repo.getMerchant();
      expect(merchant).not.toBeNull();
      expect(merchant!.shopName).toBe("Fatima Foodstuff & Provisions");
      expect(merchant!.closingTime).toBe("19:30");
    });

    it("getMerchantByPhone finds by normalised phone", async () => {
      const m = await repo.getMerchantByPhone(MERCHANT_PHONE);
      expect(m).not.toBeNull();
      expect(m!.id).toBe(mid);
    });

    it("getMerchantByPhone returns null for unknown phone", async () => {
      expect(await repo.getMerchantByPhone("+2340000000099")).toBeNull();
    });

    it("listMerchants returns all merchants", async () => {
      const merchants = await repo.listMerchants();
      expect(merchants).toHaveLength(1);
    });

    it("inserts and lists products with parsed aliases", async () => {
      await repo.upsertProduct(mid, {
        skuCode: "GARRI-PAINT",
        name: "Yellow Garri (Paint)",
        unit: "paint",
        unitPriceNgn: 2500,
        stockDelta: 20,
        aliases: ["garri", "ijebu"],
      });
      const products = await repo.listProducts(mid);
      expect(products.map((p) => p.skuCode)).toEqual(
        expect.arrayContaining(["RICE-PAINT", "OIL-1L", "GARRI-PAINT"]),
      );
      expect(products.find((p) => p.skuCode === "GARRI-PAINT")!.aliases).toEqual([
        "garri",
        "ijebu",
      ]);
      const bySku = await repo.getProductBySku(mid, "RICE-PAINT");
      expect(bySku!.stockQty).toBe(10);
    });

    it("commits a cash sale: decrements stock, stores items and totals", async () => {
      const result = await repo.commitSale({
        merchantId: mid,
        items: [
          { skuCode: "RICE-PAINT", qty: 2 },
          { skuCode: "OIL-1L", qty: 1 },
        ],
        paymentType: "CASH",
        createdAt: `${DAY}T09:00:00`,
      });
      expect(result.totalNgn).toBe(2 * 4800 + 2600);
      expect(result.saleId).toBeGreaterThan(0);

      const rice = (await repo.getProductBySku(mid, "RICE-PAINT"))!;
      const oil = (await repo.getProductBySku(mid, "OIL-1L"))!;
      expect(rice.stockQty).toBe(8);
      expect(oil.stockQty).toBe(1);

      const [sale] = await repo.listSales(mid, DAY, DAY);
      expect(sale.paymentType).toBe("CASH");
      expect(sale.totalNgn).toBe(12200);
      expect(sale.items).toHaveLength(2);
      expect(sale.items[0]).toMatchObject({
        skuCode: "RICE-PAINT",
        qty: 2,
        unitPriceNgn: 4800,
        lineTotalNgn: 9600,
      });
    });

    it("rejects a sale over stock and leaves stock and tables unchanged", async () => {
      const before = (await repo.listProducts(mid)).map((p) => [p.skuCode, p.stockQty]);
      await expect(
        repo.commitSale({
          merchantId: mid,
          items: [{ skuCode: "RICE-PAINT", qty: 11 }],
          paymentType: "CASH",
          createdAt: `${DAY}T10:00:00`,
        }),
      ).rejects.toBeInstanceOf(InsufficientStockError);

      expect((await repo.listProducts(mid)).map((p) => [p.skuCode, p.stockQty])).toEqual(before);
      expect(await repo.listSales(mid, DAY, DAY_AFTER)).toHaveLength(0);
      const agg = await repo.dailyAggregates(mid, DAY);
      expect(agg.salesCount).toBe(0);
      expect(agg.revenueNgn).toBe(0);
    });

    it("commits a credit sale: creates a matching open ledger entry for the exact total", async () => {
      await repo.commitSale({
        merchantId: mid,
        items: [{ skuCode: "RICE-PAINT", qty: 1 }],
        paymentType: "CREDIT",
        debtorName: "Mama Bola",
        creditDueDate: DAY_AFTER,
        createdAt: `${DAY}T11:00:00`,
      });
      const open = await repo.listOpenCredit(mid);
      expect(open).toHaveLength(1);
      expect(open[0].debtorName).toBe("Mama Bola");
      expect(open[0].amountNgn).toBe(4800);
      expect(open[0].dueDate).toBe(DAY_AFTER);

      // A second credit sale to the same debtor upserts the entry.
      await repo.commitSale({
        merchantId: mid,
        items: [{ skuCode: "OIL-1L", qty: 1 }],
        paymentType: "CREDIT",
        debtorName: "Mama Bola",
        creditDueDate: DAY_AFTER,
        createdAt: `${DAY}T12:00:00`,
      });
      expect(await repo.listOpenCredit(mid)).toHaveLength(1);
      expect((await repo.listOpenCredit(mid))[0].amountNgn).toBe(7400);
    });

    it("settles credit and removes it from open totals", async () => {
      await repo.commitSale({
        merchantId: mid,
        items: [{ skuCode: "RICE-PAINT", qty: 1 }],
        paymentType: "CREDIT",
        debtorName: "Brother Tunde",
        creditDueDate: DAY_AFTER,
        createdAt: `${DAY}T13:00:00`,
      });
      expect(await repo.settleCredit(mid, { debtorName: "Brother Tunde" })).toBe(1);
      expect(await repo.listOpenCredit(mid)).toHaveLength(0);
      expect((await repo.dailyAggregates(mid, DAY)).openCreditNgn).toBe(0);
      // Settling again is a no-op.
      expect(await repo.settleCredit(mid, { debtorName: "Brother Tunde" })).toBe(0);
    });

    it("lists low stock and reports threshold crossings from commitSale", async () => {
      // OIL-1L starts at 2 with threshold 4: already low.
      expect((await repo.listLowStock(mid)).map((p) => p.skuCode)).toContain("OIL-1L");

      const result = await repo.commitSale({
        merchantId: mid,
        items: [{ skuCode: "RICE-PAINT", qty: 6 }], // 10 -> 4, threshold 5 crossed
        paymentType: "CASH",
        createdAt: `${DAY}T14:00:00`,
      });
      expect(result.lowStockCrossed).toContain("RICE-PAINT");
      expect((await repo.listLowStock(mid)).map((p) => p.skuCode).sort()).toEqual([
        "OIL-1L",
        "RICE-PAINT",
      ]);

      await repo.markLowStockAlerted(mid, ["RICE-PAINT"]);
      const second = await repo.commitSale({
        merchantId: mid,
        items: [{ skuCode: "RICE-PAINT", qty: 1 }], // 4 -> 3, still low but already alerted
        paymentType: "CASH",
        createdAt: `${DAY}T15:00:00`,
      });
      expect(second.lowStockCrossed).not.toContain("RICE-PAINT");

      // Restock resets the flag so a future crossing alerts again.
      await repo.adjustStock(mid, "RICE-PAINT", 10);
      expect((await repo.getProductBySku(mid, "RICE-PAINT"))!.lowStockAlerted).toBe(false);
    });

    it("round-trips a chat session with draft payload", async () => {
      expect(await repo.getSession(MERCHANT_PHONE)).toBeNull();
      await repo.saveSession(MERCHANT_PHONE, "STEP_SALE_ITEMS", {
        items: [{ skuCode: "RICE-PAINT", qty: 2 }],
      });
      const s1 = (await repo.getSession(MERCHANT_PHONE))!;
      expect(s1.currentStep).toBe("STEP_SALE_ITEMS");
      expect(s1.draftPayload).toEqual({ items: [{ skuCode: "RICE-PAINT", qty: 2 }] });

      await repo.saveSession(MERCHANT_PHONE, "STEP_SALE_PAYMENT", {
        items: [],
        paymentType: "CASH",
      });
      const s2 = (await repo.getSession(MERCHANT_PHONE))!;
      expect(s2.currentStep).toBe("STEP_SALE_PAYMENT");
      expect(s2.draftPayload).toEqual({ items: [], paymentType: "CASH" });
    });

    it("reports session activity since a given instant", async () => {
      const before = new Date(Date.now() - 60_000).toISOString();
      expect(await repo.hasSessionActivitySince(MERCHANT_PHONE, before)).toBe(false);
      await repo.saveSession(MERCHANT_PHONE, "IDLE", {});
      const after = new Date(Date.now() - 60_000).toISOString();
      expect(await repo.hasSessionActivitySince(MERCHANT_PHONE, after)).toBe(true);
      const future = new Date(Date.now() + 60_000).toISOString();
      expect(await repo.hasSessionActivitySince(MERCHANT_PHONE, future)).toBe(false);
    });

    it("is idempotent per message id", async () => {
      expect(await repo.isProcessed("wamid.001")).toBe(false);
      await repo.markProcessed("wamid.001");
      await repo.markProcessed("wamid.001");
      expect(await repo.isProcessed("wamid.001")).toBe(true);
      expect(await repo.isProcessed("wamid.002")).toBe(false);
    });

    it("adds expenses and returns them in range", async () => {
      await repo.addExpense({ merchantId: mid, description: "Transport", amountNgn: 1500, createdAt: `${DAY}T08:00:00` });
      await repo.addExpense({ merchantId: mid, description: "Nylon bags", amountNgn: 700, createdAt: `${DAY}T09:30:00` });
      const list = await repo.listExpenses(mid, DAY, DAY);
      expect(list).toHaveLength(2);
      expect(list.reduce((s, e) => s + e.amountNgn, 0)).toBe(2200);
      expect(await repo.listExpenses(mid, "2025-07-01", "2025-07-31")).toHaveLength(0);
    });

    it("returns sane daily aggregates after a seeded day", async () => {
      await repo.commitSale({
        merchantId: mid,
        items: [
          { skuCode: "RICE-PAINT", qty: 3 },
          { skuCode: "OIL-1L", qty: 1 },
        ],
        paymentType: "CASH",
        createdAt: `${DAY}T10:00:00`,
      });
      await repo.commitSale({
        merchantId: mid,
        items: [{ skuCode: "RICE-PAINT", qty: 2 }],
        paymentType: "CREDIT",
        debtorName: "Mama Bola",
        creditDueDate: DAY_AFTER,
        createdAt: `${DAY}T16:00:00`,
      });
      await repo.addExpense({ merchantId: mid, description: "Transport", amountNgn: 2000, createdAt: `${DAY}T18:00:00` });

      const agg = await repo.dailyAggregates(mid, DAY);
      expect(agg.salesCount).toBe(2);
      expect(agg.revenueNgn).toBe(3 * 4800 + 2600 + 2 * 4800); // 21800
      expect(agg.expensesNgn).toBe(2000);
      expect(agg.profitNgn).toBe(24600);
      expect(agg.openCreditNgn).toBe(9600);
      expect(agg.topItems).toHaveLength(2);
      expect(agg.topItems[0]).toMatchObject({ skuCode: "RICE-PAINT", qty: 5 });
      expect(agg.lowStock.map((l) => l.skuCode)).toContain("OIL-1L");

      // Cash due tomorrow: the seeded credit entry.
      const dueTomorrow = await repo.getCreditDueOn(mid, DAY_AFTER);
      expect(dueTomorrow).toHaveLength(1);
      expect(dueTomorrow[0].amountNgn).toBe(9600);

      // Nothing on other days.
      expect((await repo.dailyAggregates(mid, "2025-06-05")).salesCount).toBe(0);
    });
  });

  describe(`${name} — seedIfEmpty (Requirement 7.4)`, () => {
    let repo: StoreRepository;
    beforeEach(async () => {
      repo = await newRepo();
    });

    it("seeds the merchant with the configured phone", async () => {
      const summary = await seedIfEmpty(repo, MERCHANT_PHONE);
      expect(summary.seeded).toBe(true);
      expect(summary.products).toBe(15);
      expect(summary.creditEntries).toBe(2);
      const merchant = await repo.getMerchant();
      expect(merchant).toMatchObject({
        name: "Aunty Fatima",
        shopName: "Fatima Foodstuff & Provisions",
        location: "Oja Oba Market, Ilorin",
        phoneNumber: MERCHANT_PHONE,
        closingTime: "19:30",
      });
    });

    it("seeds exactly 15 products with PRD section 5 data", async () => {
      await seedIfEmpty(repo, MERCHANT_PHONE);
      const merchant = await repo.getMerchant();
      const products = await repo.listProducts(merchant!.id);
      expect(products).toHaveLength(15);

      const rice = await repo.getProductBySku(merchant!.id, "RICE-PAINT");
      expect(rice).toMatchObject({
        name: "Rice (Paint Bucket)",
        category: "Grains & Staples",
        aliases: ["paint of rice", "rice paint", "iresi"],
        unit: "paint",
        unitPriceNgn: 4800,
        stockQty: 18,
        reorderThreshold: 5,
      });
      const milo = await repo.getProductBySku(merchant!.id, "MILO-500G");
      expect(milo).toMatchObject({
        unitPriceNgn: 4300,
        stockQty: 11,
        reorderThreshold: 3,
      });
    });

    it("seeds 2 open credit entries with WAT-relative dates", async () => {
      await seedIfEmpty(repo, MERCHANT_PHONE);
      const merchant = await repo.getMerchant();
      const open = await repo.listOpenCredit(merchant!.id);
      expect(open).toHaveLength(2);

      const tomorrow = new Date(Date.now() + 60 * 60 * 1000 + 86_400_000)
        .toISOString()
        .slice(0, 10);
      const yesterday = new Date(Date.now() + 60 * 60 * 1000 - 86_400_000)
        .toISOString()
        .slice(0, 10);

      const bola = open.find((c) => c.debtorName === "Mama Bola")!;
      expect(bola).toMatchObject({
        debtorPhone: "+2348022222222",
        amountNgn: 14500,
        dueDate: tomorrow,
        preferredLanguage: "yoruba",
        status: "OPEN",
      });
      const tunde = open.find((c) => c.debtorName === "Brother Tunde")!;
      expect(tunde).toMatchObject({
        debtorPhone: "+2348033333333",
        amountNgn: 8000,
        dueDate: yesterday,
        preferredLanguage: "pidgin",
        status: "OPEN",
      });
    });

    it("is a no-op when the merchant row already exists", async () => {
      await seedIfEmpty(repo, MERCHANT_PHONE);
      const again = await seedIfEmpty(repo, MERCHANT_PHONE);
      expect(again.seeded).toBe(false);
      const merchant = await repo.getMerchant();
      expect(await repo.listProducts(merchant!.id)).toHaveLength(15);
      expect(await repo.listOpenCredit(merchant!.id)).toHaveLength(2);
    });
  });

  describe(`${name} — seedStarterCatalogue`, () => {
    let repo: StoreRepository;
    beforeEach(async () => {
      repo = await newRepo();
    });

    it("inserts 15 products for a specific merchant", async () => {
      const m = await repo.createMerchant({
        name: "Test Merchant",
        shopName: "Test Shop",
        location: "Test Location",
        phoneNumber: "+2340000000099",
      });
      const count = await seedStarterCatalogue(repo, m.id);
      expect(count).toBe(15);
      const products = await repo.listProducts(m.id);
      expect(products).toHaveLength(15);
    });

    it("isolates products between two merchants", async () => {
      const m1 = await repo.createMerchant({ name: "Merchant A", shopName: "Shop A", location: "Lagos", phoneNumber: "+2341111111111" });
      const m2 = await repo.createMerchant({ name: "Merchant B", shopName: "Shop B", location: "Abuja", phoneNumber: "+2342222222222" });
      await seedStarterCatalogue(repo, m1.id);
      await seedStarterCatalogue(repo, m2.id);
      const p1 = await repo.listProducts(m1.id);
      const p2 = await repo.listProducts(m2.id);
      expect(p1).toHaveLength(15);
      expect(p2).toHaveLength(15);
      // Each merchant's products belong only to that merchant
      for (const p of p1) expect(p.merchantId).toBe(m1.id);
      for (const p of p2) expect(p.merchantId).toBe(m2.id);
    });
  });

  describe(`${name} — seeded store behaviour`, () => {
    let repo: StoreRepository;
    let mid: number;
    beforeEach(async () => {
      repo = await newRepo();
      await seedIfEmpty(repo, MERCHANT_PHONE);
      const merchant = await repo.getMerchant();
      mid = merchant!.id;
    });

    it("commits a sale of 2 RICE-PAINT and decrements stock to 16", async () => {
      const result = await repo.commitSale({
        merchantId: mid,
        items: [{ skuCode: "RICE-PAINT", qty: 2 }],
        paymentType: "CASH",
      });
      expect(result.totalNgn).toBe(9600);
      expect((await repo.getProductBySku(mid, "RICE-PAINT"))!.stockQty).toBe(16);
    });

    it("rejects a sale of 100 RICE-PAINT with InsufficientStockError", async () => {
      await expect(
        repo.commitSale({
          merchantId: mid,
          items: [{ skuCode: "RICE-PAINT", qty: 100 }],
          paymentType: "CASH",
        }),
      ).rejects.toBeInstanceOf(InsufficientStockError);
      // Rejected sale must not change stock.
      expect((await repo.getProductBySku(mid, "RICE-PAINT"))!.stockQty).toBe(18);
    });

    it("returns low-stock products at/below threshold after selling stock down", async () => {
      // 18 - 2 = 16 after first sale, then 12 more -> 4 <= threshold 5.
      await repo.commitSale({ merchantId: mid, items: [{ skuCode: "RICE-PAINT", qty: 2 }], paymentType: "CASH" });
      await repo.commitSale({ merchantId: mid, items: [{ skuCode: "RICE-PAINT", qty: 12 }], paymentType: "CASH" });
      const low = await repo.listLowStock(mid);
      expect(low.map((p) => p.skuCode)).toContain("RICE-PAINT");
      const rice = low.find((p) => p.skuCode === "RICE-PAINT")!;
      expect(rice.stockQty).toBe(4);
    });
  });
}
