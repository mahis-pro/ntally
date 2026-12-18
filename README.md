# Ntally

Multi-tenant WhatsApp bookkeeping for Nigerian traders. Any trader who messages the bot number goes through a 3-step in-chat setup and immediately gets their own ledger: inventory, sales, credit (Owo mi), expenses, and daily profit tally.

Free stack: Meta Cloud API (in-window replies free), Gemini free tier, SQLite locally, Supabase Postgres in production.

## Quick start

    npm install
    copy .env.example .env
    npm run dev

Test without WhatsApp:
    POST http://localhost:3000/api/chat?phone=+2341234567890  {text: Hello}

## How onboarding works

Any number messaging the bot for the first time is asked:
1. Name
2. Shop name
3. Market / location

After step 3 they get 15 starter products and full access to their own ledger.
Each merchant sees only their own data.

## Environment variables

DB_DRIVER           sqlite or supabase
DATABASE_URL        Supabase pooler string (when DB_DRIVER=supabase)
GEMINI_API_KEY      Free at aistudio.google.com - enables voice/NLP
WHATSAPP_ENABLED    true to enable live webhook
WHATSAPP_TOKEN      Meta Cloud API access token
WHATSAPP_PHONE_ID   Meta phone number ID
VERIFY_TOKEN        Any string for hub verification
WHATSAPP_APP_SECRET Meta app secret for signature validation
ADMIN_PHONE         Optional - receives 19:30 cron brief
TALLY_CRON          Set off to disable daily cron
PORT                Default 3000

MERCHANT_PHONE is deprecated. Access is no longer gated by phone.

## Debug endpoint

POST /api/chat?phone=+234...   body: text or buttonId
GET  /api/state?phone=+234...  full merchant snapshot

## WhatsApp setup

See docs/WHATSAPP_SETUP.md for the step-by-step guide.

## Tests

    npm test

## Structure

src/index.ts     Fastify app
src/db/          Repository (SQLite + Postgres), seed
src/router/      Action router + onboarding
src/ai/          Gemini orchestrator
src/services/    salesService creditService expenseService briefService
src/adapters/    WhatsApp adapter + webhook
docs/            WHATSAPP_SETUP.md
scripts/         dumpDb chat supabase_init.sql