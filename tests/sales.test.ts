import { beforeEach, describe, expect, it } from "vitest";
import { SqliteRepository, type StoreRepository } from "../src/db/repository.js";
import { seedIfEmpty } from "../src/db/seed.js";
import {
  createSalesService,
  SaleRejectedError,
  type SalesService,
} from "../src/services/salesService.js";

const PHONE = "+2348012345678";

/** YYYY-MM-DD in West Africa Time (UTC+1). */
function watToday(): string {
  return new Date(Date.now() + 60 * 60 * 1000).toISOString().slice(0, 10);
}

let repo: StoreRepository;
let svc: SalesService;
let merchantId: number;

beforeEach(async () => {
  repo = new SqliteRepository(":memory:");
  await seedIfEmpty(repo, PHONE);
  const merchant = await repo.getMerchant();
  merchantId = merchant!.id;
  svc = createSalesService(repo);
});

describe("salesService.commitSale (Task 5.1)", () => {
  it("commits a multi-item cash sale: ₦22,100 total, stock drops", async () => {
    const r = await svc.commitSale({
      merchantId,
      items: [
        { skuCode: "RICE-PAINT", qty: 2 },
        { skuCode: "OIL-5L", qty: 1 },
      ],
      paymentType: "CASH",
    });
    expect(r.totalNgn).toBe(2 * 4800 + 12500); // 22,100
    expect(r.saleId).toBeGreaterThan(0);
    expect(r.lowStockAlerts).toEqual([]);

    expect((await repo.getProductBySku(merchantId, "RICE-PAINT"))!.stockQty).toBe(16);
    expect((await repo.getProductBySku(merchantId, "OIL-5L"))!.stockQty).toBe(6);

    const today = watToday();
    const [sale] = await repo.listSales(merchantId, today, today);
    expect(sale.paymentType).toBe("CASH");
    expect(sale.totalNgn).toBe(22100);
    expect(sale.items).toHaveLength(2);
  });

  it("credit sale creates an open ledger entry equal to the exact total (Property 4)", async () => {
    const openBefore = (await repo.listOpenCredit(merchantId)).length; // 2 seeded
    const r = await svc.commitSale({
      merchantId,
      items: [{ skuCode: "SUGAR-PAINT", qty: 1 }],
      paymentType: "CREDIT",
      debtorName: "Iya Risi",
      creditDueDate: "2025-07-01",
    });
    expect(r.totalNgn).toBe(4600);
    const open = await repo.listOpenCredit(merchantId);
    expect(open).toHaveLength(openBefore + 1);
    const entry = open.find((c) => c.debtorName === "Iya Risi")!;
    expect(entry).toMatchObject({
      amountNgn: 4600,
      dueDate: "2025-07-01",
      status: "OPEN",
    });

    // A second credit sale to the same debtor upserts (accumulates) the entry.
    await svc.commitSale({
      merchantId,
      items: [{ skuCode: "MILK-TIN", qty: 2 }],
      paymentType: "CREDIT",
      debtorName: "Iya Risi",
      creditDueDate: "2025-07-01",
    });
    const risi = (await repo.listOpenCredit(merchantId)).filter((c) => c.debtorName === "Iya Risi");
    expect(risi).toHaveLength(1);
    expect(risi[0].amountNgn).toBe(4600 + 2 * 850); // 6,300
  });

  it("rejects a CREDIT sale without a debtor name and writes nothing", async () => {
    const err: unknown = await svc
      .commitSale({
        merchantId,
        items: [{ skuCode: "SUGAR-PAINT", qty: 1 }],
        paymentType: "CREDIT",
      })
      .catch((e) => e);
    expect(err).toBeInstanceOf(SaleRejectedError);
    expect((err as SaleRejectedError).outboundText).toContain("customer name");

    const today = watToday();
    expect(await repo.listSales(merchantId, today, today)).toHaveLength(0);
    expect(await repo.listOpenCredit(merchantId)).toHaveLength(2); // seeded only
    expect((await repo.getProductBySku(merchantId, "SUGAR-PAINT"))!.stockQty).toBe(10);
  });

  it("rejects the whole sale on insufficient stock: no rows, stock unchanged (Property 1)", async () => {
    const before = (await repo.listProducts(merchantId)).map((p) => [p.skuCode, p.stockQty]);
    const err: unknown = await svc
      .commitSale({
        merchantId,
        items: [
          { skuCode: "OIL-5L", qty: 8 }, // only 7 in stock
          { skuCode: "RICE-PAINT", qty: 1 },
        ],
        paymentType: "CASH",
      })
      .catch((e) => e);
    expect(err).toBeInstanceOf(SaleRejectedError);
    const text = (err as SaleRejectedError).outboundText;
    expect(text).toContain("OIL-5L");
    expect(text).toContain("8");
    expect(text).toContain("7");

    expect((await repo.listProducts(merchantId)).map((p) => [p.skuCode, p.stockQty])).toEqual(before);
    const today = watToday();
    expect(await repo.listSales(merchantId, today, today)).toHaveLength(0);
    expect(await repo.listOpenCredit(merchantId)).toHaveLength(2);
    expect((await repo.dailyAggregates(merchantId, today)).salesCount).toBe(0);
  });

  it("fires the low-stock restock draft once per crossing (Property 5)", async () => {
    // RICE-PAINT: 18 -> 5 (threshold 5) — first crossing alerts.
    const first = await svc.commitSale({
      merchantId,
      items: [{ skuCode: "RICE-PAINT", qty: 13 }],
      paymentType: "CASH",
    });
    expect(first.totalNgn).toBe(13 * 4800);
    expect(first.lowStockAlerts).toHaveLength(1);
    const alert = first.lowStockAlerts[0];
    expect(alert).toContain("Rice (Paint Bucket)");
    expect(alert).toContain("down to 5");
    expect(alert).toContain("reorder at 5");
    // suggested qty = 5*3 - 5 = 10
    expect(alert).toContain("Please send me 10 of Rice (Paint Bucket)");
    expect(alert).toContain("Aunty Fatima, Fatima Foodstuff & Provisions");
    expect((await repo.getProductBySku(merchantId, "RICE-PAINT"))!.lowStockAlerted).toBe(true);

    // Still below threshold on the next sale — no second alert.
    const second = await svc.commitSale({
      merchantId,
      items: [{ skuCode: "RICE-PAINT", qty: 1 }], // 5 -> 4
      paymentType: "CASH",
    });
    expect(second.lowStockAlerts).toEqual([]);

    // Restock resets the flag so a later crossing alerts again.
    await repo.adjustStock(merchantId, "RICE-PAINT", 10); // 4 -> 14
    expect((await repo.getProductBySku(merchantId, "RICE-PAINT"))!.lowStockAlerted).toBe(false);
    const third = await svc.commitSale({
      merchantId,
      items: [{ skuCode: "RICE-PAINT", qty: 10 }], // 14 -> 4
      paymentType: "CASH",
    });
    expect(third.lowStockAlerts).toHaveLength(1);
    expect(third.lowStockAlerts[0]).toContain("down to 4");
    expect(third.lowStockAlerts[0]).toContain("Please send me 11 of");
  });

  it("keeps the sale off the books when the port-level credit validation trips", async () => {
    // debtorName of whitespace only is treated as missing.
    const err: unknown = await svc
      .commitSale({
        merchantId,
        items: [{ skuCode: "RICE-PAINT", qty: 1 }],
        paymentType: "CREDIT",
        debtorName: "   ",
      })
      .catch((e) => e);
    expect(err).toBeInstanceOf(SaleRejectedError);
    expect(await repo.listOpenCredit(merchantId)).toHaveLength(2);
  });
});
