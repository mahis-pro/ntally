import { readFileSync, writeFileSync } from 'fs';
const f = 'src/router/actionRouter.ts';
let t = readFileSync(f, 'utf8');

// 1. Add new steps
t = t.replace('  | "STEP_STOCK_UPSERT"\n  // --- Onboarding',
  '  | "STEP_STOCK_UPSERT"\n  | "STEP_STOCK_QTY"\n  | "STEP_SALE_QTY"\n  // --- Onboarding');

// 2. Add draft interfaces
t = t.replace('interface OnboardDraft {',
  'interface StockQtyDraft { skuCode: string }\ninterface SaleQtyDraft { skuCode: string; items?: { skuCode: string; qty: number }[] }\n\ninterface OnboardDraft {');

// 3. Update Draft type
t = t.replace('type Draft = SaleDraft | CreditDraft | ExpenseDraft | OnboardDraft | Record<string, never>;',
  'type Draft = SaleDraft | CreditDraft | ExpenseDraft | OnboardDraft | StockQtyDraft | SaleQtyDraft | Record<string, never>;');

// 4. AI unavailable message
t = t.replace('bodyText: "I no understand that one yet 😅 — pick from the menu below 👇",',
  'bodyText: "AI assistant no dey available right now 🤖\nUse the guided buttons below 👇",');

// 5. Add STOCK_QTY step in STEP_SALE_ITEMS to also merge existing items
t = t.replace('        return askSalePayment(phone, { items });',
  'const existing = (d as SaleDraft).items ?? [];\n        const merged = [...existing, ...items];\n        return askSalePayment(phone, { items: merged });');

writeFileSync(f, t, 'utf8');
console.log('patch applied, len=' + t.length);