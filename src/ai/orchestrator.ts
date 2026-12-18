import { GoogleGenAI } from "@google/genai";
import OpenAI from "openai";
import { makeOutbound, type ActionButton, type OutboundMessage } from "../types.js";
import { formatNgn, normalizeLanguage } from "../services/creditService.js";
import type { ChatSession, StoreRepository } from "../db/repository.js";

/**
 * Gemini orchestrator (Requirements 6.1–6.3).
 *
 * Uses @google/genai with gemini-2.5-flash-lite (free tier: 15 RPM / 500 RPD).
 * The model NEVER computes money — all naira figures come from the repository.
 * Any API error degrades to null so the caller falls back to button flows.
 * Multi-tenant: all repo calls pass merchantId.
 */

// ---------------------------------------------------------------------------
// Model port
// ---------------------------------------------------------------------------

export interface GenerateContentRequestLike {
  contents: Array<Record<string, unknown>>;
  config?: Record<string, unknown>;
}

export interface FunctionCallLike {
  name: string;
  args?: Record<string, unknown> | undefined;
}

export interface GenerateContentResponseLike {
  text?: string;
  functionCalls?: FunctionCallLike[] | undefined;
  candidates?: Array<{
    content?: { parts?: Array<{ text?: string; functionCall?: FunctionCallLike }> };
  }>;
}

export interface OrchestratorModel {
  generateContent(
    request: GenerateContentRequestLike,
  ): Promise<GenerateContentResponseLike>;
}

/** Primary Gemini model (free tier). */
export const GEMINI_MODEL = "gemini-3.8-flash";

export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
export const OPENROUTER_MODEL = "qwen/qwen3-coder";

/**
 * Wraps the real model providers behind the narrow port.
 * Tries Gemini (GEMINI_MODEL) first; on failure falls back to
 * OpenRouter qwen/qwen3-coder via the OpenAI SDK when a key is given.
 * Re-throws the original error when both paths fail.
 */
export function createRealModel(geminiApiKey: string, openRouterApiKey?: string): OrchestratorModel {
  const ai = new GoogleGenAI({ apiKey: geminiApiKey });

  // OpenRouter fallback client (inline, OpenAI SDK compatible).
  const openRouterClient = openRouterApiKey
    ? new OpenAI({ apiKey: openRouterApiKey, baseURL: OPENROUTER_BASE_URL })
    : null;

  return {
    async generateContent(request) {
      const model = (request.config?.model as string | undefined) ?? GEMINI_MODEL;

      // 1) Gemini
      try {
        const response = await ai.models.generateContent({
          model,
          contents: request.contents as never,
          config: { ...request.config as Record<string, unknown>, model: undefined } as never,
        });
        const calls: FunctionCallLike[] = [
          ...(response.functionCalls ?? []),
          ...(response.candidates?.[0]?.content?.parts ?? [])
            .map((p) => p.functionCall)
            .filter((fc): fc is { name: string; args?: Record<string, unknown> } => Boolean(fc?.name))
            .map((fc) => ({ name: fc.name, args: fc.args })),
        ].map((c) => ({ name: String(c.name), args: c.args as Record<string, unknown> | undefined }));
        return { text: response.text ?? undefined, functionCalls: calls };
      } catch (geminiErr) {
        console.error(`[orchestrator] Gemini ${model} failed: ${String((geminiErr as Error).message ?? geminiErr).slice(0, 80)}`);
      }

      // 2) OpenRouter fallback (qwen/qwen3-coder) — function calling is not
      //    translated; only text (transcription / brief) survives here.
      if (openRouterClient) {
        try {
          console.log(`[orchestrator] Falling back to OpenRouter ${OPENROUTER_MODEL}`);
          const systemInstruction = request.config?.systemInstruction as string | undefined;
          const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [];
          if (systemInstruction) {
            messages.push({ role: "system", content: systemInstruction });
          }
          for (const c of request.contents) {
            const role = (c.role === "model" ? "assistant" : "user") as "user" | "assistant";
            const parts = (c.parts as Array<{ text?: string }> | undefined) ?? [];
            const text = parts.map((p) => p.text ?? "").join("");
            messages.push({ role, content: text });
          }
          const response = await openRouterClient.chat.completions.create({
            model: OPENROUTER_MODEL,
            messages,
          });
          const text = response.choices[0]?.message?.content ?? undefined;
          return { text: text ?? undefined, functionCalls: [] };
        } catch (orErr) {
          console.error(`[orchestrator] OpenRouter ${OPENROUTER_MODEL} failed: ${String((orErr as Error).message ?? orErr).slice(0, 80)}`);
          throw orErr;
        }
      }

      // No OpenRouter key (or client absent) — surface the Gemini failure.
      throw new Error(`Gemini model ${model} failed and no OpenRouter fallback key is configured`);
    },
  };
}

// ---------------------------------------------------------------------------
// Tool declarations
// ---------------------------------------------------------------------------

const str = (desc: string) => ({ type: "STRING", description: desc });
const num = (desc: string) => ({ type: "NUMBER", description: desc });

const TOOL_DECLARATIONS = [
  {
    name: "prepare_sale_draft",
    description:
      "Start a sale from things the merchant just sold. Pick sku_code + qty from the LIVE CATALOGUE only. Never compute prices. Call this when items, payment type and (for credit) debtor name are all clear; otherwise use ask_leading_question.",
    parameters: {
      type: "OBJECT",
      properties: {
        items: {
          type: "ARRAY",
          items: {
            type: "OBJECT",
            properties: {
              sku_code: str("Exact SKU code from the catalogue, e.g. RICE-PAINT"),
              qty: num("Quantity sold (integer >= 1)"),
            },
            required: ["sku_code", "qty"],
          },
        },
        payment_type: { type: "STRING", enum: ["CASH", "CREDIT"] },
        debtor_name: str("Customer name when payment_type is CREDIT"),
      },
      required: ["items"],
    },
  },
  {
    name: "ask_leading_question",
    description:
      "Ask EXACTLY ONE short clarifying question with 2-3 tappable options. Use when a detail is missing (which SKU variant, quantity, debtor name, due date...). For SKU choice use button ids 'SKU_PICK:<sku_code>'. Include updated_draft with pending_qty when a quantity is already known.",
    parameters: {
      type: "OBJECT",
      properties: {
        question_text: str("One short, friendly question in the merchant's language"),
        quick_buttons: {
          type: "ARRAY",
          items: {
            type: "OBJECT",
            properties: {
              id: str("Button id, 'SKU_PICK:<sku_code>' for product choices"),
              title: str("Button label, max 20 chars"),
            },
            required: ["id", "title"],
          },
        },
        updated_draft: {
          type: "OBJECT",
          properties: {
            pending_qty: num("Quantity already mentioned, if any"),
            payment_type: { type: "STRING", enum: ["CASH", "CREDIT"] },
            debtor_name: str("Debtor already mentioned, if any"),
          },
        },
      },
      required: ["question_text"],
    },
  },
  {
    name: "prepare_product_upsert",
    description:
      "Extract a stock update or new product (voice, text or photo) into a preview card. The merchant confirms before anything is saved.",
    parameters: {
      type: "OBJECT",
      properties: {
        sku_code: str("Existing SKU when restocking; omit for new products"),
        name: str("Product display name"),
        unit: str("Unit: paint, bag, litre, keg, carton, pack, roll, tin"),
        unit_price_ngn: num("Price per unit in whole naira, if stated"),
        stock_delta: num("Quantity added to stock (positive restock)"),
      },
      required: ["name", "unit"],
    },
  },
  {
    name: "create_credit_entry",
    description:
      "Record a standalone Owo mi (credit) entry when the merchant says someone took goods/money on credit and the amount is stated. due_date as YYYY-MM-DD; default 7 days ahead when unknown.",
    parameters: {
      type: "OBJECT",
      properties: {
        debtor_name: str("Who owes"),
        amount_ngn: num("Exact amount stated by the merchant (whole naira)"),
        due_date: str("YYYY-MM-DD"),
        preferred_language: { type: "STRING", enum: ["yoruba", "hausa", "pidgin", "english"] },
      },
      required: ["debtor_name", "amount_ngn"],
    },
  },
  {
    name: "settle_credit_entry",
    description:
      "Mark an open debt as paid when the merchant says someone has settled.",
    parameters: {
      type: "OBJECT",
      properties: { debtor_name: str("Debtor who has paid") },
      required: ["debtor_name"],
    },
  },
];

// ---------------------------------------------------------------------------
// Orchestrator
// ---------------------------------------------------------------------------

export interface CreateOrchestratorDeps {
  repo: StoreRepository;
  model?: OrchestratorModel;
  onCall?: (name: string, args: Record<string, unknown>) => void;
}

function watToday(): string {
  return new Date(Date.now() + 60 * 60 * 1000).toISOString().slice(0, 10);
}

function addDays(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function watNow(): string {
  const d = new Date(Date.now() + 60 * 60 * 1000);
  return `${d.toISOString().slice(0, 10)} (${d.toISOString().slice(11, 16)} WAT)`;
}

const clip20 = (s: string) => (s.length <= 20 ? s : `${s.slice(0, 19)}\u2026`);

export function createOrchestrator(deps: CreateOrchestratorDeps) {
  const { repo } = deps;
  const model = deps.model;
  const onCall = deps.onCall;

  async function buildSystemPrompt(session: ChatSession, merchantId: number): Promise<string> {
    const catalogue = (await repo.listProducts(merchantId))
      .map(
        (p) =>
          `${p.skuCode} | ${p.name} | aliases: ${p.aliases.join(", ") || "\u2014"} | \u20a6${p.unitPriceNgn}/${p.unit} | stock: ${p.stockQty}`,
      )
      .join("\n");
    return [
      "You are Ntally, the WhatsApp bookkeeping assistant. The sender is the merchant.",
      `Current date: ${watNow()}`,
      `Current session step: ${session.currentStep}`,
      `Draft session data: ${JSON.stringify(session.draftPayload ?? {})}`,
      "",
      "LIVE CATALOGUE (match ONLY these SKU codes):",
      catalogue,
      "",
      "CORE INSTRUCTIONS:",
      "1. Understand English, Nigerian Pidgin, Yoruba and Hausa effortlessly. Reply in the language the merchant used.",
      "2. Recognize local units: \"paint\" (4L bucket), \"derica\", \"keg\", \"bag\", \"carton\", \"roll\", \"pack\", \"tin\".",
      "3. NEVER compute prices, totals or stock numbers in prose. Always emit exactly ONE structured tool call.",
      "4. LEADING QUESTION RULE: when required details are missing, call ask_leading_question with ONE short question and 2-3 quick buttons of max 20 characters.",
      "5. Sales: pick sku_code + qty + payment_type (+ debtor_name for credit) and call prepare_sale_draft. Pricing is done by the system.",
      "6. Restocks/new products: call prepare_product_upsert.",
      "7. Standalone debts (Owo mi): create_credit_entry. Someone paid: settle_credit_entry.",
    ].join("\n");
  }

  async function callModel(
    contents: Array<Record<string, unknown>>,
    config: Record<string, unknown>,
  ): Promise<GenerateContentResponseLike> {
    if (!model) throw new Error("degraded");
    return model.generateContent({ contents, config });
  }

  function extractCalls(res: GenerateContentResponseLike): FunctionCallLike[] {
    if (res.functionCalls && res.functionCalls.length > 0) return res.functionCalls;
    const parts = res.candidates?.[0]?.content?.parts ?? [];
    return parts
      .map((p) => p.functionCall)
      .filter(Boolean)
      .map((fc) => ({ name: fc!.name, args: fc!.args }));
  }

  // ---- tool result -> OutboundMessage --------------------------------------

  async function handleSaleDraft(args: Record<string, unknown>, merchantId: number, phone: string): Promise<OutboundMessage> {
    const rawItems = Array.isArray(args.items) ? (args.items as Record<string, unknown>[]) : [];
    const items: { skuCode: string; qty: number }[] = [];
    const unknown: string[] = [];
    for (const it of rawItems) {
      const sku = String(it.sku_code ?? "");
      const qty = Math.max(1, Math.round(Number(it.qty ?? 1)));
      const p = await repo.getProductBySku(merchantId, sku);
      if (!p) { unknown.push(sku); continue; }
      items.push({ skuCode: p.skuCode, qty });
    }

    const paymentType =
      args.payment_type === "CREDIT" || args.payment_type === "CASH"
        ? (args.payment_type as "CASH" | "CREDIT")
        : undefined;
    const debtorName =
      typeof args.debtor_name === "string" && args.debtor_name.trim().length >= 2
        ? args.debtor_name.trim()
        : undefined;

    if (items.length === 0) {
      return makeOutbound({
        bodyText: `I no find that product for the catalogue${unknown.length ? ` (unknown SKU: ${unknown.join(", ")})` : ""}. Tap below to browse 👇`,
        buttons: [
          { id: "MENU_STOCK", title: "Stock" },
          { id: "MENU_HOME", title: "Menu" },
        ],
      });
    }

    const lines = items.map(async (i) => {
      const p = (await repo.getProductBySku(merchantId, i.skuCode))!;
      return `${i.qty} \u00d7 ${p.name} \u2014 ${formatNgn(p.unitPriceNgn * i.qty)}`;
    });
    const renderedLines = await Promise.all(lines);
    const total = await items.reduce(async (acc, i) => {
      const p = (await repo.getProductBySku(merchantId, i.skuCode))!;
      return (await acc) + p.unitPriceNgn * i.qty;
    }, Promise.resolve(0));

    await repo.saveSession(phone, "STEP_SALE_PAYMENT", { items, paymentType, debtorName });

    const paymentHint =
      paymentType === "CREDIT" && debtorName
        ? `\nOn credit \u2014 ${debtorName}`
        : paymentType === "CASH"
          ? "\nCash"
          : "";

    return makeOutbound({
      bodyText: `Draft sale\n${renderedLines.join("\n")}\nTotal: ${formatNgn(total)}${paymentHint}\n\nHow dem pay?`,
      buttons: [
        { id: "PAY:CASH", title: "Cash" },
        { id: "PAY:CREDIT", title: "Credit" },
        { id: "CANCEL", title: "Cancel" },
      ],
    });
  }

  async function handleLeadingQuestion(
    args: Record<string, unknown>,
    _session: ChatSession,
    merchantId: number,
    phone: string,
  ): Promise<OutboundMessage> {
    const question = String(args.question_text ?? "Wetin you mean exactly?").trim();

    const rawButtons = Array.isArray(args.quick_buttons)
      ? (args.quick_buttons as { id?: string; title?: string }[])
      : [];

    const buttons: ActionButton[] = [];
    for (const b of rawButtons.slice(0, 3)) {
      const rawId = String(b.id ?? "");
      const title = clip20(String(b.title ?? rawId));
      let id = rawId;
      const m = rawId.match(/^(?:SKU_PICK|PICK_SKU|SALE_PICK):(.+)$/i);
      if (m) {
        const p1 = await repo.getProductBySku(merchantId, m[1]);
        const sku = p1 ? m[1] : m[1].toUpperCase();
        if (!(await repo.getProductBySku(merchantId, sku))) continue;
        id = `SALE_PICK:${sku}`;
      }
      if (!id) continue;
      buttons.push({ id, title });
    }

    const ud = (args.updated_draft ?? {}) as Record<string, unknown>;
    const pendingQty = Number(ud.pending_qty ?? 0);
    if (buttons.some((b) => b.id.startsWith("SALE_PICK:")) || pendingQty > 0) {
      await repo.saveSession(phone, "STEP_SALE_PICK", {
        saleQty: pendingQty > 0 ? pendingQty : undefined,
        paymentType:
          ud.payment_type === "CREDIT" || ud.payment_type === "CASH"
            ? (ud.payment_type as "CASH" | "CREDIT")
            : undefined,
        debtorName:
          typeof ud.debtor_name === "string" && ud.debtor_name.trim().length >= 2
            ? ud.debtor_name.trim()
            : undefined,
      });
    }

    if (buttons.length === 0) {
      return makeOutbound({
        bodyText: `${question}\n\nType your answer or tap below 👇`,
        buttons: [
          { id: "MENU_STOCK", title: "Stock" },
          { id: "MENU_HOME", title: "Menu" },
        ],
      });
    }
    return makeOutbound({ bodyText: question, buttons });
  }

  async function handleCreateCredit(args: Record<string, unknown>, merchantId: number): Promise<OutboundMessage> {
    const debtorName = String(args.debtor_name ?? "").trim();
    const amountNgn = Math.round(Number(args.amount_ngn ?? 0));
    const rawDue = String(args.due_date ?? "");
    const dueDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDue) ? rawDue : addDays(watToday(), 7);
    const lang = normalizeLanguage(
      typeof args.preferred_language === "string" ? args.preferred_language : undefined,
    );

    if (debtorName.length < 2 || !(amountNgn > 0)) {
      return makeOutbound({
        bodyText: "I need the customer name and the exact amount. Try: *Sister Ayo 5000*",
        buttons: [{ id: "CREDIT_NEW", title: "New Credit" }],
      });
    }

    const entry = await repo.addCredit({ merchantId, debtorName, amountNgn, dueDate, preferredLanguage: lang });
    return makeOutbound({
      bodyText: `Owo mi recorded\n*${entry.debtorName}* owes ${formatNgn(entry.amountNgn)}, due ${entry.dueDate}.`,
      buttons: [
        { id: `CREDIT_REMIND:${entry.id}`, title: "Remind" },
        { id: `CREDIT_SETTLE:${entry.id}`, title: "Mark Paid" },
        { id: "MENU_HOME", title: "Menu" },
      ],
    });
  }

  async function handleSettleCredit(args: Record<string, unknown>, merchantId: number): Promise<OutboundMessage> {
    const debtorName = String(args.debtor_name ?? "").trim();
    const open = (await repo.listOpenCredit(merchantId)).find(
      (c) => c.debtorName.toLowerCase() === debtorName.toLowerCase(),
    );
    if (!open) {
      return makeOutbound({
        bodyText: `No open debt for *${debtorName || "that name"}*. Check the Owo Mi list 👇`,
        buttons: [
          { id: "MENU_CREDIT", title: "Owo Mi" },
          { id: "MENU_HOME", title: "Menu" },
        ],
      });
    }
    await repo.settleCredit(merchantId, { id: open.id });
    return makeOutbound({
      bodyText: `*${open.debtorName}* don pay ${formatNgn(open.amountNgn)}. Debt cleared!`,
      buttons: [
        { id: "MENU_CREDIT", title: "Owo Mi" },
        { id: "MENU_HOME", title: "Menu" },
      ],
    });
  }

  async function handleProductUpsert(args: Record<string, unknown>, merchantId: number, phone: string): Promise<OutboundMessage> {
    const skuCode =
      typeof args.sku_code === "string" && args.sku_code.trim()
        ? args.sku_code.trim()
        : undefined;
    const existing = skuCode ? await repo.getProductBySku(merchantId, skuCode) : null;
    const name = String(args.name ?? existing?.name ?? "").trim();
    const unit = String(args.unit ?? existing?.unit ?? "pack").trim().toLowerCase();
    const unitPriceNgn =
      args.unit_price_ngn !== undefined ? Math.round(Number(args.unit_price_ngn)) : existing?.unitPriceNgn;
    const stockDelta =
      args.stock_delta !== undefined ? Math.round(Number(args.stock_delta)) : undefined;

    if (!name) {
      return makeOutbound({
        bodyText: "I couldn't read the product details. Type like *RICE-PAINT +10* 👇",
        buttons: [{ id: "MENU_STOCK", title: "Stock" }],
      });
    }

    const product = {
      skuCode: skuCode ?? `NEW-${name.replace(/[^A-Z0-9]+/gi, "-").toUpperCase().slice(0, 12)}`,
      name, unit, unitPriceNgn, stockDelta,
    };
    await repo.saveSession(phone, "STEP_STOCK_UPSERT", { product });

    const target = existing ?? (await repo.getProductBySku(merchantId, product.skuCode));
    const priceLine =
      Number.isFinite(unitPriceNgn) && (unitPriceNgn as number) > 0
        ? `Price: ${formatNgn(unitPriceNgn as number)} per ${unit}`
        : `Price: ${target ? formatNgn(target.unitPriceNgn) + ` per ${unit}` : "\u2014 (type am after saving)"}`;

    return makeOutbound({
      bodyText:
        `Save product?\n${name}${skuCode ? ` (${skuCode})` : " (new)"}\n${priceLine}` +
        (stockDelta ? `\nStock change: ${stockDelta > 0 ? "+" : ""}${stockDelta}` : "") +
        `\n\nTo edit, just type the correction 👇`,
      buttons: [
        { id: "STOCK_SAVE", title: "Confirm & Save" },
        { id: "CANCEL", title: "Cancel" },
      ],
    });
  }

  async function dispatchTool(
    name: string,
    args: Record<string, unknown>,
    session: ChatSession,
    merchantId: number,
    phone: string,
  ): Promise<OutboundMessage> {
    switch (name) {
      case "prepare_sale_draft":      return handleSaleDraft(args, merchantId, phone);
      case "ask_leading_question":    return handleLeadingQuestion(args, session, merchantId, phone);
      case "create_credit_entry":     return handleCreateCredit(args, merchantId);
      case "settle_credit_entry":     return handleSettleCredit(args, merchantId);
      case "prepare_product_upsert":  return handleProductUpsert(args, merchantId, phone);
      default:
        return makeOutbound({
          bodyText: "I no understand that one yet \u2014 pick from the menu below 👇",
          buttons: [
            { id: "MENU_STOCK", title: "Stock" },
            { id: "MENU_CREDIT", title: "Owo Mi" },
            { id: "MENU_TALLY", title: "Tally" },
          ],
        });
    }
  }

  // ---- public API ----------------------------------------------------------

  async function handleFreeText(
    text: string,
    session: ChatSession,
    merchantId: number,
    phone: string,
  ): Promise<OutboundMessage | null> {
    if (!model) return null;
    let res: GenerateContentResponseLike;
    try {
      res = await callModel(
        [{ role: "user", parts: [{ text }] }],
        {
          systemInstruction: await buildSystemPrompt(session, merchantId),
          tools: [{ functionDeclarations: TOOL_DECLARATIONS }],
          toolConfig: { functionCallingConfig: { mode: "AUTO" } },
        },
      );
    } catch (err) {
      console.error(`[orchestrator] Gemini API error: ${String(err instanceof Error ? err.message : err)}`);
      return null;
    }
    const calls = extractCalls(res);
    if (calls.length === 0) return null;
    const call = calls[0];
    const args = call.args ?? {};
    onCall?.(call.name, args);
    return dispatchTool(call.name, args, session, merchantId, phone);
  }

  async function transcribeAudio(
    buffer: Buffer,
    merchantId: number,
    phone: string,
    session?: ChatSession,
  ): Promise<OutboundMessage | null> {
    if (!model) return null;
    let text: string | undefined;
    try {
      const res = await callModel(
        [
          {
            role: "user",
            parts: [
              { inlineData: { mimeType: "audio/ogg", data: buffer.toString("base64") } },
              { text: "Transcribe this voice note verbatim. Reply with the transcript text only." },
            ],
          },
        ],
        { model: GEMINI_MODEL },
      );
      text = res.text?.trim();
    } catch (err) {
      console.error(`[orchestrator] Gemini audio error: ${String(err instanceof Error ? err.message : err)}`);
      return null;
    }
    if (!text) return null;
    const s = session ?? (await repo.getSession(phone)) ?? { phoneNumber: phone, currentStep: "IDLE", draftPayload: {} };
    return handleFreeText(text, s, merchantId, phone);
  }

  async function parsePhoto(
    buffer: Buffer,
    merchantId: number,
    phone: string,
    mimeType = "image/jpeg",
  ): Promise<OutboundMessage | null> {
    if (!model) return null;
    const s = (await repo.getSession(phone)) ?? { phoneNumber: phone, currentStep: "IDLE", draftPayload: {} };
    let res: GenerateContentResponseLike;
    try {
      res = await callModel(
        [
          {
            role: "user",
            parts: [
              { inlineData: { mimeType, data: buffer.toString("base64") } },
              { text: "Extract the product details (name, unit, price per unit, and pack count as stock_delta if visible). Then call prepare_product_upsert." },
            ],
          },
        ],
        {
          systemInstruction: await buildSystemPrompt(s, merchantId),
          tools: [{ functionDeclarations: TOOL_DECLARATIONS }],
          toolConfig: { functionCallingConfig: { mode: "AUTO" } },
          model: GEMINI_MODEL,
        },
      );
    } catch (err) {
      console.error(`[orchestrator] Gemini image error: ${String(err instanceof Error ? err.message : err)}`);
      return null;
    }
    const calls = extractCalls(res);
    if (calls.length === 0) return null;
    const call = calls[0];
    const args = call.args ?? {};
    onCall?.(call.name, args);
    return dispatchTool(call.name, args, s, merchantId, phone);
  }

  return {
    handleFreeText,
    transcribeAudio,
    parsePhoto,
    degraded: !model,
  };
}

export type Orchestrator = ReturnType<typeof createOrchestrator>;
