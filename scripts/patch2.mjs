import { readFileSync, writeFileSync } from "fs";
const f = "src/router/actionRouter.ts";
let t = readFileSync(f, "utf8");

// 1. startSale: show product list picker
const oldStartSale = `  async function startSale(phone: string): Promise<OutboundMessage> {
    await setStep(phone, "STEP_SALE_ITEMS", { items: [] });
    return makeOutbound({
      bodyText:
        "💵 Wetin customer buy? Type like:\\n*2 RICE-PAINT, 1 GARRI-PAINT*",
      buttons: [MENU_CANCEL],
    });
  }`;
const newStartSale = `  async function startSale(phone: string, merchantId?: number): Promise<OutboundMessage> {
    await setStep(phone, "STEP_SALE_ITEMS", { items: [] });
    if (merchantId) {
      const products = await repo.listProducts(merchantId);
      const rows = products.filter((p) => p.stockQty > 0).slice(0, 9).map((p) => ({
        id: "SALE_PICK:" + p.skuCode,
        title: clip(p.name, 24),
        description: clip(naira(p.unitPriceNgn) + " • " + p.stockQty + " in stock", 72),
      }));
      if (rows.length > 0) {
        return makeOutbound({
          bodyText: "💵 Which item did customer buy? Tap from the list below 👇\n(Or type manually: *2 RICE-PAINT*)",
          listButtonLabel: "🛒 Pick Item",
          listSections: [
            { title: "In Stock", rows },
            { title: "Other", rows: [{ id: "SALE_TYPE_ITEM", title: "Type item name", description: "Type the item and qty manually" }] },
          ],
        });
      }
    }
    return makeOutbound({
      bodyText: "💵 Wetin customer buy? Type like:\\n*2 RICE-PAINT, 1 GARRI-PAINT*",
      buttons: [MENU_CANCEL],
    });
  }`;
t = t.replace(oldStartSale, newStartSale);

// 2. Update SALE_NEW call to pass merchantId
t = t.replace('    if (id === "SALE_NEW") return startSale(phone);', '    if (id === "SALE_NEW") return startSale(phone, merchantId);');

// 3. stockView: use STOCK_QTY:{sku} instead of STOCK_ADD
t = t.replace(
  '        { id: "STOCK_ADD", title: "\u2795 Add Stock" },\n        { id: "MENU_HOME", title: "\u2b05\ufe0f Menu" },',
  '        { id: "STOCK_QTY:" + p.skuCode, title: "\u2795 Add Stock" },\n        { id: "MENU_HOME", title: "\u2b05\ufe0f Menu" },'
);

writeFileSync(f, t, "utf8");
console.log("patch2 done, len=" + t.length);