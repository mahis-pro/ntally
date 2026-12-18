# Requirements Document

## Introduction
Ntally is a merchant-only WhatsApp bookkeeping assistant for a Nigerian micro-retailer (Aunty Fatima, Oja Oba Market, Ilorin). She records sales, credit (Owó mi), stock, and expenses by text or voice note through her shop's own WhatsApp number; the system maintains inventory-based records, sends multilingual debt reminders, and produces a daily profit tally. The entire build runs on free-tier infrastructure (Meta Cloud API in-window replies, Gemini free tier, SQLite/Supabase, Render).

## Requirements

### Access & Role
- **Requirement 1.1 (Must):** The bot shall operate on a real WhatsApp number registered with the Meta Cloud API, serving multiple merchants. All interactive replies (buttons, lists, text) shall be sent inside the 24-hour service window, incurring no charge.
- **Requirement 12.1 (Must):** The platform is multi-tenant: any WhatsApp user may onboard as a merchant by messaging the bot number and completing a guided in-chat signup (name, shop name, market/location). Each merchant sees only their own products, sales, credit, expenses, and tally.
- **Requirement 1.3 (Must):** A developer-only `POST /api/chat` endpoint shall exercise the same router and AI stack as the WhatsApp webhook, for debugging without sending WhatsApp messages.

### Interactive Menu & Session
- **Requirement 2.1 (Must):** The merchant menu shall offer `📦 Stock`, `📒 Owó Mi (Credit)`, `📊 Today's Tally`, plus entry points `SALE_NEW`, `CREDIT_NEW`, `EXPENSE_NEW` — rendered as WhatsApp reply buttons / list pickers.
- **Requirement 2.2 (Must):** Button or list taps shall be handled deterministically by action ID, with no LLM call.
- **Requirement 2.3 (Must):** Free text, voice, or photo input missing required details shall trigger exactly one leading question with 2–3 tappable options, tracked in a per-session state machine (`chat_sessions.current_step`, `draft_payload`).

### Inventory & Sales
- **Requirement 3.1 (Must):** Every sale shall be recorded against catalogue SKUs and shall decrement stock atomically; a sale exceeding available stock shall be rejected in full.
- **Requirement 3.2 (Must):** Each sale shall be typed `CASH` or `CREDIT`; a `CREDIT` sale shall create a matching open entry in the credit ledger for the exact sale total.
- **Requirement 3.3 (Must):** When stock crosses the reorder threshold after a sale, the system shall send the merchant a low-stock alert with a ready-to-forward supplier restock draft, at most once per crossing.
- **Requirement 3.4 (Must):** The merchant shall be able to add stock or new products by text, voice note, or photo, confirmed via a preview card before commit.

### Credit Ledger (Owó mi)
- **Requirement 4.1 (Must):** The merchant shall record standalone credit entries (debtor name, amount, due date, reminder language: Yoruba, Hausa, Pidgin, or English) via guided steps.
- **Requirement 4.2 (Must):** The merchant shall send a payment reminder in the debtor's preferred language containing the exact outstanding balance, as an in-window reply or forwardable text — never a paid template message.
- **Requirement 4.3 (Must):** The merchant shall settle a debt, removing it from open-credit totals.

### Expenses & Daily Tally
- **Requirement 5.1 (Must):** The merchant shall log expenses (description, amount) via guided steps or natural text.
- **Requirement 5.2 (Must):** `📊 Today's Tally` shall produce: sales count and revenue, expenses total, profit, top 3 items sold, low-stock list, open credit total, and cash expected from credit due tomorrow — all computed in SQL/TypeScript.
- **Requirement 5.3 (Should):** An optional 19:30 WAT cron shall send the tally only when the merchant messaged the system that day (staying within the free service window).

### AI Behavior
- **Requirement 6.1 (Must):** Free text and transcribed voice in English, Nigerian Pidgin, Yoruba, or Hausa shall be parsed by Gemini into structured tool calls; the LLM shall never compute totals.
- **Requirement 6.2 (Must):** Voice notes (.ogg) shall be transcribed then parsed as text. Product photos shall extract stock/product data into a confirm card.
- **Requirement 6.3 (Must):** On Gemini API failure or quota exhaustion, the system shall degrade to deterministic button flows and remain usable.

### Data & Infrastructure
- **Requirement 7.1 (Must):** The system shall persist to SQLite (`DB_DRIVER=sqlite`) locally and Supabase Postgres (`DB_DRIVER=supabase`) in production, behind one repository interface, with identical schema semantics.
- **Requirement 7.2 (Must):** Duplicate webhook deliveries shall be ignored via a `processed_messages` idempotency guard.
- **Requirement 7.3 (Must):** Webhook requests shall be verified (hub token, X-Hub-Signature-256) before processing.
- **Requirement 7.4 (Must):** Every newly onboarded merchant starts with the 15 Oja Oba starter SKUs (editable/deletable) and an empty ledger. There is no pre-seeded demo merchant; all merchants are created via onboarding. 
- **Requirement 7.5 (Must):** Production shall deploy on a free host (Render) with the webhook publicly reachable; local development shall use a free tunnel (Cloudflare) for the webhook URL.

## Glossary
- **Owó mi:** Yoruba for "my money"; the credit book of customers who owe the merchant.
- **Paint:** 4L bucket, a common Nigerian market measure (~2.5–3 kg for grains).
- **Service window:** 24-hour period after the user's last inbound message during which free-form replies are free.
- **Leading question:** one clarifying question per turn with tappable button options.
- **Sku:** catalogue product code, e.g. `RICE-PAINT`.


