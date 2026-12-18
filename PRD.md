# Product Requirements Document (PRD): Ntally

| Metadata | Specification |
| :--- | :--- |
| **Product Name** | **Ntally** |
| **Tagline** | Tap-first, voice-enabled WhatsApp operating system for micro-retailers. |
| **Version** | `v0.3-MVP` (48-Hour Hackathon Build — Node.js / TypeScript Edition) |
| **Target Pilot Persona** | **Aunty Fatima** (38, Foodstuff & Provisions Trader, Oja Oba Market, Ilorin, Kwara State) |
| **Primary Interface** | WhatsApp (Interactive Buttons, List Pickers, Flows/Input Boxes, Voice & Text) + Web Demo Simulator (`/demo`) |
| **Backend Runtime** | **Node.js (v20/v22 LTS) + TypeScript + Fastify** |
| **Database Strategy** | Dual-mode **SQLite** (local/offline dev & fast tests) + **Supabase PostgreSQL** (cloud source of truth, Realtime inspector, `pg_cron`) |
| **Locale & Currency** | Nigerian Naira (`₦` / `NGN`), `WAT` (`Africa/Lagos`), English, Nigerian Pidgin, Yoruba, Hausa |

---

## 1. Problem Statement & Core Value Proposition

### 1.1 The Problem
Small traders in Nigerian markets like Oja Oba (Ilorin) handle **30–80 WhatsApp messages daily** across text, voice notes, and status replies. Because orders live in scattered chats, inventory is tracked mentally or in paper notebooks, and credit sales (*“Owó mi”*) rely on manual follow-ups:
* Traders lose repeat sales due to slow replies and accidental stockouts.
* Fast-moving items run out unexpectedly without supplier restock alerts.
* Credit balances go uncollected because manual debt reminders feel socially awkward or get forgotten.
* Traders close daily without accurate revenue totals, top-selling items, or tomorrow's expected cash inflow.
* Purely text-heavy chatbots create friction for busy traders and buyers; users need **tappable action buttons, structured list pickers, guided input boxes, and voice-note support**.

### 1.2 The Solution
**Ntally** turns WhatsApp into an interactive, low-friction business operating system:
1. **Interactive Tap-First & Guided Chat UX:** Uses WhatsApp Reply Buttons (up to 3 buttons), List Pickers (up to 10 rows), structured input forms (WhatsApp Flows / multi-step slot filling), and **conversational leading questions** (one clear question per turn) so users rarely have to type long sentences.
2. **Multimodal AI + Deterministic Node.js Backend:** Uses Gemini for voice transcription, photo-to-product extraction, intent parsing, and Yoruba/Hausa/Pidgin/English phrasing, while deterministic TypeScript + SQL transactions handle all prices, stock decrements, and credit balances.

---

## 2. Scope & Non-Goals (48-Hour MVP)

### 2.1 In Scope (Must-Have)
1. **Role-Aware Routing (`MERCHANT` vs. `CUSTOMER`):** Routes messages based on whether the sender phone matches Aunty Fatima's registered merchant number.
2. **Interactive WhatsApp UI Engine:** Every outbound response uses a unified `OutboundMessage` schema supporting text, up to 3 quick-reply buttons, interactive list sections, and structured form prompts—rendered natively on Meta WhatsApp Cloud API and interactively inside the `/demo` web simulator.
3. **Guided Order Intake & Atomic Stock Decrement:** Customers can browse an interactive product list, disambiguate units via buttons (e.g., `Paint Bucket` vs. `50kg Bag`), answer a leading question for quantity/delivery location, and confirm orders that decrement stock atomically.
4. **Multimodal Smart Catalogue (Voice & Photo):** Merchant can dictate stock updates (*"Add 10 bags of semo at ₦18,000 each"*) or send a product photo, then tap `[✅ Confirm & Save]` or `[✏️ Edit]` before committing.
5. **Automated Low-Stock Alerting & Supplier Restock Draft:** When an order drops `stock_qty <= reorder_threshold`, Ntally immediately alerts the merchant with a ready-to-forward supplier restock message.
6. **Credit-Book (*“Owó mi”*) & Multilingual Reminders:** Merchant logs credit via an interactive form/guided steps and sends polite payment reminders in **Yoruba, Hausa, Pidgin, or English**.
7. **Daily Business Brief:** Automated closing tally (scheduled via Supabase `pg_cron` or `node-cron` at `19:30 WAT`, or triggered via `[📊 Today's Tally]`) summarizing daily sales, top sellers, low stock, open debts, and cash due tomorrow.
8. **Split-Screen Web Demo Simulator (`/demo`):** Side-by-side interactive Customer Phone + Aunty Fatima Merchant Phone + Live Database Inspector (`products`, `orders`, `credit_ledger`) with a 50-message replay runner.

### 2.2 Out of Scope (Strictly Excluded)
* Payment gateways (Paystack/Flutterwave), virtual accounts, or bank transfer verification.
* Third-party delivery rider dispatch or live GPS tracking.
* Multi-branch warehouse transfers, tax/VAT filing, or double-entry accounting.

---

## 3. System Architecture & Node.js Tech Stack

### 3.1 Core Architectural Principle
* **Keep arithmetic and state mutations out of LLM prose.** All Naira (`₦`) totals, stock checks, inventory decrements, and daily brief aggregations must execute in deterministic TypeScript/SQL transactions.
* **Deterministic Button Fast-Path:** When a user taps a button or list row (`button_reply.id` / `list_reply.id`), route directly by action ID (`MENU_*`, `PICK_SKU:*`, `ORDER_*`, `STOCK_*`, `CREDIT_*`, `REMIND_*`) without invoking the LLM.
* **Conversational Slot-Filling:** When free text or voice is received, check `chat_sessions.current_step` first; if required slots are missing, emit **at most one leading question** paired with 2–3 quick-reply buttons.

```text
┌───────────────────────────────────────────────────────────────────────────┐
│                         INBOUND INTERFACES                                │
│  [WhatsApp Cloud API / Twilio]           [Web Demo Simulator (/demo)]     │
│  (Buttons, Lists, Flows, Voice, Text)    (Clickable Pills, Modals, Replay)│
└────────────────┬─────────────────────────────────────────┬────────────────┘
                 │                                         │
                 ▼                                         ▼
┌───────────────────────────────────────────────────────────────────────────┐
│                 NODE.JS / TYPESCRIPT BACKEND (Fastify)                    │
│  ┌──────────────────────┐   ┌──────────────────────────────────────────┐  │
│  │ 1. Webhook & Session │──▶│ 2. Deterministic Action Router           │  │
│  │ - Idempotency check  │   │ - Handles MENU_*, PICK_SKU:*, ORDER_*,   │  │
│  │ - Load chat_sessions │   │   STOCK_*, CREDIT_*, REMIND_* (<200ms)   │  │
│  └──────────────────────┘   └────────────────────┬─────────────────────┘  │
│                                                  │ (If Free Text/Voice/Img)│
│                                                  ▼                        │
│  ┌──────────────────────────────────────────────────────────────────────┐ │
│  │ 3. Multimodal AI Agent (@google/genai - Structured Tool Calls)       │ │
│  │ - Transcribes .ogg voice notes & parses product photos               │ │
│  │ - Extracts entities OR emits 1 Leading Question + Suggested Buttons  │ │
│  └───────────────────────────────────────────────┬──────────────────────┘ │
│                                                  ▼                        │
│  ┌──────────────────────────────────────────────────────────────────────┐ │
│  │ 4. Store Repository Layer (SQLite + Supabase PostgreSQL)             │ │
│  │ - DB_DRIVER="sqlite" (better-sqlite3) OR "supabase" (pg / Supabase)  │ │
│  │ - Atomic stock decrement, low-stock alerts, credit & brief queries   │ │
│  └──────────────────────────────────────────────────────────────────────┘ │
└───────────────────────────────────────────────────────────────────────────┘
```

### 3.2 Tech Stack

| Layer | Choice | Implementation Details |
| :--- | :--- | :--- |
| **Runtime & Language** | **Node.js 20/22 LTS + TypeScript** | Shared language across Fastify server, scripts, and optional Supabase Edge Functions. |
| **HTTP Server** | **Fastify** (`@fastify/static`, `@fastify/cors`) | Low-overhead async webhook handling, serves `/webhook/whatsapp`, `/api/chat`, `/api/state`, and `/demo`. |
| **Schema Validation** | **Zod** | Enforces strict runtime validation for inbound webhooks, `OutboundMessage` payloads, session state, and Gemini tool arguments. |
| **Database (Hybrid)** | **SQLite (`better-sqlite3`) + Supabase PostgreSQL (`pg` / `@supabase/supabase-js`)** | Abstracted behind `StoreRepository` so local offline development uses `./ntally.db` and cloud deployment uses Supabase Postgres via `DB_DRIVER` env var. |
| **Cloud Cron & Storage** | **Supabase `pg_cron` + Storage + `node-cron`** | `pg_cron` triggers daily closing brief at `30 18 * * *` UTC (`19:30 WAT`); `node-cron` serves as local fallback when running in SQLite mode. |
| **Messaging Gateway** | **Meta WhatsApp Cloud API** (primary) + **Twilio Adapter** (fallback) | Abstracted via `WhatsAppAdapter`. Meta Cloud API renders native Reply Buttons, List Messages, and WhatsApp Flows; Twilio fallback renders numbered quick-reply prompts (`1️⃣`, `2️⃣`, `3️⃣`). |
| **AI & Multimodal** | **Google Gemini (`@google/genai` SDK)** | Processes text, WhatsApp `.ogg` audio voice notes, and product images with enforced JSON / Function Calling schemas. |
| **Demo Frontend** | **HTML5 + Tailwind CSS + Alpine.js** (`public/demo.html`) | Zero-build single file served by Fastify with interactive phone mockups, clickable buttons/lists, input modals, and live DB tables. |

---

## 4. Database Schema (SQLite & Supabase Compatible)

Coding agents must create both a local SQLite initializer and `scripts/supabase_init.sql` (Postgres) implementing these 7 tables:

```sql
-- 1. Merchant profile (Seeded with Aunty Fatima)
-- Note: Use INTEGER PRIMARY KEY AUTOINCREMENT in SQLite; SERIAL PRIMARY KEY in Postgres
CREATE TABLE merchants (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    shop_name TEXT NOT NULL,
    location TEXT NOT NULL,
    phone_number TEXT UNIQUE NOT NULL,    -- E.164 format e.g. '+2348012345678'
    closing_time TEXT DEFAULT '19:30'
);

-- 2. Product catalogue
CREATE TABLE products (
    id SERIAL PRIMARY KEY,
    merchant_id INTEGER NOT NULL REFERENCES merchants(id),
    sku_code TEXT UNIQUE NOT NULL,          -- e.g., 'RICE-PAINT', 'OIL-1L'
    name TEXT NOT NULL,                     -- e.g., 'Rice (Paint Bucket)'
    category TEXT NOT NULL DEFAULT 'Grains & Staples',
    aliases TEXT NOT NULL,                  -- JSON string: '["paint of rice", "iresi"]'
    unit TEXT NOT NULL,                     -- 'paint', 'bag', 'litre', 'keg', 'carton', 'pack', 'roll', 'tin'
    unit_price_ngn INTEGER NOT NULL,        -- Whole Naira integer e.g., 4800
    stock_qty INTEGER NOT NULL DEFAULT 0,
    reorder_threshold INTEGER NOT NULL DEFAULT 5,
    low_stock_alerted BOOLEAN NOT NULL DEFAULT FALSE,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- 3. Customer orders
CREATE TABLE orders (
    id SERIAL PRIMARY KEY,
    merchant_id INTEGER NOT NULL REFERENCES merchants(id),
    customer_phone TEXT NOT NULL,
    customer_name TEXT DEFAULT 'WhatsApp Customer',
    delivery_area TEXT DEFAULT 'Shop Pickup',
    total_ngn INTEGER NOT NULL,
    payment_type TEXT NOT NULL DEFAULT 'CASH_OR_TRANSFER', -- 'CASH_OR_TRANSFER' | 'CREDIT'
    status TEXT NOT NULL DEFAULT 'CONFIRMED',              -- 'CONFIRMED' | 'CANCELLED'
    raw_message TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- 4. Order line items
CREATE TABLE order_items (
    id SERIAL PRIMARY KEY,
    order_id INTEGER NOT NULL REFERENCES orders(id),
    product_id INTEGER NOT NULL REFERENCES products(id),
    qty INTEGER NOT NULL,
    unit_price_ngn INTEGER NOT NULL,
    line_total_ngn INTEGER NOT NULL
);

-- 5. Credit-book ("Owó mi")
CREATE TABLE credit_ledger (
    id SERIAL PRIMARY KEY,
    merchant_id INTEGER NOT NULL REFERENCES merchants(id),
    debtor_name TEXT NOT NULL,
    debtor_phone TEXT,
    amount_ngn INTEGER NOT NULL,
    due_date DATE NOT NULL,
    preferred_language TEXT NOT NULL DEFAULT 'pidgin', -- 'yoruba' | 'hausa' | 'pidgin' | 'english'
    status TEXT NOT NULL DEFAULT 'OPEN',               -- 'OPEN' | 'SETTLED'
    notes TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    settled_at TIMESTAMP
);

-- 6. Interactive conversation state machine (Required for buttons & leading questions)
CREATE TABLE chat_sessions (
    phone_number TEXT PRIMARY KEY,
    role TEXT NOT NULL,                     -- 'MERCHANT' | 'CUSTOMER'
    current_step TEXT NOT NULL DEFAULT 'IDLE',
    draft_payload TEXT NOT NULL DEFAULT '{}', -- JSON state for multi-step flows/buttons
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- 7. Webhook idempotency guard
CREATE TABLE processed_messages (
    message_id TEXT PRIMARY KEY,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
```

---

## 5. Seed Dataset: Aunty Fatima's Oja Oba Store

Run `src/db/seed.ts` automatically on server boot if `merchants` is empty:

* **Merchant:** `name="Aunty Fatima"`, `shop_name="Fatima Foodstuff & Provisions"`, `location="Oja Oba Market, Ilorin"`, `phone_number="+2348012345678"`
* **Initial Credit Ledger Entries (for immediate Owó mi demo):**
  1. `Mama Bola` (`+2348022222222`) — `₦14,500`, `due_date = tomorrow`, `language = "yoruba"`, `status = "OPEN"`
  2. `Brother Tunde` (`+2348033333333`) — `₦8,000`, `due_date = yesterday` (overdue), `language = "pidgin"`, `status = "OPEN"`
* **15 Seeded Products:**

| SKU | Product Name | Category | Aliases | Unit | Price (`₦`) | Stock | Reorder At |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `RICE-PAINT` | Rice (Paint Bucket) | Grains & Staples | `["paint of rice", "rice paint", "iresi"]` | `paint` | `4800` | `18` | `5` |
| `RICE-50KG` | Rice (50kg Bag) | Grains & Staples | `["bag of rice", "50kg rice"]` | `bag` | `78000` | `6` | `2` |
| `BEANS-PAINT` | Honey Beans (Paint) | Grains & Staples | `["paint of beans", "oloyin beans", "ewa"]` | `paint` | `4200` | `12` | `4` |
| `GARRI-PAINT` | Yellow Garri (Paint) | Grains & Staples | `["paint of garri", "garri", "ijebu garri"]` | `paint` | `2500` | `20` | `5` |
| `SEMO-10KG` | Semovita (10kg Bag) | Grains & Staples | `["bag of semo", "semo", "semovita"]` | `bag` | `18000` | `8` | `3` |
| `OIL-1L` | Groundnut Oil (1L) | Cooking Oils | `["1 litre oil", "groundnut oil", "ororo"]` | `litre` | `2600` | `14` | `4` |
| `OIL-5L` | Groundnut Oil (5L Keg) | Cooking Oils | `["5 litre oil", "5L keg", "gallon oil"]` | `keg` | `12500` | `7` | `2` |
| `PALM-1L` | Red Palm Oil (1L) | Cooking Oils | `["palm oil", "epo pupa", "red oil"]` | `litre` | `2200` | `13` | `4` |
| `SPAG-CARTON` | Spaghetti (Carton) | Packaged Foods | `["carton of spaghetti", "pasta"]` | `carton` | `14500` | `9` | `3` |
| `INDOMIE-CTN` | Indomie Noodles (Carton) | Packaged Foods | `["carton of indomie", "noodles"]` | `carton` | `9200` | `15` | `4` |
| `TOMATO-ROLL` | Tomato Paste (Roll) | Packaged Foods | `["roll of tomato", "sachet tomato"]` | `roll` | `1800` | `16` | `5` |
| `MAGGI-PACK` | Seasoning Cubes (Pack) | Condiments | `["pack of maggi", "star maggi", "seasoning"]` | `pack` | `1400` | `25` | `6` |
| `SUGAR-PAINT` | Granulated Sugar (Paint) | Provisions | `["paint of sugar", "sugar"]` | `paint` | `4600` | `10` | `3` |
| `MILK-TIN` | Peak Milk (Tin) | Provisions | `["peak milk", "tin milk", "milk"]` | `tin` | `850` | `30` | `8` |
| `MILO-500G` | Milo Refill (500g) | Provisions | `["milo", "500g milo", "tea"]` | `pack` | `4300` | `11` | `3` |

---

## 6. Interactive UX & Conversational Leading Questions Spec

### 6.1 Unified Outbound Message Contract (TypeScript / Zod)
Every response generated by the backend must conform to this interface so both Meta WhatsApp Cloud API and the `/demo` Web Simulator render interactive controls:

```typescript
export interface ActionButton {
  id: string;    // Deterministic routing ID e.g. "ORDER_CONFIRM"
  title: string; // Max 20 chars for WhatsApp API compliance e.g. "✅ Confirm Order"
}

export interface ListRow {
  id: string;          // e.g. "PICK_SKU:RICE-PAINT"
  title: string;       // Max 24 chars e.g. "Rice (Paint Bucket)"
  description: string; // Max 72 chars e.g. "₦4,800 • 18 in stock"
}

export interface ListSection {
  title: string;
  rows: ListRow[];
}

export interface FormField {
  name: string;
  label: string;
  fieldType: "text" | "number" | "date" | "select";
  options?: string[];
}

export interface OutboundMessage {
  recipientPhone: string;
  bodyText: string;
  buttons?: ActionButton[];      // Max 3 reply buttons
  listButtonLabel?: string;      // Triggers list modal e.g. "🛒 Browse Shop"
  listSections?: ListSection[];
  formTitle?: string;            // Triggers WhatsApp Flow / Demo input box modal
  formFields?: FormField[];
}
```

### 6.2 Core Interactive Flows

#### A. Merchant Home & Quick Actions (Aunty Fatima)
* **Trigger:** Merchant sends `"Hi"`, `"Menu"`, or finishes any action.
* **Bot Response:**
  * `bodyText`: *"Welcome Aunty Fatima! 👋 Tap an option below, or send a voice note / product photo anytime."*
  * `buttons`:
    1. `{ id: "MENU_STOCK", title: "📦 Check/Add Stock" }`
    2. `{ id: "MENU_CREDIT", title: "📒 Owó Mi (Credit)" }`
    3. `{ id: "MENU_TALLY", title: "📊 Today's Tally" }`

#### B. Guided Credit Entry (*Owó Mi*) — Input Box / Leading Questions
* **Trigger:** Merchant taps `MENU_CREDIT` -> selects `CREDIT_NEW` (or says *"Record credit"*).
* **Behavior:**
  * On **WhatsApp Flows / Web Demo**: Opens an interactive input form (`formTitle: "Record New Credit (Owó Mi)"`) with fields: `Customer Name`, `Amount (₦)`, `Due Date`, and `Reminder Language` (`Yoruba`, `Pidgin`, `Hausa`, `English`).
  * On **Standard Chat (Conversational Leading Questions)**: Walks step-by-step via `chat_sessions.current_step`:
    * `STEP_CREDIT_NAME`: *"Who collected goods on credit? (Type their name or send a voice note)"*
    * `STEP_CREDIT_AMOUNT`: *"How much is {debtor_name}'s balance in Naira (₦)?"*
    * `STEP_CREDIT_DUE`: *"When did {debtor_name} promise to pay?"* + Buttons: `[Tomorrow]`, `[This Friday]`, `[Next Week]`
    * `STEP_CREDIT_LANG`: *"Which language should I use to remind {debtor_name}?"* + Buttons: `[Yoruba]`, `[Pidgin]`, `[Hausa]`
* **Reminder Action Card:** Once saved (or when selecting a debtor from the `Owó Mi` list), Ntally displays the exact debt and buttons:
  * `[📨 Send Reminder]` (`REMIND_SEND:{id}`)
  * `[✅ Mark as Paid]` (`CREDIT_SETTLE:{id}`)
  * `[🏠 Main Menu]` (`MENU_HOME`)

#### C. Customer Tap-First Ordering & Leading Questions
1. **Greeting / Browse:** Customer sends `"Hello"` -> Ntally replies with greeting + `listButtonLabel: "🛒 Browse Items"` listing all in-stock items grouped by category with Naira prices.
2. **Ambiguous Item Disambiguation:** Customer types `"I want rice"` -> Ntally asks one leading question:
   * `bodyText`: *"We have two sizes of Rice in stock today. Which one do you want?"*
   * `buttons`: `[Paint Bucket (₦4,800)]` (`PICK_SKU:RICE-PAINT`), `[50kg Bag (₦78,000)]` (`PICK_SKU:RICE-50KG`)
3. **Quantity & Delivery Slot-Filling:** Customer picks `RICE-PAINT` -> `current_step = "ORDER_QTY_DELIVERY"`:
   * `bodyText`: *"Rice (Paint Bucket) is ₦4,800 (18 available). How many paints do you want, and is it for Pickup or Delivery?"*
   * `buttons`: `[1 Paint - Pickup]`, `[2 Paints - Pickup]`, `[Enter Qty & Address]`
4. **Order Confirmation Card:** Customer replies `"2 paints to Tanke"` -> Ntally calculates `₦9,600` and presents:
   * `bodyText`: *"📋 *Order Preview:*\n• 2x Rice (Paint Bucket) — ₦9,600\n• Delivery: Tanke\n*Total: ₦9,600*"*
   * `buttons`: `[✅ Confirm Order]` (`ORDER_CONFIRM`), `[➕ Add More]` (`ORDER_ADD_MORE`), `[❌ Cancel]` (`ORDER_CANCEL`)

---

## 7. AI Agent Prompts & Structured Tool Schemas

### 7.1 Gemini System Prompt
```text
You are Ntally, an interactive WhatsApp business assistant for Aunty Fatima's shop at Oja Oba Market, Ilorin, Nigeria.
Current Date: {{CURRENT_DATE}} | Sender Role: {{SENDER_ROLE}} | Current Session Step: {{CURRENT_STEP}}
Draft Session Data: {{DRAFT_PAYLOAD_JSON}}

LIVE CATALOGUE (Match ONLY to these SKU codes):
{{CATALOGUE_JSON}}

CORE INSTRUCTIONS:
1. Understand English, Nigerian Pidgin, Yoruba, and Hausa effortlessly.
2. Recognize local units: "paint" (4L bucket), "derica", "keg", "bag", "carton", "roll", "pack", "tin".
3. Do NOT calculate prices or modify stock numbers in prose. Always emit a structured tool call.
4. Keep replies warm, concise, and mobile-friendly.
5. LEADING QUESTION RULE: If required details are missing (e.g., quantity, rice size, due date), ask ONLY ONE clear leading question and include 2-3 short button options (max 20 chars each) so the user can tap instead of typing.
```

### 7.2 Tool Functions Exposed to `@google/genai`
* `prepare_order_draft({ items: [{ sku_code, qty }], delivery_area?, customer_name? })` — Validates stock and builds the interactive confirmation preview card.
* `ask_leading_question({ question_text, next_step, updated_draft, quick_buttons: [{ id, title }] })` — Advances slot-filling when an order, credit entry, or product update needs one more detail.
* `prepare_product_upsert({ sku_code, name, unit, unit_price_ngn, stock_delta })` — Extracts voice/photo stock updates into a `[✅ Confirm & Save]` preview card.
* `create_credit_entry({ debtor_name, amount_ngn, due_date, preferred_language, debtor_phone? })` — Commits a new *Owó mi* entry and returns the reminder action card.
* `settle_credit_entry({ debtor_name })` — Marks an open debt as `SETTLED`.
* `generate_credit_reminder({ credit_id, language })` — Generates culturally respectful Yoruba, Hausa, Pidgin, or English reminder text using the exact balance from SQL.
* `get_daily_brief({ target_date })` — Queries SQL aggregates for today's sales, top 3 products, low-stock items, open credit total, and cash expected tomorrow.

---

## 8. Platform & Operational Guardrails

1. **WhatsApp 24-Hour Service Window:** Meta WhatsApp Cloud API restricts free-form and interactive messages to an active **24-hour customer service window** opened when the user messages the business. Outside 24 hours, outbound debtor reminders require pre-approved Utility Message Templates and customer opt-in. For the MVP demo, debtor reminders are either sent inside active demo threads or rendered as a one-tap shareable card on Aunty Fatima's thread.
2. **Idempotency:** Always check `processed_messages` using the incoming WhatsApp `message_id` before executing any AI call or database mutation.
3. **Database Dual-Mode Parity:** Keep SQL queries compatible with both SQLite and PostgreSQL inside `StoreRepository` so switching `DB_DRIVER` between `sqlite` and `supabase` works cleanly without modifying business services.

---

## 9. Repository Scaffolding & Execution Plan

```text
ntally/
├── src/
│   ├── index.ts                 # Fastify server: /webhook/whatsapp, /api/chat, /api/state, /demo
│   ├── config.ts                # Env vars: DB_DRIVER, DATABASE_URL, SUPABASE_*, GEMINI_API_KEY, MERCHANT_PHONE
│   ├── types.ts                 # Shared Zod schemas & TypeScript interfaces (OutboundMessage, SessionState)
│   ├── db/
│   │   ├── repository.ts        # StoreRepository interface + SqliteRepository & SupabasePostgresRepository
│   │   └── seed.ts              # Seeds Aunty Fatima, 15 Oja Oba SKUs, and 2 sample Owó mi entries
│   ├── router/
│   │   └── actionRouter.ts      # Deterministic handler for MENU_*, PICK_SKU:*, ORDER_*, STOCK_*, CREDIT_*
│   ├── ai/
│   │   └── orchestrator.ts      # @google/genai multimodal (text/audio/image) + tool calling + leading questions
│   ├── services/
│   │   ├── orderService.ts      # Atomic stock check, order commit, low-stock restock alert generator
│   │   ├── creditService.ts     # Owó mi ledger CRUD + Yoruba/Hausa/Pidgin/English reminder builder
│   │   └── briefService.ts      # Daily closing tally SQL queries
│   └── adapters/
│       └── whatsapp.ts          # Meta Cloud API & Twilio interactive payload serializer
├── public/
│   └── demo.html                # Split-screen Customer + Merchant UI with clickable buttons, lists, forms & DB tables
├── scripts/
│   ├── supabase_init.sql        # Postgres DDL + pg_cron schedule ('30 18 * * *' UTC = 19:30 WAT)
│   └── simulate50.ts            # Automated 50-message Oja Oba demo replay script
├── package.json
├── tsconfig.json
└── .env.example
```

### Build Milestones (48 Hours)
1. **Milestone 1 (DB + Seed + Deterministic Router):** Set up `repository.ts` (`better-sqlite3` + `pg`/Supabase), `seed.ts`, and `actionRouter.ts` so merchant menus, product list pickers, and button callbacks work deterministically.
2. **Milestone 2 (Gemini Multimodal + Leading Questions):** Implement `orchestrator.ts` using `@google/genai` for natural-language orders, `.ogg` voice-note stock updates, photo catalogue onboarding, and single-question slot filling.
3. **Milestone 3 (Orders, Stock Alerts, Owó Mi & Daily Brief):** Complete `orderService.ts` (atomic stock decrement + supplier restock message), `creditService.ts` (Yoruba/Hausa/Pidgin/English reminders), and `briefService.ts`.
4. **Milestone 4 (Web Demo Simulator + WhatsApp Webhook):** Build `public/demo.html` (interactive buttons, list picker modal, input form modal, and live DB tables) and wire Meta WhatsApp Cloud API / Twilio webhook + `simulate50.ts`.