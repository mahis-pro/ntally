import {
  InsufficientStockError,
  type Product,
  type StoreRepository,
} from "../db/repository.js";

/**
 * Sales service (Task 5.1) — wraps the repository's atomic commitSale
 * with merchant-facing validation, friendly error translation and
 * once-per-crossing low-stock restock drafts (Requirements 3.1–3.3).
 */

/** A rejection the router can render directly as an OutboundMessage. */
export class SaleRejectedError extends Error {
  /** OutboundMessage-ready body text for the merchant. */
  readonly outboundText: string;

  constructor(outboundText: string) {
    super(outboundText);
    this.name = "SaleRejectedError";
    this.outboundText = outboundText;
  }
}

export interface SalesServiceInput {
  merchantId: number;
  items: { skuCode: string; qty: number }[];
  paymentType: "CASH" | "CREDIT";
  /** Required for CREDIT sales; the repo upserts the ledger entry for the exact total. */
  debtorName?: string;
  creditDueDate?: string;
  createdAt?: string;
}

export interface SalesServiceResult {
  saleId: number;
  totalNgn: number;
  /** Ready-to-forward supplier restock drafts for SKUs that crossed threshold in this sale. */
  lowStockAlerts: string[];
}

/**
 * Builds the forwardable restock message for a product that just crossed
 * its reorder threshold. Suggested qty = threshold*3 - current stock,
 * floored at the threshold itself.
 */
export function buildRestockAlert(p: Product): string {
  const suggested = Math.max(p.reorderThreshold * 3 - p.stockQty, p.reorderThreshold);
  return (
    `Low stock alert: ${p.name} (${p.skuCode}) down to ${p.stockQty} ` +
    `(reorder at ${p.reorderThreshold}). Restock draft: 'Please send me ${suggested} of ${p.name} ` +
    `— Aunty Fatima, Fatima Foodstuff & Provisions'`
  );
}

/**
 * For every SKU that crossed its threshold in a just-committed sale:
 * build the restock draft and set low_stock_alerted so the alert fires
 * at most once per crossing (Property 5). The repo resets the flag on restock.
 */
export async function processLowStockAlerts(
  repo: StoreRepository,
  merchantId: number,
  skuCodes: string[],
): Promise<string[]> {
  const alerts: string[] = [];
  const found: string[] = [];
  for (const sku of skuCodes) {
    const p = await repo.getProductBySku(merchantId, sku);
    if (!p) continue;
    found.push(sku);
    // The crossing list is flag-filtered in the repo, but stay defensive.
    if (!p.lowStockAlerted && p.stockQty <= p.reorderThreshold) {
      alerts.push(buildRestockAlert(p));
    }
  }
  if (found.length > 0) await repo.markLowStockAlerted(merchantId, found);
  return alerts;
}

export function createSalesService(repo: StoreRepository) {
  /**
   * Commits a sale atomically via the repository, then handles the
   * low-stock crossings. Rejects with SaleRejectedError (friendly,
   * OutboundMessage-ready) on validation or stock failures — in which
   * case nothing was written.
   */
  async function commitSale(input: SalesServiceInput): Promise<SalesServiceResult> {
    if (input.paymentType === "CREDIT") {
      const name = input.debtorName?.trim();
      if (!name) {
        throw new SaleRejectedError(
          "❌ Credit sale needs the customer name (who owe you) before I fit save am 📒\n" +
            "Start the sale again and type the debtor name when asked.",
        );
      }
    }

    let result;
    try {
      result = await repo.commitSale({
        merchantId: input.merchantId,
        items: input.items.map((i) => ({ skuCode: i.skuCode, qty: i.qty })),
        paymentType: input.paymentType,
        debtorName: input.debtorName?.trim() || undefined,
        creditDueDate: input.creditDueDate,
        createdAt: input.createdAt,
      });
    } catch (err) {
      if (err instanceof InsufficientStockError) {
        const lines = err.shortages.map(
          (s) => `• ${s.skuCode}: you want ${s.requested}, stock na ${s.available}`,
        );
        throw new SaleRejectedError(
          "❌ Stock no reach — I no save the sale at all o:\n" +
            `${lines.join("\n")}\n` +
            "Restock first (➕ Add Stock), then try again.",
        );
      }
      if (err instanceof Error && err.message.startsWith("Unknown SKU")) {
        throw new SaleRejectedError(`❌ ${err.message} — no such product for this sale.`);
      }
      throw err;
    }

    const lowStockAlerts = await processLowStockAlerts(repo, input.merchantId, result.lowStockCrossed);
    return { saleId: result.saleId, totalNgn: result.totalNgn, lowStockAlerts };
  }

  return { commitSale };
}

export type SalesService = ReturnType<typeof createSalesService>;
