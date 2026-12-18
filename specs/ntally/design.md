# Design — Ntally WhatsApp Bookkeeping MVP

## Overview
Ntally is a merchant-only bookkeeping assistant living on a real WhatsApp number (Meta Cloud API). Aunty Fatima logs sales, credit (Owó mi), stock, and expenses by text or voice note; deterministic code keeps the books. Zero-cost stack: Meta Cloud API (free in-window service replies), Gemini free tier, SQLite local / Supabase Postgres free cloud, Cloudflare Tunnel dev, Render free hosting. No web demo simulator; a minimal `/api/chat` HTTP endpoint serves debugging.

## Context
Original PRD planned a `/demo` web simulator and a customer-facing ordering bot. This build drops both: the bot serves one merchant as a voice-enabled notebook. Everything else in the PRD (interactive buttons/lists, deterministic router, inventory atomicity, multilingual reminders, dual DB) carries over.

## Goals / Non-Goals
**Goals:** inventory-based sale logging (atomic stock decrement), cash/credit typing (credit sale → ledger entry), standalone credit ledger with multilingual reminders, expense tracking, daily tally with profit, voice/free-text/photo entry via Gemini, deterministic button fast-path.
**Non-Goals:** customer-facing bot, payments, delivery dispatch, template messages outside the 24h window, web UI, WhatsApp Flows (input boxes) — slot-filling via buttons + leading questions instead.

## Architecture

Component list: inbound (/webhook/whatsapp, /api/chat) → ctionRouter (deterministic for button taps, delegates free text/voice/photo to the Gemini orchestrator) → services (all arithmetic/mutations) → StoreRepository (SQLite or Supabase via DB_DRIVER) → whatsappAdapter (Meta Cloud API payloads). Unknown senders enter a guided onboarding flow (name, shop, location) and become merchants; all data is scoped per merchant.

## Components and Interfaces

Component list:
- `src/index.ts` — Fastify app: `POST /webhook/whatsapp`, `POST /api/chat`, `GET /api/state`, `GET /health`.
- `src/config.ts` — env: `DB_DRIVER, DATABASE_URL, GEMINI_API_KEY, WHATSAPP_TOKEN, WHATSAPP_PHONE_ID, VERIFY_TOKEN, MERCHANT_PHONE, PORT`.
- `src/types.ts` — Zod schemas (below).
- `src/db/repository.ts` — `StoreRepository` interface + `SqliteRepository` (+ `SupabasePostgresRepository` in Task 10); `src/db/seed.ts` (15 SKUs, 2 credit entries).
- `src/router/actionRouter.ts` — deterministic dispatch by action ID; passes free text/voice/photo to injected `onFreeText` hook (Gemini in Task 8).
- `src/ai/orchestrator.ts` — `@google/genai` tool-calling; structured calls only, no prose arithmetic.
- `src/services/` — `salesService` (atomic commit, low-stock alert), `creditService` (ledger + reminders), `expenseService`, `briefService` (profit tally).
- `src/adapters/whatsapp.ts` — `OutboundMessage` → Meta interactive payloads; webhook signature + media download.

### OutboundMessage (Zod, shared contract)
```typescript
interface ActionButton { id: string; title: string }        // ≤3, title ≤20 chars
interface ListRow { id: string; title: string; description: string } // ≤24/72 chars
interface ListSection { title: string; rows: ListRow[] }
interface OutboundMessage {
  bodyText: string;
  buttons?: ActionButton[];
  listButtonLabel?: string; listSections?: ListSection[];
}
```

### Action IDs
`MENU_HOME | MENU_STOCK | MENU_CREDIT | MENU_TALLY | SALE_NEW | CREDIT_NEW | CREDIT_SETTLE:{id} | CREDIT_REMIND:{id} | EXPENSE_NEW | STOCK_VIEW:{sku}`
Session steps: `STEP_SALE_ITEMS | STEP_SALE_PAYMENT | STEP_CREDIT_NAME | STEP_CREDIT_AMOUNT | STEP_CREDIT_DUE | STEP_CREDIT_LANG | STEP_EXPENSE_DESC | STEP_EXPENSE_AMOUNT | IDLE`.

### Gemini tool functions
`prepare_sale_draft({items:[{sku_code,qty}], payment_type?, debtor_name?})`, `ask_leading_question({question_text, next_step, updated_draft, quick_buttons})`, `prepare_product_upsert({sku_code?, name, unit, unit_price_ngn?, stock_delta?})`, `create_credit_entry({debtor_name, amount_ngn, due_date, preferred_language})`, `settle_credit_entry({debtor_name})`.

## Data Models
- `merchants` — name, shop_name, location, phone_number, closing_time.
- `products` — sku_code, name, category, aliases (JSON), unit, unit_price_ngn (int), stock_qty, reorder_threshold, low_stock_alerted.
- `sales` — merchant_id, payment_type ('CASH'|'CREDIT'), total_ngn, debtor_name?, created_at.
- `sale_items` — order→product_id, qty, unit_price_ngn, line_total_ngn.
- `expenses` — merchant_id, description, amount_ngn, created_at.
- `credit_ledger` — debtor_name, debtor_phone?, amount_ngn, due_date, preferred_language, status OPEN|SETTLED, settled_at.
- `chat_sessions` — phone_number (merchant row), current_step, draft_payload (JSON).
- `processed_messages` — message_id PK (idempotency).
SQLite: INTEGER PRIMARY KEY AUTOINCREMENT; Postgres: SERIAL. Both behind one `StoreRepository` interface.

## Key Flows
1. **Sale:** `SALE_NEW` tap or "sold 2 paints of rice" → draft card (LLM tool call or step machine) → payment question (CASH/CREDIT buttons) → credit asks debtor name → `commitSale` transaction: stock check+decrement, insert sale+items, credit sale upserts ledger → confirmation + low-stock restock draft if threshold crossed.
2. **Tally:** `MENU_TALLY` → SQL aggregates: revenue, expenses, profit, top 3 items, low stock, open credit, cash due tomorrow. node-cron at 19:30 WAT only sends if the merchant messaged that day (stays in free window).
3. **Reminder:** `CREDIT_REMIND:{id}` → hardcoded-language templates with exact balance; sent in-window or returned as forwardable text.
4. **Voice/photo:** webhook downloads media → Gemini transcribes/parses → same tool calls as text.

## Correctness Properties

### Property 1: Stock never goes negative
**Validates: Requirements 3.1, 3.3**
`commitSale` checks and decrements inside one transaction; insufficient stock rejects the whole sale.

### Property 2: Idempotent webhooks
**Validates: Requirements 7.2**
A replayed message_id never re-executes a mutation (`processed_messages`).

### Property 3: No LLM arithmetic
**Validates: Requirements 5.2, 6.1**
Every naira total is computed in SQL/TS services, never from LLM output.

### Property 4: Credit consistency
**Validates: Requirements 3.2, 4.3**
A credit sale's ledger amount always equals the sale total; settling removes it from open-credit aggregates.

### Property 5: Low-stock alert once
**Validates: Requirements 3.3**
Alert fires at most once per threshold crossing (flag reset on restock).

### Property 6: Profit correctness
**Validates: Requirements 5.1, 5.2**
Profit = revenue minus expenses, from one SQL aggregate over the day.

## Error Handling
- Bad webhook signature or missing verify → 401/403, no processing.
- Gemini API error/quota → degrade to deterministic button flows; bot remains usable, one-line notice.
- Unknown button ID / malformed draft → reset session to IDLE with main menu.
- Unknown sender → onboarding flow; new merchants get the 15-item starter catalogue; all queries scoped by merchant_id.
- DB driver mismatch → fail fast at boot on missing env vars.

## Testing Strategy
Vitest; in-memory SQLite for repository/service tests; Gemini mocked at SDK boundary; webhook tested with signed fixture payloads (reject bad signature, idempotent replay); repository suite parameterized over both drivers; final smoke checklist on the live number.

## Deployment
Dev: local Fastify + Cloudflare Tunnel, `DB_DRIVER=sqlite`. Prod: Render free (cold-start tolerated, Meta retries), `DB_DRIVER=supabase`, env in dashboard, `MERCHANT_PHONE` gates role.






