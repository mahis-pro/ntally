import crypto from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { StoreRepository } from "../db/repository.js";
import type { Router } from "../router/actionRouter.js";
import { makeOutbound, type OutboundMessage } from "../types.js";
import { type WhatsAppAdapter } from "./whatsapp.js";

/**
 * WhatsApp webhook (Task 9, Requirements 7.2, 7.3, 12.1).
 *
 * - GET  /webhook/whatsapp — Meta hub.challenge verification.
 * - POST /webhook/whatsapp — raw body is captured BEFORE JSON parse and
 *   X-Hub-Signature-256 (HMAC-SHA256 with WHATSAPP_APP_SECRET) verified
 *   with a constant-time compare; mismatch → 401, nothing processed.
 * - Every inbound message id goes through processed_messages idempotency
 *   (Property 2); replays return 200 immediately.
 * - Multi-tenant (Requirement 12.1): any sender is looked up in the merchants
 *   table. Unknown senders begin the onboarding flow. No MERCHANT_PHONE gate.
 * - Merchant messages: buttons → router, text → router, audio → media
 *   download + orchestrator.transcribeAudio, image → download + parsePhoto.
 * - Failures are logged and swallowed; Meta always gets a 200 (it
 *   retries non-200s, which would double-process).
 */

export interface WebhookConfig {
  verifyToken?: string;
  whatsappAppSecret?: string;
}

/** The slice of the orchestrator the webhook needs (injectable in tests). */
export interface WebhookOrchestrator {
  transcribeAudio(buffer: Buffer, merchantId: number, phone: string): Promise<OutboundMessage | null>;
  parsePhoto(buffer: Buffer, merchantId: number, phone: string, mimeType?: string): Promise<OutboundMessage | null>;
}

export interface WebhookDeps {
  config: WebhookConfig;
  repo: StoreRepository;
  router: Router;
  orchestrator: WebhookOrchestrator;
  adapter: WhatsAppAdapter;
}

/** Constant-time compare of the X-Hub-Signature-256 digest. */
export function verifySignature(
  rawBody: string,
  signatureHeader: string,
  appSecret: string,
): boolean {
  const prefix = "sha256=";
  if (!signatureHeader.startsWith(prefix)) return false;
  const received = signatureHeader.slice(prefix.length);
  if (!/^[0-9a-f]{64}$/i.test(received)) return false;
  const expected = crypto.createHmac("sha256", appSecret).update(rawBody, "utf8").digest("hex");
  const a = Buffer.from(received, "hex");
  const b = Buffer.from(expected, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Minimal shape of Meta's inbound webhook JSON (entry[0].changes[0].value). */
interface InboundMessage {
  from: string;
  id: string;
  type: string;
  text?: { body?: string };
  audio?: { id?: string; mime_type?: string };
  image?: { id?: string; mime_type?: string };
  interactive?: {
    button_reply?: { id?: string };
    list_reply?: { id?: string };
  };
}

function extractMessages(body: unknown): InboundMessage[] {
  const value = (body as any)?.entry?.[0]?.changes?.[0]?.value;
  const messages = value?.messages;
  return Array.isArray(messages) ? (messages as InboundMessage[]) : [];
}

/** Normalise a WhatsApp sender number to E.164 (+countrylocal). */
function normalizeFrom(from: string): string {
  const digits = from.replace(/\D/g, "");
  return `+${digits}`;
}

export function registerWhatsAppWebhook(app: FastifyInstance, deps: WebhookDeps): void {
  const { config, repo, router, orchestrator, adapter } = deps;

  // Capture the RAW body before JSON parsing (signature input).
  app.addContentTypeParser(
    "application/json",
    { parseAs: "buffer" },
    (req: FastifyRequest, body: Buffer, done: (err: Error | null, res?: unknown) => void) => {
      (req as FastifyRequest & { rawBody?: string }).rawBody = body.toString("utf8");
      try {
        done(null, JSON.parse(body.toString("utf8")));
      } catch (err) {
        done(err instanceof Error ? err : new Error("Invalid JSON body"), undefined);
      }
    },
  );

  // ---- GET: hub verification ----------------------------------------------
  app.get("/webhook/whatsapp", async (request, reply) => {
    const q = request.query as Record<string, string | undefined>;
    if (
      q["hub.mode"] === "subscribe" &&
      config.verifyToken &&
      q["hub.verify_token"] === config.verifyToken &&
      q["hub.challenge"]
    ) {
      return reply.code(200).type("text/plain").send(q["hub.challenge"]);
    }
    request.log.warn({ mode: q["hub.mode"] }, "webhook verification rejected");
    return reply.code(403).send({ error: "Verification failed" });
  });

  // ---- POST: signed inbound messages -------------------------------------
  app.post("/webhook/whatsapp", async (request: FastifyRequest, reply: FastifyReply) => {
    const raw = (request as FastifyRequest & { rawBody?: string }).rawBody ?? "";
    const signature = request.headers["x-hub-signature-256"];

    if (config.whatsappAppSecret) {
      if (typeof signature !== "string" || !verifySignature(raw, signature, config.whatsappAppSecret)) {
        request.log.warn("webhook signature mismatch — rejecting");
        return reply.code(401).send({ error: "Invalid signature" });
      }
    } else {
      request.log.warn("WHATSAPP_APP_SECRET not set — accepting unsigned webhook (dev only!)");
    }

    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      request.log.error("webhook body is not valid JSON — ignoring");
      return reply.code(200).send({ status: "ignored" });
    }

    const messages = extractMessages(body);
    for (const message of messages) {
      try {
        await handleMessage(message, request.log);
      } catch (err) {
        request.log.error(err, `webhook handling failed for ${message.id}`);
      }
    }
    return reply.code(200).send({ status: "ok" });
  });

  async function handleMessage(
    message: InboundMessage,
    log: { error: (err: unknown, msg?: string) => void; info: (msg: string) => void },
  ): Promise<void> {
    const id = message.id;
    if (!id || !message.from) return;

    if (await repo.isProcessed(id)) {
      log.info(`webhook replay ignored: ${id}`);
      return;
    }

    const phone = normalizeFrom(message.from);

    // Look up the merchant for this sender (multi-tenant, Requirement 12.1).
    const merchant = await repo.getMerchantByPhone(phone);
    const merchantId = merchant?.id ?? null;

    let outbound: OutboundMessage | null = null;
    try {
      outbound = await routeToOutbound(message, phone, merchantId);
    } catch (err) {
      log.error(err, `routing failed for ${id}`);
      outbound = fallbackMenu();
    }

    const finalOutbound = outbound ?? fallbackMenu();

    try {
      await adapter.send(phone, finalOutbound);
    } catch (err) {
      log.error(err, `outbound send failed for ${id}`);
    }

    // Proactive low-stock push (Feature 4): when a sale confirmation carries
    // the low-stock alert block, fire a SEPARATE plain-text WhatsApp message
    // so the merchant sees the restock nudge on its own.
    if (finalOutbound.bodyText?.includes("Low stock — restock needed")) {
      try {
        const names = [...finalOutbound.bodyText.matchAll(/Low stock alert: (.+?) \(/g)].map(
          (m) => m[1],
        );
        const alertText = names.length > 0
          ? `⚠️ Stock alert: ${names.join(", ")}. Consider restocking soon!`
          : "⚠️ Stock alert: some products are running low. Consider restocking soon!";
        await adapter.sendText(phone, alertText);
      } catch (err) {
        log.error(err, `proactive low-stock push failed for ${id}`);
      }
    }

    // Mark processed even on partial failure: a retried message would
    // re-run router state mutations (Property 2 forbids that).
    await repo.markProcessed(id);
  }

  async function routeToOutbound(
    message: InboundMessage,
    phone: string,
    merchantId: number | null,
  ): Promise<OutboundMessage> {
    switch (message.type) {
      case "interactive": {
        const id =
          message.interactive?.button_reply?.id ?? message.interactive?.list_reply?.id;
        if (!id) return fallbackMenu();
        return router.handle({ kind: "button", id }, { phone, merchantId });
      }
      case "text": {
        const text = message.text?.body ?? "";
        if (!text) return fallbackMenu();
        return router.handle({ kind: "text", text }, { phone, merchantId });
      }
      case "audio": {
        const mediaId = message.audio?.id;
        const media = mediaId ? await adapter.downloadMedia(mediaId) : null;
        if (!media) return fallbackMenu();
        if (merchantId === null) {
          // Audio during onboarding: prompt to type
          return makeOutbound({
            bodyText: "Please type your answer 👤 (voice note no dey work for setup)",
          });
        }
        return (await orchestrator.transcribeAudio(media.buffer, merchantId, phone)) ?? fallbackMenu();
      }
      case "image": {
        const mediaId = message.image?.id;
        const media = mediaId ? await adapter.downloadMedia(mediaId) : null;
        if (!media) return fallbackMenu();
        if (merchantId === null) {
          return makeOutbound({
            bodyText: "Please type your answer 👤 (photo upload no dey work for setup)",
          });
        }
        return (await orchestrator.parsePhoto(media.buffer, merchantId, phone, media.mime)) ?? fallbackMenu();
      }
      default:
        return fallbackMenu();
    }
  }

  function fallbackMenu(): OutboundMessage {
    return makeOutbound({
      bodyText: "😅 I no fit process that one. Type am or use the menu 👇",
      listButtonLabel: "☰ Menu",
      listSections: [
        {
          title: "Shop Menu",
          rows: [
            { id: "MENU_STOCK", title: "📦 Stock", description: "Wetin dey shop, add stock" },
            { id: "MENU_CREDIT", title: "📒 Owó Mi", description: "Who owe you — remind & settle" },
            { id: "MENU_TALLY", title: "📊 Today's Tally", description: "Sales, expenses & profit" },
          ],
        },
      ],
    });
  }
}
