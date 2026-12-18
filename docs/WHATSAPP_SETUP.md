# WhatsApp Cloud API Setup Runbook (Task 9)

Step-by-step guide to move Ntally from the local `/api/chat` debug surface
onto a real WhatsApp number. Everything in this document is free at the
scale of one merchant.

## 0. How onboarding works

Any WhatsApp user who messages the bot number for the first time is guided through a 3-step in-chat setup (name, shop name, location). After completing it they immediately get their own bookkeeping space with 15 starter products. No MERCHANT_PHONE gatekeeping is required — the bot serves multiple merchants simultaneously.

## 1. Prerequisites

- A [Meta developer account](https://developers.facebook.com/) (your normal
  Facebook login works).
- A **spare phone number** (SIM) that can receive one SMS/call for
  verification. Do NOT use the number the merchant chats on daily.
- Node 20+, this repo running locally (`npm run dev`).

## 2. Create the Meta app

1. Go to <https://developers.facebook.com/apps> â†’ **Create App**.
2. Use case: **Other** â†’ app type **Business**.
3. Name it e.g. `ntally-fatima`, contact email yours, then Create.
4. On the app dashboard, **Add Product** â†’ find **WhatsApp** â†’ **Set up**.
   This adds the WhatsApp Cloud API with a test number automatically.

## 3. Register the spare number

1. In the left sidebar: **WhatsApp â†’ API Setup**.
2. Under "To", click **Manage phone number list** â†’ **Add phone number**.
3. Display name: **Fatima Foodstuff** (shows next to the number in the
   merchant's chat), category: **Grocery / Foodstuff store**.
4. Verify via the SMS/call code on the spare SIM.
5. Wait for the registration to finish (a few minutes).

> You can develop everything first with the **test number** Meta provides
> (it can message up to 5 verified recipient numbers) â€” then switch the
> `WHATSAPP_PHONE_ID` to the registered number when done.

## 4. Collect the credentials

| `.env` var | Where to get it |
|---|---|
| `WHATSAPP_TOKEN` | API Setup â†’ "Temporary access token" (24h, dev). For a permanent one: System User in Business Settings â†’ generate token with `whatsapp_business_messaging` permission. |
| `WHATSAPP_PHONE_ID` | API Setup â†’ "Phone number ID" of the number you registered (or the test number). |
| `VERIFY_TOKEN` | You invent this â€” any random string. It is echoed back during hub verification below. |
| `WHATSAPP_APP_SECRET` | App Dashboard â†’ **App settings â†’ Basic â†’ App secret** (Show). Validates inbound webhook signatures. |

Fill `.env`:

```dotenv
WHATSAPP_ENABLED=true
WHATSAPP_TOKEN=EAAG...
WHATSAPP_PHONE_ID=123456789012345
VERIFY_TOKEN=ntally-random-verify-string
WHATSAPP_APP_SECRET=abcdef0123456789...
```

## 5. Expose localhost with a tunnel

Meta must reach your webhook over HTTPS:

```powershell
npx cloudflared tunnel --url http://localhost:3000
# or, if installed: cloudflared tunnel --url http://localhost:3000
```

Copy the printed `https://<random>.trycloudflare.com` URL. It changes on
every tunnel restart, so leave the terminal open while testing.

## 6. Configure the webhook in Meta

1. App Dashboard â†’ **WhatsApp â†’ Configuration**.
2. **Webhook** â†’ Edit:
   - Callback URL: `https://<random>.trycloudflare.com/webhook/whatsapp`
   - Verify token: the same `VERIFY_TOKEN` string from `.env`.
3. Click **Verify and save** â€” our server answers the `hub.challenge`.
4. Under **Webhook fields**, subscribe to **`messages`** (that's the only
   field Ntally needs).

## 7. Smoke test locally (before any tunnel)

Simulate a signed webhook with curl (PowerShell):

```powershell
$secret = (Select-String '^WHATSAPP_APP_SECRET=' .env).Line.Split('=',2)[1]
$raw = Get-Content -Raw .\scripts\webhook-fixture.json
$sig = "sha256=" + (
  [System.Security.Cryptography.HMACSHA256]::new(
    [Text.Encoding]::UTF8.GetBytes($secret)
  ).ComputeHash([Text.Encoding]::UTF8.GetBytes($raw)) | ForEach-Object ToString x2
) -join ""
curl.exe -X POST http://localhost:3000/webhook/whatsapp `
  -H "Content-Type: application/json" `
  -H "X-Hub-Signature-256: $sig" `
  --data-binary $raw
```

Expected: `{"status":"ok"}` and (with WHATSAPP_ENABLED=true) a reply
landing on the merchant's WhatsApp.

A minimal `scripts/webhook-fixture.json` (merchant = your MERCHANT_PHONE
digits, no `+`):

```json
{
  "object": "whatsapp_business_account",
  "entry": [{
    "id": "1",
    "changes": [{
      "field": "messages",
      "value": {
        "messaging_product": "whatsapp",
        "contacts": [{ "wa_id": "2348031234567" }],
        "messages": [{
          "from": "2348031234567",
          "id": "wamid.LOCALTEST1",
          "timestamp": "1730000000",
          "type": "text",
          "text": { "body": "menu" }
        }]
      }
    }]
  }]
}
```

## 8. Go live checklist

- [ ] `npm run dev` boots with `WHATSAPP_ENABLED=true` and no missing-var error.
- [ ] `GET /webhook/whatsapp` verification passed in the Meta dashboard.
- [ ] `messages` webhook field subscribed.
- [ ] From the merchant's phone: send `menu` â†’ menu list arrives.
- [ ] Tap **ðŸ’µ New Sale** â†’ guided flow â†’ stock drops (check `GET /api/state`).
- [ ] Send a voice note â†’ transcription + sale draft (needs `GEMINI_API_KEY`).
- [ ] Non-merchant number gets exactly one polite auto-reply.
- [ ] 19:30 WAT brief arrives on the merchant's phone (if active that day).

## Notes

- **24-hour window:** replies inside 24h of the merchant's last message are
  free service messages. The cron brief only fires on days the merchant
  chatted, so it always lands inside the window. Outside the window only
  approved template messages may be sent â€” out of scope for the MVP.
- **Cold start (Render free):** Meta retries webhook deliveries for a while,
  so a spinning-up instance is tolerated.
- If `WHATSAPP_APP_SECRET` is missing, the server logs a loud warning and
  accepts unsigned webhooks â€” fine for local curl testing, never for prod.

