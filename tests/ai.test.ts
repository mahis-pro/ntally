import { describe, it, expect, beforeEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { SqliteRepository, type StoreRepository } from "../src/db/repository.js";
import { seedIfEmpty } from "../src/db/seed.js";
import { createRouter, type Router, type RouterContext } from "../src/router/actionRouter.js";
import {
  createOrchestrator,
  type Orchestrator,
  type OrchestratorModel,
} from "../src/ai/orchestrator.js";
import { buildApp } from "../src/index.js";
import { loadConfig } from "../src/config.js";
import { makeOutbound, type OutboundMessage } from "../src/types.js";

/**
 * Gemini orchestrator tests — the SDK is mocked at the model boundary
 * (an injected fake model); no network is ever touched.
 */

const PHONE = "+2348999999999";
const config = loadConfig({
  ...process.env,
  MERCHANT_PHONE: PHONE,
  GEMINI_API_KEY: undefined,
});

async function newRepo(): Promise<{ repo: StoreRepository; merchantId: number }> {
  const repo = new SqliteRepository(":memory:");
  await seedIfEmpty(repo, PHONE);
  const merchant = await repo.getMerchant();
  return { repo, merchantId: merchant!.id };
}

/** One-shot model returning a single tool call. */
function callModel(
  name: string,
  args: Record<string, unknown>,
): OrchestratorModel {
  return {
    async generateContent() {
      return { functionCalls: [{ name, args }] };
    },
  };
}

/** Voice/photo model: audio requests return a transcript, everything else a tool call. */
function audioModel(
  transcript: string,
  name: string,
  args: Record<string, unknown>,
): OrchestratorModel {
  return {
    async generateContent(req) {
      const first = (req.contents[0] as { parts?: Array<Record<string, unknown>> })?.parts?.[0];
      if (first?.inlineData && String(first.inlineData.mimeType).startsWith("audio")) {
        return { text: transcript };
      }
      return { functionCalls: [{ name, args }] };
    },
  };
}

const fallbackMenu = () =>
  makeOutbound({ bodyText: "fallback menu", buttons: [{ id: "MENU_HOME", title: "⬅️ Menu" }] });

interface Wired {
  repo: StoreRepository;
  router: Router;
  orch: Orchestrator;
  merchantId: number;
  calls: { name: string; args: Record<string, unknown> }[];
}

/** Router with the orchestrator wired exactly like src/index.ts does. */
async function wire(model: OrchestratorModel, existingRepo?: StoreRepository, existingMid?: number): Promise<Wired> {
  const { repo: r, merchantId: mid } = existingRepo
    ? { repo: existingRepo, merchantId: existingMid! }
    : await newRepo();
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const orch = createOrchestrator({
    repo: r,
    model,
    onCall: (name, args) => calls.push({ name, args }),
  });
  const router = createRouter({
    repo: r,
    onFreeText: async (text, session) => {
      const merchant = await r.getMerchantByPhone(session.phoneNumber);
      if (!merchant) return fallbackMenu();
      return (await orch.handleFreeText(text, session, merchant.id, session.phoneNumber)) ?? fallbackMenu();
    },
  });
  return { repo: r, router, orch, merchantId: mid, calls };
}

function rCtx(w: Wired): RouterContext {
  return { phone: PHONE, merchantId: w.merchantId };
}

const sessionOf = async (repo: StoreRepository) =>
  await repo.getSession(PHONE);

describe("pidgin sale parsing → priced draft (Requirements 6.1, 6.2)", () => {
  let w: Wired;
  beforeEach(async () => {
    w = await wire(
      callModel("prepare_sale_draft", {
        items: [{ sku_code: "RICE-PAINT", qty: 2 }],
        payment_type: "CREDIT",
        debtor_name: "Mama Nkechi",
      }),
    );
  });

  it("persists a STEP_SALE_PAYMENT draft and prices ₦9,600 from the repo, not the model", async () => {
    const msg = await w.router.handle({
      kind: "text",
      text: "I just sell 2 paint of rice for Mama Nkechi on credit",
    }, rCtx(w));
    expect(msg.bodyText).toContain("9,600");
    expect(msg.bodyText).toContain("Rice (Paint Bucket)");
    expect(msg.buttons?.map((b) => b.id)).toContain("PAY:CASH");
    expect(msg.buttons?.map((b) => b.id)).toContain("PAY:CREDIT");

    const s = (await sessionOf(w.repo))!;
    expect(s.currentStep).toBe("STEP_SALE_PAYMENT");
    const draft = s.draftPayload as any;
    expect(draft.items).toEqual([{ skuCode: "RICE-PAINT", qty: 2 }]);
    expect(draft.paymentType).toBe("CREDIT");
    expect(draft.debtorName).toBe("Mama Nkechi");

    expect(w.calls).toEqual([
      {
        name: "prepare_sale_draft",
        args: {
          items: [{ sku_code: "RICE-PAINT", qty: 2 }],
          payment_type: "CREDIT",
          debtor_name: "Mama Nkechi",
        },
      },
    ]);
  });

  it("PAY:CREDIT (prefilled debtor) → SALE_CONFIRM commits atomically via the deterministic flow", async () => {
    await w.router.handle({ kind: "text", text: "I just sell 2 paint of rice for Mama Nkechi on credit" }, rCtx(w));
    const card = await w.router.handle({ kind: "button", id: "PAY:CREDIT" }, rCtx(w));
    expect(card.bodyText).toContain("9,600");
    expect(card.bodyText).toContain("Mama Nkechi");

    const confirm = await w.router.handle({ kind: "button", id: "SALE_CONFIRM" }, rCtx(w));
    expect(confirm.bodyText).toMatch(/Sale saved/);
    expect(confirm.bodyText).toContain("9,600");

    const rice = (await w.repo.getProductBySku(w.merchantId, "RICE-PAINT"))!;
    expect(rice.stockQty).toBe(16); // 18 − 2

    const open = (await w.repo.listOpenCredit(w.merchantId)).find((c) => c.debtorName === "Mama Nkechi");
    expect(open?.amountNgn).toBe(9600);
    expect((await sessionOf(w.repo))!.currentStep).toBe("IDLE");
  });
});

describe("ambiguous item → one leading question (Requirement 2.3)", () => {
  it("'I sell rice' → ask_leading_question with RICE-PAINT / RICE-50KG buttons; tap completes the draft", async () => {
    const w = await wire(
      callModel("ask_leading_question", {
        question_text: "Which rice she buy? 🍚",
        quick_buttons: [
          { id: "SKU_PICK:RICE-PAINT", title: "Rice Paint ₦4,800" },
          { id: "SKU_PICK:RICE-50KG", title: "Rice 50kg ₦78,000" },
        ],
        updated_draft: { pending_qty: 1 },
      }),
    );
    const msg = await w.router.handle({ kind: "text", text: "I sell rice" }, rCtx(w));
    expect(msg.bodyText).toContain("Which rice");
    const ids = msg.buttons?.map((b) => b.id);
    expect(ids).toContain("SALE_PICK:RICE-PAINT");
    expect(ids).toContain("SALE_PICK:RICE-50KG");
    expect(ids).not.toContain("SKU_PICK:RICE-PAINT");

    const pay = await w.router.handle({ kind: "button", id: "SALE_PICK:RICE-PAINT" }, rCtx(w));
    expect(pay.bodyText).toContain("How dem pay");
    const s = (await sessionOf(w.repo))!;
    expect(s.currentStep).toBe("STEP_SALE_PAYMENT");
    expect((s.draftPayload as any).items).toEqual([{ skuCode: "RICE-PAINT", qty: 1 }]);
  });
});

describe("standalone credit entry (Owó mi)", () => {
  it("'record credit for Sister Ayo 5000' → ledger row + action card", async () => {
    const w = await wire(
      callModel("create_credit_entry", {
        debtor_name: "Sister Ayo",
        amount_ngn: 5000,
        due_date: "2026-07-01",
        preferred_language: "yoruba",
      }),
    );
    const msg = await w.router.handle({ kind: "text", text: "record credit for Sister Ayo 5000" }, rCtx(w));
    expect(msg.bodyText).toContain("Sister Ayo");
    expect(msg.bodyText).toContain("5,000");

    const entry = (await w.repo.listOpenCredit(w.merchantId)).find((c) => c.debtorName === "Sister Ayo");
    expect(entry).toMatchObject({ amountNgn: 5000, dueDate: "2026-07-01", preferredLanguage: "yoruba" });

    const ids = msg.buttons?.map((b) => b.id);
    expect(ids).toContain(`CREDIT_REMIND:${entry!.id}`);
    expect(ids).toContain(`CREDIT_SETTLE:${entry!.id}`);

    const settled = await w.router.handle({ kind: "button", id: `CREDIT_SETTLE:${entry!.id}` }, rCtx(w));
    expect(settled.bodyText).toContain("Sister Ayo");
    expect((await w.repo.listOpenCredit(w.merchantId)).some((c) => c.debtorName === "Sister Ayo")).toBe(false);
  });

  it("'Brother Tunde don pay' → settle_credit_entry clears the seeded debt", async () => {
    const w = await wire(callModel("settle_credit_entry", { debtor_name: "Brother Tunde" }));
    const msg = await w.router.handle({ kind: "text", text: "Brother Tunde don pay him debt" }, rCtx(w));
    expect(msg.bodyText).toContain("Brother Tunde");
    expect((await w.repo.listOpenCredit(w.merchantId)).some((c) => c.debtorName === "Brother Tunde")).toBe(false);
  });

  it("settling an unknown debtor replies with the credit menu, no mutation", async () => {
    const w = await wire(callModel("settle_credit_entry", { debtor_name: "Nobody" }));
    const before = (await w.repo.listOpenCredit(w.merchantId)).length;
    const msg = await w.router.handle({ kind: "text", text: "Nobody don pay" }, rCtx(w));
    expect(msg.bodyText).toContain("No open debt");
    expect((await w.repo.listOpenCredit(w.merchantId)).length).toBe(before);
  });
});

describe("product upsert (text or photo, Requirement 3.4)", () => {
  it("prepare_product_upsert → preview card, STOCK_SAVE commits via repo.upsertProduct", async () => {
    const w = await wire(
      callModel("prepare_product_upsert", {
        sku_code: "MILK-TIN",
        name: "Peak Milk (Tin)",
        unit: "tin",
        unit_price_ngn: 850,
        stock_delta: 24,
      }),
    );
    const msg = await w.router.handle({
      kind: "text",
      text: "I just receive 24 tin of Peak Milk for the shop",
    }, rCtx(w));
    expect(msg.bodyText).toContain("Peak Milk");
    expect(msg.bodyText).toContain("24");
    expect(msg.buttons?.map((b) => b.id)).toContain("STOCK_SAVE");

    const s = (await sessionOf(w.repo))!;
    expect(s.currentStep).toBe("STEP_STOCK_UPSERT");

    const saved = await w.router.handle({ kind: "button", id: "STOCK_SAVE" }, rCtx(w));
    expect(saved.bodyText).toContain("Product saved");
    const milk = (await w.repo.getProductBySku(w.merchantId, "MILK-TIN"))!;
    expect(milk.stockQty).toBe(54); // 30 seeded + 24
    expect((await sessionOf(w.repo))!.currentStep).toBe("IDLE");
  });
});

describe("voice note → transcription → tool call (Requirement 6.2)", () => {
  it("fake transcriber returns '2 semo bag' → priced draft ₦36,000", async () => {
    const { repo, merchantId } = await newRepo();
    const orch = createOrchestrator({
      repo,
      model: audioModel("2 semo bag", "prepare_sale_draft", {
        items: [{ sku_code: "SEMO-10KG", qty: 2 }],
      }),
    });
    const msg = await orch.transcribeAudio(Buffer.from("fake-ogg-bytes"), merchantId, PHONE);
    expect(msg).not.toBeNull();
    expect(msg!.bodyText).toContain("36,000");
    expect(msg!.bodyText).toContain("Semovita");
    const s = (await sessionOf(repo))!;
    expect(s.currentStep).toBe("STEP_SALE_PAYMENT");
    expect((s.draftPayload as any).items).toEqual([{ skuCode: "SEMO-10KG", qty: 2 }]);
  });
});

describe("photo → product extraction (Requirement 6.2)", () => {
  it("parsePhoto returns the upsert preview card", async () => {
    const { repo, merchantId } = await newRepo();
    const orch = createOrchestrator({
      repo,
      model: audioModel("", "prepare_product_upsert", {
        name: "Milo Refill (500g)",
        unit: "pack",
        unit_price_ngn: 4300,
        stock_delta: 10,
      }),
    });
    const msg = await orch.parsePhoto(Buffer.from("fake-jpeg-bytes"), merchantId, PHONE, "image/jpeg");
    expect(msg).not.toBeNull();
    expect(msg!.bodyText).toContain("Milo");
    expect(msg!.buttons?.map((b) => b.id)).toContain("STOCK_SAVE");
  });
});

describe("degraded mode (Requirement 6.3)", () => {
  it("model throws → handleFreeText returns null (never throws to the router)", async () => {
    const { repo, merchantId } = await newRepo();
    const orch = createOrchestrator({
      repo,
      model: {
        async generateContent() {
          throw new Error("429 RESOURCE_EXHAUSTED: quota");
        },
      },
    });
    const session = { phoneNumber: PHONE, currentStep: "IDLE", draftPayload: {} };
    await expect(orch.handleFreeText("I sell 2 paint of rice", session, merchantId, PHONE)).resolves.toBeNull();
  });

  it("no model at all (GEMINI_API_KEY unset) → degraded instance returns null", async () => {
    const { repo, merchantId } = await newRepo();
    const orch = createOrchestrator({ repo });
    const session = { phoneNumber: PHONE, currentStep: "IDLE", draftPayload: {} };
    expect(orch.degraded).toBe(true);
    await expect(orch.handleFreeText("anything", session, merchantId, PHONE)).resolves.toBeNull();
    await expect(orch.transcribeAudio(Buffer.alloc(4), merchantId, PHONE)).resolves.toBeNull();
    await expect(orch.parsePhoto(Buffer.alloc(4), merchantId, PHONE)).resolves.toBeNull();
  });

  it("throwing model via /api/chat still serves the menu", async () => {
    const { repo } = await newRepo();
    const app: FastifyInstance = await buildApp(config, {
      repo,
      seedRepo: true,
      merchantPhone: PHONE,
      geminiModel: {
        async generateContent() {
          throw new Error("quota exhausted");
        },
      },
    });
    const res = await app.inject({
      method: "POST",
      url: `/api/chat?phone=${encodeURIComponent(PHONE)}`,
      payload: { text: "I just sell 2 paint of rice for Mama Nkechi on credit" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as OutboundMessage;
    expect(body.listButtonLabel).toMatch(/Menu/);
    expect(body.listSections!.length).toBeGreaterThan(0);
    await app.close();
  });
});

describe("unknown SKU from the model", () => {
  it("prepare_sale_draft with an unknown SKU replies with a catalogue browse", async () => {
    const w = await wire(
      callModel("prepare_sale_draft", { items: [{ sku_code: "NOPE-XX", qty: 1 }] }),
    );
    const msg = await w.router.handle({ kind: "text", text: "I sell 3 unicorn" }, rCtx(w));
    expect(msg.bodyText).toContain("catalogue");
    expect(msg.buttons?.map((b) => b.id)).toContain("MENU_STOCK");
    const s = await w.repo.getSession(PHONE);
    expect(s?.currentStep ?? "IDLE").toBe("IDLE");
  });
});
