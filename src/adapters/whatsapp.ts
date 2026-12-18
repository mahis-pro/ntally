import type { OutboundMessage } from "../types.js";

/**
 * WhatsApp Cloud API adapter (Task 9, Requirements 1.1, 1.2).
 *
 * Converts OutboundMessage into Meta interactive payloads (buttons ≤ 3,
 * lists, plain text) and downloads inbound media. All network calls go
 * through an injectable `fetchImpl` so unit tests never touch the wire.
 * Failures are logged and returned as `null` — the webhook must never
 * crash the HTTP surface (Meta retries otherwise).
 */

const DEFAULT_API_VERSION = "v22.0";

export interface WhatsAppAdapterConfig {
  whatsappToken?: string;
  whatsappPhoneId?: string;
  apiVersion?: string;
}

export interface DownloadedMedia {
  buffer: Buffer;
  mime: string;
}

export interface WhatsAppAdapter {
  /** Sends an OutboundMessage; null on failure (never throws). */
  send(to: string, msg: OutboundMessage): Promise<unknown | null>;
  /** Sends plain text (daily brief, polite replies); null on failure. */
  sendText(to: string, text: string): Promise<unknown | null>;
  /** Downloads an inbound media object by id; null on failure. */
  downloadMedia(mediaId: string): Promise<DownloadedMedia | null>;
}

type FetchLike = typeof fetch;

/** Normalizes any phone form ("234...", "+234...", "0803...") to "+<digits>". */
export function normalizePhone(to: string): string {
  const digits = to.replace(/\D/g, "");
  if (!digits) throw new Error(`Invalid phone number: ${to}`);
  return `+${digits}`;
}

/** True when the two phones reduce to the same digits (E.164, no "+"). */
export function samePhone(a: string, b: string): boolean {
  return a.replace(/\D/g, "") === b.replace(/\D/g, "");
}

/**
 * Builds the Meta Cloud API request body for an OutboundMessage.
 * Order: list (when listSections present) → buttons → plain text.
 */
export function buildOutboundPayload(to: string, msg: OutboundMessage): Record<string, unknown> {
  const target = normalizePhone(to);

  if (msg.listSections && msg.listButtonLabel) {
    return {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: target,
      type: "interactive",
      interactive: {
        type: "list",
        header: { type: "text", text: "Ntally" },
        body: { text: msg.bodyText },
        action: {
          button: msg.listButtonLabel,
          sections: msg.listSections.map((s) => ({
            title: s.title,
            rows: s.rows.map((r) => ({ id: r.id, title: r.title, description: r.description })),
          })),
        },
      },
    };
  }

  const buttons = (msg.buttons ?? []).slice(0, 3);
  if (buttons.length > 0) {
    return {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: target,
      type: "interactive",
      interactive: {
        type: "button",
        body: { text: msg.bodyText },
        action: {
          buttons: buttons.map((b) => ({
            type: "reply",
            reply: { id: b.id, title: b.title },
          })),
        },
      },
    };
  }

  return {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: target,
    type: "text",
    text: { body: msg.bodyText },
  };
}

/** Plain-text payload (daily brief, polite non-merchant auto-reply). */
export function buildTextPayload(to: string, text: string): Record<string, unknown> {
  return {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: normalizePhone(to),
    type: "text",
    text: { body: text },
  };
}

export interface CreateWhatsAppAdapterDeps {
  /** Injectable fetch (tests). Defaults to global fetch. */
  fetchImpl?: FetchLike;
  /** Injectable logger (tests). Defaults to console. */
  log?: { error: (msg: string) => void; warn: (msg: string) => void };
}

export function createWhatsAppAdapter(
  config: WhatsAppAdapterConfig,
  deps: CreateWhatsAppAdapterDeps = {},
): WhatsAppAdapter {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const log = deps.log ?? console;
  const apiVersion = config.apiVersion ?? DEFAULT_API_VERSION;
  const base = `https://graph.facebook.com/${apiVersion}`;
  const messagesUrl = `${base}/${config.whatsappPhoneId ?? ""}/messages`;

  const authHeaders = (): Record<string, string> =>
    config.whatsappToken
      ? { Authorization: `Bearer ${config.whatsappToken}` }
      : {};

  async function post(payload: Record<string, unknown>): Promise<unknown | null> {
    if (!config.whatsappToken || !config.whatsappPhoneId) {
      log.warn("[whatsapp-adapter] missing WHATSAPP_TOKEN/WHATSAPP_PHONE_ID — dropping outbound message");
      return null;
    }
    try {
      const res = await fetchImpl(messagesUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders() },
        body: JSON.stringify(payload),
      });
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        log.error(`[whatsapp-adapter] send failed (${res.status}): ${JSON.stringify(body)}`);
        return null;
      }
      return body;
    } catch (err) {
      log.error(`[whatsapp-adapter] send error: ${String(err instanceof Error ? err.message : err)}`);
      return null;
    }
  }

  return {
    async send(to, msg) {
      return post(buildOutboundPayload(to, msg));
    },
    async sendText(to, text) {
      return post(buildTextPayload(to, text));
    },
    async downloadMedia(mediaId) {
      try {
        // 1. Resolve the media id to a temporary download URL.
        const metaRes = await fetchImpl(`${base}/${mediaId}`, {
          headers: authHeaders(),
        });
        if (!metaRes.ok) {
          log.error(`[whatsapp-adapter] media lookup failed (${metaRes.status}) for ${mediaId}`);
          return null;
        }
        const meta = (await metaRes.json()) as { url?: string; mime_type?: string };
        if (!meta.url) {
          log.error(`[whatsapp-adapter] media lookup returned no url for ${mediaId}`);
          return null;
        }
        // 2. Download the bytes (the URL itself still requires the token).
        const dataRes = await fetchImpl(meta.url, { headers: authHeaders() });
        if (!dataRes.ok) {
          log.error(`[whatsapp-adapter] media download failed (${dataRes.status}) for ${mediaId}`);
          return null;
        }
        const buffer = Buffer.from(await dataRes.arrayBuffer());
        return {
          buffer,
          mime: meta.mime_type ?? dataRes.headers.get("content-type") ?? "application/octet-stream",
        };
      } catch (err) {
        log.error(`[whatsapp-adapter] media download error: ${String(err instanceof Error ? err.message : err)}`);
        return null;
      }
    },
  };
}

/** Offline stand-in used when WHATSAPP_ENABLED=false — logs instead of sending. */
export function createLoggingAdapter(log: { log: (msg: string) => void } = console): WhatsAppAdapter {
  return {
    async send(to, msg) {
      log.log(`[whatsapp-adapter:offline] to=${to} body=${msg.bodyText}`);
      return null;
    },
    async sendText(to, text) {
      log.log(`[whatsapp-adapter:offline] to=${to} text=${text}`);
      return null;
    },
    async downloadMedia(mediaId) {
      log.log(`[whatsapp-adapter:offline] media download requested: ${mediaId}`);
      return null;
    },
  };
}
