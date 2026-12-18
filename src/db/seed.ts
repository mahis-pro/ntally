import type { StoreRepository } from "./repository.js";

/**
 * Starter catalogue for newly onboarded merchants (Requirement 7.4).
 * Called during the onboarding flow — NOT auto-run on boot.
 *
 * seedStarterCatalogue(repo, merchantId): inserts the 15 Oja Oba SKUs
 * for a specific merchant and returns the count.
 *
 * seedIfEmpty is kept for backward-compat in existing tests (creates
 * a demo merchant + 15 products + 2 credit entries when no merchant exists).
 */

interface SeedProduct {
  skuCode: string;
  name: string;
  category: string;
  aliases: string[];
  unit: string;
  unitPriceNgn: number;
  stockQty: number;
  reorderThreshold: number;
}

export const SEED_PRODUCTS: SeedProduct[] = [
  { skuCode: "RICE-PAINT", name: "Rice (Paint Bucket)", category: "Grains & Staples", aliases: ["paint of rice", "rice paint", "iresi"], unit: "paint", unitPriceNgn: 4800, stockQty: 18, reorderThreshold: 5 },
  { skuCode: "RICE-50KG", name: "Rice (50kg Bag)", category: "Grains & Staples", aliases: ["bag of rice", "50kg rice"], unit: "bag", unitPriceNgn: 78000, stockQty: 6, reorderThreshold: 2 },
  { skuCode: "BEANS-PAINT", name: "Honey Beans (Paint)", category: "Grains & Staples", aliases: ["paint of beans", "oloyin beans", "ewa"], unit: "paint", unitPriceNgn: 4200, stockQty: 12, reorderThreshold: 4 },
  { skuCode: "GARRI-PAINT", name: "Yellow Garri (Paint)", category: "Grains & Staples", aliases: ["paint of garri", "garri", "ijebu garri"], unit: "paint", unitPriceNgn: 2500, stockQty: 20, reorderThreshold: 5 },
  { skuCode: "SEMO-10KG", name: "Semovita (10kg Bag)", category: "Grains & Staples", aliases: ["bag of semo", "semo", "semovita"], unit: "bag", unitPriceNgn: 18000, stockQty: 8, reorderThreshold: 3 },
  { skuCode: "OIL-1L", name: "Groundnut Oil (1L)", category: "Cooking Oils", aliases: ["1 litre oil", "groundnut oil", "ororo"], unit: "litre", unitPriceNgn: 2600, stockQty: 14, reorderThreshold: 4 },
  { skuCode: "OIL-5L", name: "Groundnut Oil (5L Keg)", category: "Cooking Oils", aliases: ["5 litre oil", "5L keg", "gallon oil"], unit: "keg", unitPriceNgn: 12500, stockQty: 7, reorderThreshold: 2 },
  { skuCode: "PALM-1L", name: "Red Palm Oil (1L)", category: "Cooking Oils", aliases: ["palm oil", "epo pupa", "red oil"], unit: "litre", unitPriceNgn: 2200, stockQty: 13, reorderThreshold: 4 },
  { skuCode: "SPAG-CARTON", name: "Spaghetti (Carton)", category: "Packaged Foods", aliases: ["carton of spaghetti", "pasta"], unit: "carton", unitPriceNgn: 14500, stockQty: 9, reorderThreshold: 3 },
  { skuCode: "INDOMIE-CTN", name: "Indomie Noodles (Carton)", category: "Packaged Foods", aliases: ["carton of indomie", "noodles"], unit: "carton", unitPriceNgn: 9200, stockQty: 15, reorderThreshold: 4 },
  { skuCode: "TOMATO-ROLL", name: "Tomato Paste (Roll)", category: "Packaged Foods", aliases: ["roll of tomato", "sachet tomato"], unit: "roll", unitPriceNgn: 1800, stockQty: 16, reorderThreshold: 5 },
  { skuCode: "MAGGI-PACK", name: "Seasoning Cubes (Pack)", category: "Condiments", aliases: ["pack of maggi", "star maggi", "seasoning"], unit: "pack", unitPriceNgn: 1400, stockQty: 25, reorderThreshold: 6 },
  { skuCode: "SUGAR-PAINT", name: "Granulated Sugar (Paint)", category: "Provisions", aliases: ["paint of sugar", "sugar"], unit: "paint", unitPriceNgn: 4600, stockQty: 10, reorderThreshold: 3 },
  { skuCode: "MILK-TIN", name: "Peak Milk (Tin)", category: "Provisions", aliases: ["peak milk", "tin milk", "milk"], unit: "tin", unitPriceNgn: 850, stockQty: 30, reorderThreshold: 8 },
  { skuCode: "MILO-500G", name: "Milo Refill (500g)", category: "Provisions", aliases: ["milo", "500g milo", "tea"], unit: "pack", unitPriceNgn: 4300, stockQty: 11, reorderThreshold: 3 },
];

/**
 * Insert the 15 Oja Oba starter SKUs for a specific merchant.
 * Called during onboarding (Requirement 7.4). Returns the count inserted.
 * When `threshold` is supplied (onboarding passes the merchant-wide choice,
 * defaulting to 5), it overrides every product's reorderThreshold; without
 * it each product keeps its own PRD-defined threshold.
 */
export async function seedStarterCatalogue(repo: StoreRepository, merchantId: number, threshold?: number): Promise<number> {
  let count = 0;
  for (const p of SEED_PRODUCTS) {
    await repo.upsertProduct(merchantId, {
      skuCode: p.skuCode,
      name: p.name,
      category: p.category,
      aliases: p.aliases,
      unit: p.unit,
      unitPriceNgn: p.unitPriceNgn,
      stockDelta: p.stockQty,
      reorderThreshold: threshold !== undefined ? threshold : p.reorderThreshold,
    });
    count++;
  }
  return count;
}

/** Today's date in West Africa Time (UTC+1) as YYYY-MM-DD. */
function watToday(): string {
  return new Date(Date.now() + 60 * 60 * 1000).toISOString().slice(0, 10);
}

function addDays(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export interface SeedSummary {
  seeded: boolean;
  merchant: boolean;
  products: number;
  creditEntries: number;
}

/**
 * Legacy first-boot seed — kept for backward-compat in existing tests.
 * Runs only when the merchants table is empty; otherwise a no-op.
 * Creates a demo merchant + 15 SKUs + 2 credit entries.
 */
export async function seedIfEmpty(repo: StoreRepository, merchantPhone: string): Promise<SeedSummary> {
  const summary: SeedSummary = { seeded: false, merchant: false, products: 0, creditEntries: 0 };
  if ((await repo.getMerchant()) !== null) return summary;

  const merchant = await repo.createMerchant({
    name: "Aunty Fatima",
    shopName: "Fatima Foodstuff & Provisions",
    location: "Oja Oba Market, Ilorin",
    phoneNumber: merchantPhone,
    closingTime: "19:30",
    defaultReorderThreshold: 5,
  });
  summary.merchant = true;

  summary.products = await seedStarterCatalogue(repo, merchant.id);

  const today = watToday();
  await repo.addCredit({
    merchantId: merchant.id,
    debtorName: "Mama Bola",
    debtorPhone: "+2348022222222",
    amountNgn: 14500,
    dueDate: addDays(today, 1),
    preferredLanguage: "yoruba",
  });
  await repo.addCredit({
    merchantId: merchant.id,
    debtorName: "Brother Tunde",
    debtorPhone: "+2348033333333",
    amountNgn: 8000,
    dueDate: addDays(today, -1),
    preferredLanguage: "pidgin",
  });
  summary.creditEntries = 2;

  summary.seeded = true;
  return summary;
}
