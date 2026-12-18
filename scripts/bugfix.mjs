import { readFileSync, writeFileSync } from "fs";
const f = "src/router/actionRouter.ts";
let t = readFileSync(f, "utf8");

// Bug 1: greeting interceptor fires mid-transaction
// Add step === "IDLE" guard so it only triggers when no active flow
const oldGreeting = `        // Greeting interceptor: hi/hello/hey etc. -> welcome back or menu (no LLM needed)
        const greetings = /^(hi|hello|hey|howdy|hola|good morning|good afternoon|good evening|good day|how far|wetin|oya|yo|sup|hiya|start|menu|help|home|start over)[s!?.]*$/i;
        if (greetings.test(text.trim())) {
          return home(phone);
        }`;
const newGreeting = `        // Greeting interceptor: only fires at IDLE (not mid-transaction)
        const greetings = /^(hi|hello|hey|howdy|hola|good morning|good afternoon|good evening|good day|how far|wetin|oya|yo|sup|hiya|start|menu|help|home|start over)[\\s!?.]*$/i;
        if (step === "IDLE" && greetings.test(text.trim())) {
          return home(phone);
        }`;
t = t.replace(oldGreeting, newGreeting);

// Bug 2 + 3: stock qty text handler - re-fetch product after adjustStock for correct qty
// Also reset is already there - the display just uses stale p.stockQty
const oldStockText = `        const p = await repo.getProductBySku(merchantId, sd.skuCode);
        if (!p) return home(phone);
        await repo.adjustStock(merchantId, sd.skuCode, qty);
        await reset(phone);
        return makeOutbound({
          bodyText: "✅ Stock updated — *" + p.name + "* now has " + (p.stockQty + qty) + " " + p.unit + "s.",`;
const newStockText = `        const p = await repo.getProductBySku(merchantId, sd.skuCode);
        if (!p) return home(phone);
        await repo.adjustStock(merchantId, sd.skuCode, qty);
        await reset(phone);
        const updated = await repo.getProductBySku(merchantId, sd.skuCode);
        return makeOutbound({
          bodyText: "✅ Stock updated — *" + p.name + "* now has " + (updated?.stockQty ?? p.stockQty + qty) + " " + p.unit + "s.",`;
t = t.replace(oldStockText, newStockText);

// Bug 2 + 3: stock qty button handler (STOCK_QTY_OK) - same fix
const oldStockBtn = `      const p = await repo.getProductBySku(merchantId, sku);
      if (!p || !Number.isFinite(qty) || qty < 1) return home(phone);
      await repo.adjustStock(merchantId, sku, qty);
      await reset(phone);
      return makeOutbound({
        bodyText: "✅ Stock updated — *" + p.name + "* now has " + (p.stockQty + qty) + " " + p.unit + "s.",`;
const newStockBtn = `      const p = await repo.getProductBySku(merchantId, sku);
      if (!p || !Number.isFinite(qty) || qty < 1) return home(phone);
      await repo.adjustStock(merchantId, sku, qty);
      await reset(phone);
      const updatedP = await repo.getProductBySku(merchantId, sku);
      return makeOutbound({
        bodyText: "✅ Stock updated — *" + p.name + "* now has " + (updatedP?.stockQty ?? p.stockQty + qty) + " " + p.unit + "s.",`;
t = t.replace(oldStockBtn, newStockBtn);

writeFileSync(f, t, "utf8");
console.log("done");