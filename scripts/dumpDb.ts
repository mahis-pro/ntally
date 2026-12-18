/**
 * Demo: open (and first-boot seed) the store, then print the catalogue
 * and open credit ledger. Run: npm run dump
 */
import { loadConfig } from "../src/config.js";
import { createStore } from "../src/db/index.js";

async function main(): Promise<void> {
  const config = loadConfig({
    ...process.env,
    MERCHANT_PHONE: process.env.MERCHANT_PHONE || "+2348012345678",
    DATABASE_PATH: process.env.DATABASE_PATH || "./ntally.db",
  });

  const store = await createStore(config);

  const merchant = (await store.repo.getMerchant())!;
  console.log(`\n=== ${merchant.shopName} — ${merchant.location} ===`);
  console.log(
    `Merchant: ${merchant.name} (${merchant.phoneNumber}) • Closing time: ${merchant.closingTime} • Driver: ${config.dbDriver}`,
  );
  if (store.seed.seeded) {
    console.log(
      `First boot: seeded ${store.seed.products} products and ${store.seed.creditEntries} credit entries.`,
    );
  } else {
    console.log("Existing store data found; seed skipped.");
  }

  console.log("\n--- Catalogue ---");
  const header = ["SKU", "Product", "Category", "Unit", "Price", "Stock", "Reorder"];
  const widths = [14, 28, 20, 8, 10, 6, 8];
  const line = (cells: string[]) =>
    cells.map((c, i) => c.padEnd(widths[i])).join(" | ");
  console.log(line(header));
  console.log(widths.map((w) => "-".repeat(w)).join("-|-"));
  for (const p of await store.repo.listProducts()) {
    console.log(
      line([
        p.skuCode,
        p.name,
        p.category,
        p.unit,
        `₦${p.unitPriceNgn.toLocaleString()}`,
        String(p.stockQty),
        String(p.reorderThreshold),
      ]),
    );
  }

  console.log("\n--- Open Credit Ledger (Owó mi) ---");
  const open = await store.repo.listOpenCredit();
  if (open.length === 0) console.log("(no open debts)");
  for (const c of open) {
    const overdue = c.dueDate < new Date().toISOString().slice(0, 10) ? "  [OVERDUE]" : "";
    console.log(
      `#${c.id} ${c.debtorName} (${c.debtorPhone ?? "no phone"}) — ₦${c.amountNgn.toLocaleString()} — due ${c.dueDate} — ${c.preferredLanguage}${overdue}`,
    );
  }

  console.log("\n--- Recent Sales ---");
  const today = new Date(Date.now() + 60 * 60 * 1000).toISOString().slice(0, 10);
  const sales = await store.repo.listSales("2000-01-01", today);
  if (sales.length === 0) console.log("(no sales yet)");
  for (const s of sales) {
    const items = s.items.map((i) => `${i.qty}×${i.skuCode}`).join(", ");
    console.log(
      `#${s.id} ${s.createdAt} — ${s.paymentType} — ₦${s.totalNgn.toLocaleString()} — [${items}]${s.debtorName ? ` — debtor: ${s.debtorName}` : ""}`,
    );
  }

  await store.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
