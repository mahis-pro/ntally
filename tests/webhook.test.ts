import crypto from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/index.js";
import { loadConfig } from "../src/config.js";
import { SqliteRepository } from "../src/db/repository.js";
import {
  buildOutboundPayload,
  buildTextPayload,
  createWhatsAppAdapter,
  type DownloadedMedia,
} from "../src/adapters/whatsapp.js";
import { makeOutbound, type OutboundMessage } from "../src/types.js";

const MERCHANT = "2348000000001";
const APP_SECRET = "test-app-secret";
const VERIFY_TOKEN = "test-verify-token";

// MERCHANT_PHONE no longer required; pass it for compat with config validation
const config = loadConfig({
  ...process.env,
  MERCHANT_PHONE: `+${MERCHANT}`,
  VERIFY_TOKEN: VERIFY_TOKEN,
  WHATSAPP_APP_SECRET: APP_SECRET,
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function sign(raw: string, secret = APP_SECRET): string {
  return `sha256=${crypto.createHmac("sha256", secret).update(raw, "utf8").digest("hex")}`;
}

function webhookBody(from: string, message: Record<string, unknown>, id = "wamid.TEST1"): string {
  return JSON.stringify({
    object: "whatsapp_business_account",
    entry: [
      {
        id: "1",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: { display_phone_number: "2349000000000", phone_number_id: "PN1" },
              contacts: [{ wa_id: from, profile: { name: "Sender" } }],
              messages: [{ from, id, timestamp: "1730000000", ...message }],
            },
          },
        ],
      },
    ],
  });
}

function textMessage(from: string, body: string, id = "wamid.TEXT1"): string {
  return webhookBody(from, { type: "text", text: { body } }, id);
}

function buttonReply(from: string, buttonId: string, id = "wamid.BUTTON1"): string {
  return webhookBody(
    from,
    { type: "interactive", interactive: { type: "button_reply", button_reply: { id: buttonId, title: "Tally" } } },
    id,
  );
}

function audioMessage(from: string, mediaId = "media::1", id = "wamid.AUDIO1"): string {
  return webhookBody(from, { type: "audio", audio: { id: mediaId, mime_type: "audio/ogg" } }, id);
}

interface SentMessage {
  to: string;
  msg: OutboundMessage;
}

function makeFakeAdapter() {
  const sent: SentMessage[] = [];
  const sentTexts: { to: string; text: string }[] = [];
  const downloads: string[] = [];
  return {
    sent,
    sentTexts,
    downloads,
    media: { buffer: Buffer.from("fake-ogg-bytes"), mime: "audio/ogg" } satisfies DownloadedMedia,
    async send(to: string, msg: OutboundMessage) {
      sent.push({ to, msg });
      return { messages: [{ id: "out-1" }] };
    },
    async sendText(to: string, text: string) {
      sentTexts.push({ to, text });
      return { messages: [{ id: "out-1" }] };
    },
    async downloadMedia(mediaId: string) {
      downloads.push(mediaId);
      return { buffer: Buffer.from("fake-ogg-bytes"), mime: "audio/ogg" };
    },
  };
}

const fakeOrchestrator = {
  transcribedText: "Voice heard: 2 RICE-PAINT on credit",
  async transcribeAudio(buffer: Buffer, _merchantId: number, _phone: string) {
    expect(buffer.toString()).toBe("fake-ogg-bytes");
    return makeOutbound({
      bodyText: `📝 Voice transcribed: ${this.transcribedText}`,
      buttons: [
        { id: "PAY:CASH", title: "💵 Cash" },
        { id: "PAY:CREDIT", title: "📒 Credit" },
      ],
    });
  },
  async parsePhoto(buffer: Buffer, _merchantId: number, _phone: string, mimeType?: string) {
    return makeOutbound({
      bodyText: `📝 Photo parsed (${mimeType ?? "image/jpeg"}) — save product?`,
      buttons: [
        { id: "STOCK_SAVE", title: "✅ Confirm & Save" },
        { id: "CANCEL", title: "❌ Cancel" },
      ],
    });
  },
};

let repo: SqliteRepository;
let adapter: ReturnType<typeof makeFakeAdapter>;

async function buildTestApp() {
  // Seed the repo so there's a merchant for MERCHANT phone
  return buildApp(config, {
    repo,
    seedRepo: true,
    merchantPhone: `+${MERCHANT}`,
    whatsappAdapter: adapter,
    whatsappOrchestrator: fakeOrchestrator,
  });
}

function postWebhook(app: ReturnType<typeof buildTestApp>, raw: string, signature: string) {
  return app.inject({
    method: "POST",
    url: "/webhook/whatsapp",
    headers: {
      "content-type": "application/json",
      "x-hub-signature-256": signature,
    },
    payload: raw,
  });
}

beforeEach(() => {
  repo = new SqliteRepository(":memory:");
  adapter = makeFakeAdapter();
});

// ---------------------------------------------------------------------------
// Outbound payload construction (pure)
// ---------------------------------------------------------------------------

describe("WhatsApp adapter payload construction", () => {
  it("builds an interactive button payload for buttons (≤3), normalizing the phone", () => {
    const payload = buildOutboundPayload("2348000000001", {
      bodyText: "Confirm sale",
      buttons: [
        { id: "PAY:CASH", title: "💵 Cash" },
        { id: "PAY:CREDIT", title: "📒 Credit" },
        { id: "CANCEL", title: "❌ Cancel" },
        { id: "EXTRA", title: "Extra" },
      ],
    });
    expect(payload.to).toBe("+2348000000001");
    expect(payload.type).toBe("interactive");
    expect((payload.interactive as any).type).toBe("button");
    expect((payload.interactive as any).action.buttons).toHaveLength(3);
    expect((payload.interactive as any).action.buttons[0].reply).toEqual({ id: "PAY:CASH", title: "💵 Cash" });
  });

  it("builds an interactive list payload when listSections are present", () => {
    const payload = buildOutboundPayload("+2348000000001", {
      bodyText: "Menu",
      listButtonLabel: "☰ Menu",
      listSections: [
        { title: "Shop Menu", rows: [{ id: "MENU_STOCK", title: "📦 Stock", description: "Stock" }] },
      ],
    });
    expect(payload.type).toBe("interactive");
    expect((payload.interactive as any).type).toBe("list");
    expect((payload.interactive as any).action.button).toMatch(/Menu/);
    expect((payload.interactive as any).action.sections[0].rows[0].id).toBe("MENU_STOCK");
  });

  it("falls back to a plain text payload when neither buttons nor list", () => {
    const payload = buildTextPayload("2348000000001", "brief text");
    expect(payload).toMatchObject({
      messaging_product: "whatsapp",
      to: "+2348000000001",
      type: "text",
      text: { body: "brief text" },
    });
  });

  it("posts the payload to the Graph API and returns null on failure without throwing", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ error: { message: "boom" } }), { status: 500 });
    }) as typeof fetch;
    const adapter = createWhatsAppAdapter(
      { whatsappToken: "tok", whatsappPhoneId: "PN1" },
      { fetchImpl, log: { error: () => {}, warn: () => {} } },
    );
    const result = await adapter.sendText("+2348000000001", "hello");
    expect(result).toBeNull();
    expect(calls[0].url).toBe("https://graph.facebook.com/v22.0/PN1/messages");
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe("Bearer tok");
    expect(JSON.parse(String(calls[0].init.body)).text.body).toBe("hello");
  });

  it("downloads media via the two-step Graph API flow", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => {
      urls.push(url);
      if (url.endsWith("media::9")) {
        return new Response(JSON.stringify({ url: "https://lookaside.example/obj", mime_type: "audio/ogg" }), {
          status: 200,
        });
      }
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { "content-type": "audio/ogg" },
      });
    }) as typeof fetch;
    const adapter = createWhatsAppAdapter(
      { whatsappToken: "tok", whatsappPhoneId: "PN1" },
      { fetchImpl, log: { error: () => {}, warn: () => {} } },
    );
    const media = await adapter.downloadMedia("media::9");
    expect(media).not.toBeNull();
    expect(media!.buffer).toEqual(Buffer.from([1, 2, 3]));
    expect(media!.mime).toBe("audio/ogg");
    expect(urls[0]).toContain("media::9");
    expect(urls[1]).toBe("https://lookaside.example/obj");
  });
});

// ---------------------------------------------------------------------------
// Webhook routes
// ---------------------------------------------------------------------------

describe("GET /webhook/whatsapp (hub verification)", () => {
  it("echoes the challenge when the verify token matches", async () => {
    const app = await buildTestApp();
    const res = await app.inject({
      method: "GET",
      url: "/webhook/whatsapp?hub.mode=subscribe&hub.verify_token=test-verify-token&hub.challenge=abc123",
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe("abc123");
    await app.close();
    repo.close();
  });

  it("rejects a wrong verify token with 403", async () => {
    const app = await buildTestApp();
    const res = await app.inject({
      method: "GET",
      url: "/webhook/whatsapp?hub.mode=subscribe&hub.verify_token=WRONG&hub.challenge=abc123",
    });
    expect(res.statusCode).toBe(403);
    await app.close();
    repo.close();
  });
});

describe("POST /webhook/whatsapp", () => {
  it("rejects a bad signature with 401 and touches nothing", async () => {
    const app = await buildTestApp();
    const raw = textMessage(MERCHANT, "hello");
    const res = await postWebhook(app, raw, sign(raw, "wrong-secret"));
    expect(res.statusCode).toBe(401);
    expect(await repo.isProcessed("wamid.TEXT1")).toBe(false);
    expect(adapter.sent).toHaveLength(0);
    expect(adapter.sentTexts).toHaveLength(0);
    await app.close();
    repo.close();
  });

  it("routes a valid signed merchant text to the router and marks it processed", async () => {
    const app = await buildTestApp();
    const raw = textMessage(MERCHANT, "good afternoon");
    const res = await postWebhook(app, raw, sign(raw));
    expect(res.statusCode).toBe(200);
    expect(adapter.sent).toHaveLength(1);
    // Degraded free-text (no Gemini key in tests) → menu list outbound.
    expect(adapter.sent[0].to ?? adapter.sent[0].msg.bodyText).toBeTruthy();
    expect(adapter.sent[0].msg.listButtonLabel).toMatch(/Menu/);
    expect(await repo.isProcessed("wamid.TEXT1")).toBe(true);
    await app.close();
    repo.close();
  });

  it("ignores a replayed message id (idempotency, Requirement 7.2)", async () => {
    const app = await buildTestApp();
    const raw = textMessage(MERCHANT, "good afternoon");
    await postWebhook(app, raw, sign(raw));
    const res = await postWebhook(app, raw, sign(raw));
    expect(res.statusCode).toBe(200);
    expect(adapter.sent).toHaveLength(1);
    await app.close();
    repo.close();
  });

  it("starts onboarding for an unknown sender (multi-tenant, Requirement 12.1)", async () => {
    const app = await buildTestApp();
    // A new phone not yet in the merchants table
    const raw = textMessage("2347000000002", "who is this?");
    const res = await postWebhook(app, raw, sign(raw));
    expect(res.statusCode).toBe(200);
    expect(adapter.sent).toHaveLength(1);
    // Should trigger the onboarding welcome
    expect(adapter.sent[0].msg.bodyText).toContain("Welcome to Ntally");
    expect(await repo.isProcessed("wamid.TEXT1")).toBe(true);
    await app.close();
    repo.close();
  });

  it("routes a button_reply through the router (tally)", async () => {
    const app = await buildTestApp();
    const raw = buttonReply(MERCHANT, "MENU_TALLY");
    const res = await postWebhook(app, raw, sign(raw));
    expect(res.statusCode).toBe(200);
    expect(adapter.sent).toHaveLength(1);
    expect(adapter.sent[0].msg.bodyText).toContain("Today's Tally");
    expect(adapter.sent[0].msg.buttons?.map((b) => b.id)).toContain("MENU_HOME");
    expect(await repo.isProcessed("wamid.BUTTON1")).toBe(true);
    await app.close();
    repo.close();
  });

  it("handles an audio message via media download + transcription", async () => {
    const app = await buildTestApp();
    const raw = audioMessage(MERCHANT, "media::77");
    const res = await postWebhook(app, raw, sign(raw));
    expect(res.statusCode).toBe(200);
    expect(adapter.downloads).toEqual(["media::77"]);
    expect(adapter.sent).toHaveLength(1);
    expect(adapter.sent[0].msg.bodyText).toContain("Voice heard: 2 RICE-PAINT on credit");
    expect(await repo.isProcessed("wamid.AUDIO1")).toBe(true);
    await app.close();
    repo.close();
  });

  it("answers 200 for status-only payloads (no messages array)", async () => {
    const app = await buildTestApp();
    const raw = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [
        { id: "1", changes: [{ field: "messages", value: { statuses: [{ id: "wamid.S", status: "delivered" }] } }] },
      ],
    });
    const res = await postWebhook(app, raw, sign(raw));
    expect(res.statusCode).toBe(200);
    expect(adapter.sent).toHaveLength(0);
    await app.close();
    repo.close();
  });
});
