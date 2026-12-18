# Implementation Plan: Ntally WhatsApp Bookkeeping MVP

## Overview
Build the multi-tenant WhatsApp bookkeeping bot on free-tier infrastructure. Any trader who messages the bot number is onboarded (name, shop, location) and gets their own inventory, sales, credit ledger, expenses, and daily tally — all scoped per merchant. All money-touching logic is deterministic TypeScript/SQL; Gemini handles free text and voice.

## Task Dependency Graph

```json
{
  "waves": [
    {"id": 0, "tasks": ["1.1"]},
    {"id": 1, "tasks": ["1.2"]},
    {"id": 2, "tasks": ["2.1"]},
    {"id": 3, "tasks": ["2.2"]},
    {"id": 4, "tasks": ["3.1"]},
    {"id": 5, "tasks": ["3.2"]},
    {"id": 6, "tasks": ["4.1"]},
    {"id": 7, "tasks": ["5.1", "6.1"]},
    {"id": 8, "tasks": ["7.1"]},
    {"id": 9, "tasks": ["8.1"]},
    {"id": 10, "tasks": ["9.1"]},
    {"id": 11, "tasks": ["10.1"]},
    {"id": 12, "tasks": ["12.1"]},
    {"id": 13, "tasks": ["12.2"]},
    {"id": 14, "tasks": ["11.1"]}
  ]
}
```

## Notes
- Stack: Node 20/22 + TypeScript + Fastify + Zod + better-sqlite3 + pg + @google/genai + Vitest.
- All arithmetic/mutations live in services + StoreRepository; the LLM only emits structured tool calls.
- DB_DRIVER switches sqlite/supabase; keep SQL compatible with both.
- Tests use in-memory SQLite; Gemini mocked at SDK boundary; webhook tested with signed fixtures.

## Tasks

- [x] 1.1. Init npm project, strict tsconfig, vitest, folder structure per design Component map; `src/config.ts` env parsing (fail fast on missing vars per DB_DRIVER), `.env.example`.
- [x] 1.2. `src/types.ts` Zod schemas (OutboundMessage, ActionButton, ListRow, ListSection); `src/index.ts` Fastify with `/health`. Tests: valid/invalid OutboundMessage; config fail-fast. Demo: `npm run dev` serves /health.
- [x] 2.1. `src/db/repository.ts`: StoreRepository interface + SqliteRepository covering all 7 tables (in-memory compatible).
- [x] 2.2. `src/db/seed.ts` auto-seed on empty boot (merchant, 15 SKUs, 2 credit entries per PRD section 5). Tests: seed counts; atomic sale commit decrements stock and rejects insufficient stock; low-stock query. Demo: console dump of catalogue + ledger.
- [x] 3.1. `src/router/actionRouter.ts`: all Action IDs (MENU_*, SALE_NEW, CREDIT_NEW, CREDIT_SETTLE/REMIND:{id}, EXPENSE_NEW, STOCK_VIEW:{sku}); session steps STEP_*; one leading question per turn with 2-3 buttons; `onFreeText` injection point (stub).
- [x] 3.2. Tests: scripted CREDIT_NEW flow and menu flow; assert draft_payload transitions. Demo: CLI harness `npm run chat`.
- [x] 4.1. `POST /api/chat` (text/buttonId/voicePath/imageBase64 -> OutboundMessage) and `GET /api/state` snapshot. Tests: menu round-trip; sale reflected in state. Demo: curl menu -> log sale -> DB updated.
- [x] 5.1. `src/services/salesService.ts`: `commitSale(items, paymentType, debtorName?)` single transaction; CREDIT sale upserts matching open ledger entry; low-stock alert + supplier restock draft once per crossing (low_stock_alerted flag, reset on restock). Tests: multi-item totals, credit ledger amount equals sale total, insufficient stock rejects whole sale, alert fires once. Demo: mixed cash+credit sale via /api/chat.
- [x] 6.1. `src/services/creditService.ts`: create/settle/list open debts; reminder templates in yoruba/hausa/pidgin/english with exact balance; in-window reply or forwardable text only. Tests: settle removes from totals; all 4 reminders contain exact amount + name. Demo: record, remind, settle.
- [x] 7.1. `src/services/expenseService.ts` + `briefService.ts`: tally = sales count/revenue, expenses, profit, top 3 items, low stock, open credit, credit due tomorrow; MENU_TALLY trigger; optional node-cron 19:30 WAT gated on merchant activity that day. Tests: seeded day yields correct profit; brief contains all sections. Demo: log sales/expenses, tap tally.
- [x] 8.1. `src/ai/orchestrator.ts` (@google/genai): system prompt + tool functions (prepare_sale_draft, ask_leading_question, prepare_product_upsert, create_credit_entry, settle_credit_entry); Pidgin/Yoruba/Hausa parsing; .ogg transcription; photo extraction to confirm card; degrade to button flows on API error. Tests (mocked SDK): pidgin sale -> correct tool args; ambiguous item -> one leading question; degraded mode serves menus. Demo: simulated voice note end-to-end.
- [x] 9.1. `src/adapters/whatsapp.ts`: OutboundMessage -> Meta interactive payloads; `POST/GET /webhook/whatsapp` (hub verify, X-Hub-Signature-256, processed_messages idempotency, media download); non-merchant polite auto-reply; setup doc (Meta app, number registration, webhook subscription). Tests: bad signature rejected; replay ignored; button payload routes to router. Demo: live phone chat — menu buttons, log a sale, stock drops.
- [x] 10.1. `scripts/supabase_init.sql` full DDL; `SupabasePostgresRepository` via pg (RETURNING id, SERIAL, BOOLEAN differences). Tests: repository suite parameterized over sqlite + test Postgres, both green. Demo: DB_DRIVER=supabase, live sale visible in Supabase dashboard.
- [x] 12.1. Multi-tenant foundation: any sender who messages the bot is auto-onboarded (guided ONBOARD_NAME/SHOP/LOCATION steps, creates merchant row + 15 starter SKUs); all repository/service/router calls scoped by merchant_id derived from sender phone; MERCHANT_PHONE env removed from auth (optional ADMIN_PHONE for future use); per-merchant daily brief cron; /api/chat accepts optional `phone` param to simulate any merchant. Tests: two merchants fully isolated (products/sales/tally/credit do not bleed), onboarding flow end-to-end via /api/chat, existing service tests pass with scoped repo.
- [x] 12.2. Multi-tenant polish + smoke: seed.ts provides per-merchant starter catalogue only (no pre-seeded demo merchant); /api/state scoped to `?phone=` param; webhook routes per-sender merchant; README + WHATSAPP_SETUP updated (remove MERCHANT_PHONE auth note, add onboarding description); full two-merchant smoke demo via /api/chat. Tests green (full suite).
- [~] 11.1. Render free deploy (build/start, env in dashboard); cold-start handling; README runbook (onboarding, webhook setup, tunnel, both DB modes, seed/reset, troubleshooting). Demo: full live smoke — onboard a new merchant, cash sale, credit sale, expense, tally, reminder, settle.
