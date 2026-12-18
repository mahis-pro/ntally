import { readFileSync, writeFileSync } from "fs";
const f = "src/router/actionRouter.ts";
let t = readFileSync(f, "utf8");

// Add new button handlers before the STOCK_VIEW handler
const before = '    if (id.startsWith("STOCK_VIEW:")) return stockView(phone, merchantId, id.slice("STOCK_VIEW:".length));';
const newHandlers = `    // Carousel: pick from list -> ask qty
    if (id.startsWith("SALE_PICK:") && step === "STEP_SALE_ITEMS") {
      const sku = id.slice("SALE_PICK:".length).trim();
      const p = await repo.getProductBySku(merchantId, sku);
      if (!p) return home(phone);
      const existing = (d as SaleDraft).items ?? [];
      await setStep(phone, "STEP_SALE_QTY", { skuCode: sku, items: existing });
      return makeOutbound({
        bodyText: "How many *" + p.name + "* (" + p.unit + ") did customer buy?",
        buttons: [
          { id: "SALE_QTY:1", title: "1" },
          { id: "SALE_QTY:2", title: "2" },
          { id: "SALE_QTY:3", title: "3" },
        ],
      });
    }

    // Carousel: qty chosen -> add to basket
    if (id.startsWith("SALE_QTY:")) {
      if (step !== "STEP_SALE_QTY") return home(phone);
      const qty = Number(id.slice("SALE_QTY:".length));
      if (!Number.isFinite(qty) || qty < 1) return home(phone);
      const qd = d as SaleQtyDraft;
      const updatedItems = [...(qd.items ?? []), { skuCode: qd.skuCode, qty }];
      await setStep(phone, "STEP_SALE_ITEMS", { items: updatedItems });
      const names = updatedItems.map((i) => i.qty + "x " + i.skuCode).join(", ");
      return makeOutbound({
        bodyText: "Items so far: " + names + "\nAdd another item or confirm?",
        buttons: [
          { id: "PAY:CONFIRM_LIST", title: "✅ Done — Pay" },
          { id: "SALE_TYPE_ITEM", title: "Add another" },
          MENU_CANCEL,
        ],
      });
    }

    if (id === "PAY:CONFIRM_LIST") {
      if (step !== "STEP_SALE_ITEMS") return home(phone);
      const sd = d as SaleDraft;
      if (!sd.items?.length) return startSale(phone, merchantId);
      return askSalePayment(phone, sd);
    }

    if (id === "SALE_TYPE_ITEM") {
      const existing = (d as SaleDraft).items ?? [];
      await setStep(phone, "STEP_SALE_ITEMS", { items: existing });
      return makeOutbound({
        bodyText: "Type the item + qty, e.g. *2 RICE-PAINT* or *1 indomie*",
        buttons: [MENU_CANCEL],
      });
    }

    // Carousel: stock restock qty buttons
    if (id.startsWith("STOCK_QTY:")) {
      const sku = id.slice("STOCK_QTY:".length).trim();
      const p = await repo.getProductBySku(merchantId, sku);
      if (!p) return home(phone);
      await setStep(phone, "STEP_STOCK_QTY", { skuCode: sku });
      return makeOutbound({
        bodyText: "How many *" + p.unit + "* of *" + p.name + "* are you adding?",
        buttons: [
          { id: "STOCK_QTY_OK:5:" + sku, title: "5" },
          { id: "STOCK_QTY_OK:10:" + sku, title: "10" },
          { id: "STOCK_QTY_OK:20:" + sku, title: "20" },
        ],
      });
    }

    if (id.startsWith("STOCK_QTY_OK:")) {
      const parts = id.split(":");
      const qty = Number(parts[1]);
      const sku = parts.slice(2).join(":");
      const p = await repo.getProductBySku(merchantId, sku);
      if (!p || !Number.isFinite(qty) || qty < 1) return home(phone);
      await repo.adjustStock(merchantId, sku, qty);
      await reset(phone);
      return makeOutbound({
        bodyText: "✅ Stock updated — *" + p.name + "* now has " + (p.stockQty + qty) + " " + p.unit + "s.",
        buttons: [
          { id: "MENU_STOCK", title: "📦 Stock" },
          { id: "MENU_HOME", title: "⬅️ Menu" },
        ],
      });
    }

    ` + before;

t = t.replace(before, newHandlers);

// Add text case handlers for STEP_SALE_QTY and STEP_STOCK_QTY before the default case
const defCase = `      default:
        // IDLE: free text goes to the LLM hook (or deterministic fallback).
        return onFreeText(text, s);`;

const newCases = `      case "STEP_SALE_QTY": {
        const qty = Number(text.replace(/[^0-9]/g, ""));
        if (!qty || qty < 1) {
          return makeOutbound({ bodyText: "Type a number e.g. *5* 🔢", buttons: [MENU_CANCEL] });
        }
        const qd = d as SaleQtyDraft;
        const updatedItems = [...(qd.items ?? []), { skuCode: qd.skuCode, qty }];
        await setStep(phone, "STEP_SALE_ITEMS", { items: updatedItems });
        const names = updatedItems.map((i) => i.qty + "x " + i.skuCode).join(", ");
        return makeOutbound({
          bodyText: "Items so far: " + names + "\nAdd another item or confirm?",
          buttons: [
            { id: "PAY:CONFIRM_LIST", title: "✅ Done — Pay" },
            { id: "SALE_TYPE_ITEM", title: "Add another" },
            MENU_CANCEL,
          ],
        });
      }

      case "STEP_STOCK_QTY": {
        const qty = Number(text.replace(/[^0-9]/g, ""));
        if (!qty || qty < 1) {
          return makeOutbound({ bodyText: "Type a number e.g. *10* 🔢", buttons: [MENU_CANCEL] });
        }
        const sd = d as StockQtyDraft;
        const p = await repo.getProductBySku(merchantId, sd.skuCode);
        if (!p) return home(phone);
        await repo.adjustStock(merchantId, sd.skuCode, qty);
        await reset(phone);
        return makeOutbound({
          bodyText: "✅ Stock updated — *" + p.name + "* now has " + (p.stockQty + qty) + " " + p.unit + "s.",
          buttons: [
            { id: "MENU_STOCK", title: "📦 Stock" },
            { id: "MENU_HOME", title: "⬅️ Menu" },
          ],
        });
      }

      ` + defCase;

t = t.replace(defCase, newCases);

writeFileSync(f, t, "utf8");
console.log("patch3 done, len=" + t.length);