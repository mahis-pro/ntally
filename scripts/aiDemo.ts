/**
 * Task 8 demo — the /api/chat surface with the Gemini orchestrator wired,
 * but with the SDK mocked (no GEMINI_API_KEY needed). When a real key is
 * present in the environment this same flow runs against the live model;
 * here the fake model plays Gemini's role.
 *
 *   npx tsx scripts/aiDemo.ts
 */
import { writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildApp } from "../src/index.js";
import { loadConfig } from "../src/config.js";
import { SqliteRepository } from "../src/db/repository.js";
import { seedIfEmpty } from "../src/db/seed.js";
import type { OrchestratorModel } from "../src/ai/orchestrator.js";

const PHONE = "+2348999999999";
const config = loadConfig({
  ...process.env,
  MERCHANT_PHONE: PHONE,
  GEMINI_API_KEY: undefined,
});

/**
 * Fake Gemini: answers the pidgin sale with a prepare_sale_draft call,
 * transcribes the fake voice note as "2 semo bag" + sale call, and answers
 * the photo with a product upsert.
 */
const fakeModel: OrchestratorModel = {
  async generateContent(req) {
    const first = (req.contents[0] as { parts?: Array<Record<string, unknown>> })?.parts?.[0];
    if (first?.inlineData) {
      if (String(first.inlineData.mimeType).startsWith("audio")) {
        return { text: "2 semo bag" };
      }
      return {
        functionCalls: [
          { name: "prepare_product_upsert", args: { name: "Peak Milk (Tin)", unit: "tin", unit_price_ngn: 850, stock_delta: 24 } },
        ],
      };
    }
    const text = String((req.contents[0] as { parts: Array<{ text?: string }> }).parts[0].text ?? "");
    if (/rice|mama nkechi/i.test(text)) {
      return {
        functionCalls: [
          {
            name: "prepare_sale_draft",
            args: {
              items: [{ sku_code: "RICE-PAINT", qty: 2 }],
              payment_type: "CREDIT",
              debtor_name: "Mama Nkechi",
            },
          },
        ],
      };
    }
    if (/semo/i.test(text)) {
      return {
        functionCalls: [
          { name: "prepare_sale_draft", args: { items: [{ sku_code: "SEMO-10KG", qty: 2 }] } },
        ],
      };
    }
    return { text: "" };
  },
};

const repo = new SqliteRepository(":memory:");
seedIfEmpty(repo, PHONE);
const app = buildApp(config, { repo, geminiModel: fakeModel });

const say = (title: string, body: unknown) =>
  console.log(`\n=== ${title} ===\n${JSON.stringify(body, null, 2)}`);

// 1. Pidgin free-text sale (Requirement 6.1, 6.3)
const draft = (await app.inject({
  method: "POST",
  url: "/api/chat",
  payload: { text: "I just sell 2 paint of rice for Mama Nkechi on credit" },
})).json();
say("FREE TEXT: pidgin credit sale → priced draft card (₦9,600 computed by the repo)", draft);

const confirmCard = (await app.inject({
  method: "POST",
  url: "/api/chat",
  payload: { buttonId: "PAY:CREDIT" },
})).json();
say("TAP: PAY:CREDIT → confirm card", confirmCard.bodyText);

const committed = (await app.inject({
  method: "POST",
  url: "/api/chat",
  payload: { buttonId: "SALE_CONFIRM" },
})).json();
say("TAP: SALE_CONFIRM → atomic commit", committed.bodyText);

// 2. Voice note (Requirement 6.2): fake .ogg → transcribe → draft
const voiceFile = join(tmpdir(), "ntally-demo-note.ogg");
await writeFile(voiceFile, Buffer.from("fake-ogg-bytes"));
const voice = (await app.inject({
  method: "POST",
  url: "/api/chat",
  payload: { voicePath: voiceFile },
})).json();
say("VOICE NOTE: '2 semo bag' → transcribed → priced draft card (₦36,000)", voice);
await rm(voiceFile, { force: true });

// 3. Photo (Requirement 6.2): product upsert preview
const photo = (await app.inject({
  method: "POST",
  url: "/api/chat",
  payload: { imageBase64: Buffer.from("fake-jpeg").toString("base64") },
})).json();
say("PHOTO: product extraction → upsert preview card", photo);

// 4. Degraded mode (Requirement 6.3): drop the model → menu fallback
const degradedApp = buildApp(config, { repo: new SqliteRepository(":memory:") });
await seedIfEmpty(degradedApp.repo, PHONE);
const degraded = (await degradedApp.inject({
  method: "POST",
  url: "/api/chat",
  payload: { text: "I just sell 2 paint of rice for Mama Nkechi on credit" },
})).json();
say("DEGRADED (no key): deterministic menu still served", {
  bodyText: degraded.bodyText,
  listButtonLabel: degraded.listButtonLabel,
});
await degradedApp.close();
await app.close();
repo.close();
console.log("\nDemo done. Live Gemini path awaits a real GEMINI_API_KEY.");
