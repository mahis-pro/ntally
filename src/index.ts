import fastifyStatic from "@fastify/static";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { pathToFileURL } from "node:url";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { loadConfig, type Config } from "./config.js";
import { createStore } from "./db/index.js";
import { seedIfEmpty } from "./db/seed.js";
import type { StoreRepository } from "./db/repository.js";
import { createRouter, type Router, type RouterDeps, type RouterContext } from "./router/actionRouter.js";
import { createSalesService } from "./services/salesService.js";
import { createCreditService } from "./services/creditService.js";
import { createExpenseService } from "./services/expenseService.js";
import { createBriefService } from "./services/briefService.js";
import {
  createOrchestrator,
  createRealModel,
  type Orchestrator,
  type OrchestratorModel,
} from "./ai/orchestrator.js";
import { createWhatsAppAdapter, createLoggingAdapter, type WhatsAppAdapter } from "./adapters/whatsapp.js";
import {
  registerWhatsAppWebhook,
  type WebhookOrchestrator,
} from "./adapters/webhook.js";
import { makeOutbound, type OutboundMessage } from "./types.js";

/** Default dev phone used when ?phone= param is omitted from /api/chat. */
const DEV_PHONE = "+2340000000000";

declare module "fastify" {
  interface FastifyInstance {
    repo: StoreRepository;
    router: Router;
    whatsapp: WhatsAppAdapter;
  }
}

export interface BuildAppOptions {
  /** Inject a repository (tests). When omitted the store is created from config and closed on shutdown. */
  repo?: StoreRepository;
  /**
   * Inject router dependencies (onFreeText hook, service ports).
   * Note: salePort/expensePort/creditPort/tallyPort are now IGNORED here — the
   * per-merchant wiring is done inside the route handlers. Keep this for
   * backward-compat with tests that inject onFreeText.
   */
  routerDeps?: Partial<RouterDeps>;
 
  /** Inject a model double (tests). Defaults to Gemini with an OpenRouter qwen/qwen3-coder fallback when keys are set, else degraded. */
  geminiModel?: OrchestratorModel;
  /** Inject a WhatsApp adapter double (tests). Defaults to the real Cloud API adapter when WHATSAPP_ENABLED, else an offline logger. */
  whatsappAdapter?: WhatsAppAdapter;
  /** Inject an orchestrator double for webhook audio/image handling (tests). */
  whatsappOrchestrator?: WebhookOrchestrator;
  /**
   * When true, seed the injected/created repo with the legacy demo merchant
   * (backward-compat for tests that relied on seedIfEmpty). Default: true when
   * a repo is injected; false otherwise (no auto-seed on boot).
   */
  seedRepo?: boolean;
  /** Explicit merchant phone used for seeding (compat). */
  merchantPhone?: string;
}

/** YYYY-MM-DD in West Africa Time (UTC+1). */
function watToday(): string {
  return new Date(Date.now() + 60 * 60 * 1000).toISOString().slice(0, 10);
}

/**
 * Debug stub for the Gemini free-text hook (Requirement 1.3).
 */
const debugMenuList: Pick<OutboundMessage, "listButtonLabel" | "listSections"> = {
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
    {
      title: "➕ New Entry",
      rows: [
        { id: "SALE_NEW", title: "💵 New Sale", description: "Log wetin customer buy" },
        { id: "CREDIT_NEW", title: "➕ New Credit", description: "Record Owó mi (debt)" },
        { id: "EXPENSE_NEW", title: "💸 New Expense", description: "Money wey comot" },
      ],
    },
  ],
};

const debugFreeTextStub = (text: string): OutboundMessage => {
  if (text.trim().toLowerCase() === "menu") {
    return makeOutbound({
      bodyText: "Welcome! 👋 Wetin you wan do today?",
      ...debugMenuList,
    });
  }
  return makeOutbound({
    bodyText:
      "I no understand that one yet 😅 — pick from the menu below 👇\n" +
      "(AI assistant dey sleep — buttons still dey work!)",
    ...debugMenuList,
  });
};

const ChatRequestBody = z
  .object({
    text: z.string().min(1).optional(),
    buttonId: z.string().min(1).optional(),
    voicePath: z.string().min(1).optional(),
    imageBase64: z.string().min(1).optional(),
  })
  .strict()
  .refine(
    (b) =>
      [b.text, b.buttonId, b.voicePath, b.imageBase64].filter(Boolean).length === 1,
    { message: "Provide exactly one of text, buttonId, voicePath, imageBase64" },
  );

export async function buildApp(config: Config, options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: true });

  const injected = options.repo;
  // Open the DB from config — no auto-seed on boot.
  const store = injected ? undefined : await createStore(config);
  const repo = injected ?? store!.repo;

  // Seed an injected repo when asked to (backward-compat for tests).
  const shouldSeed = options.seedRepo !== undefined ? options.seedRepo : Boolean(injected);
  if (shouldSeed) {
    const phone = options.merchantPhone ?? config.adminPhone ?? config.merchantPhone ?? DEV_PHONE;
    await seedIfEmpty(repo, phone);
  }

  app.decorate("repo", repo);

  // Gemini orchestrator — shared; tool calls will be passed merchantId at call time.
  const geminiModel: OrchestratorModel | undefined =
    options.geminiModel ??
    (config.geminiApiKey ? createRealModel(config.geminiApiKey, config.openRouterApiKey) : undefined);
  const orchestrator: Orchestrator = createOrchestrator({ repo, model: geminiModel });

  // Services (stateless — merchantId passed at call time)
  const salesService = createSalesService(repo);
  const creditService = createCreditService(repo);
  const expenseService = createExpenseService(repo);

  // The router is stateless — merchantId arrives on every handle() call.
  const router = createRouter({
    repo,
    onFreeText: async (text, session) => {
      const merchant = await repo.getMerchantByPhone(session.phoneNumber);
      if (!merchant) return debugFreeTextStub(text);
      return (
        (await orchestrator.handleFreeText(text, session, merchant.id, session.phoneNumber)) ??
        debugFreeTextStub(text)
      );
    },
    salePort: {
      commit: (input) =>
        salesService.commitSale({
          merchantId: input.merchantId,
          items: input.items.map((i) => ({ skuCode: i.skuCode, qty: i.qty })),
          paymentType: input.paymentType,
          debtorName: input.debtorName,
          creditDueDate: input.creditDueDate,
          createdAt: input.createdAt,
        }),
    },
    expensePort: {
      add: (input) => expenseService.add(input),
    },
    creditPort: {
      remind: (entry) =>
        `${creditService.remind(entry)}\n\n📲 Forward this to ${entry.debtorName} now — payment no go delay 🙏`,
    },
    ...options.routerDeps,
  });
  app.decorate("router", router);

  // WhatsApp adapter
  const whatsappAdapter: WhatsAppAdapter =
    options.whatsappAdapter ??
    (config.whatsappEnabled && config.whatsappToken && config.whatsappPhoneId
      ? createWhatsAppAdapter({
          whatsappToken: config.whatsappToken,
          whatsappPhoneId: config.whatsappPhoneId,
        })
      : createLoggingAdapter());
  app.decorate("whatsapp", whatsappAdapter);

  // Webhook (Task 9, Requirement 12.1): no merchantPhone gate — all senders routed.
  registerWhatsAppWebhook(app, {
    config: {
      verifyToken: config.verifyToken,
      whatsappAppSecret: config.whatsappAppSecret,
    },
    repo,
    router,
    orchestrator: options.whatsappOrchestrator ?? {
      transcribeAudio: (buf, mid, phone) => orchestrator.transcribeAudio(buf, mid, phone),
      parsePhoto: (buf, mid, phone, mime) => orchestrator.parsePhoto(buf, mid, phone, mime),
    },
    adapter: whatsappAdapter,
  });

  app.addHook("onClose", async () => {
    if (store) store.close();
  });

  app.get("/health", async () => ({ status: "ok" }));

  // Serve landing page from public/
  const publicDir = join(fileURLToPath(new URL(".", import.meta.url)), "../public");
  await app.register(fastifyStatic, { 
    root: publicDir, 
    prefix: "/public/",
    decorateReply: false 
  });
  
  // Serve index.html at root
  app.get("/", async (request, reply) => {
    return reply.sendFile("index.html", publicDir);
  });

  /**
   * GET /api/state?phone=+234...
   * Returns state scoped to the merchant for the given phone, or 404 if not found.
   */
  app.get("/api/state", async (request, reply) => {
    const q = request.query as Record<string, string | undefined>;
    const phone = q.phone ?? config.adminPhone ?? config.merchantPhone ?? DEV_PHONE;

    const merchant = await repo.getMerchantByPhone(phone);
    if (!merchant) {
      // Check if a session exists (mid-onboarding: name/shop collected, merchant not yet created)
      const session = await repo.getSession(phone);
      if (session && session.currentStep !== "IDLE") {
        // Phone is in the middle of onboarding — return a minimal state
        return reply.code(200).send({
          merchant: null,
          products: [],
          openCredit: [],
          todaySales: [],
          todayExpenses: [],
          chatSession: {
            currentStep: session.currentStep,
            draftPayload: session.draftPayload ?? {},
          },
          dailyAggregates: null,
        });
      }
      // No merchant and no active session — truly not onboarded
      return reply.code(404).send({ error: "Merchant not found", phone });
    }

    const today = watToday();
    const session = await repo.getSession(merchant.phoneNumber);
    return {
      merchant: {
        id: merchant.id,
        name: merchant.name,
        shopName: merchant.shopName,
        location: merchant.location,
        phoneNumber: merchant.phoneNumber,
      },
      products: (await repo.listProducts(merchant.id)).map((p) => ({
        sku: p.skuCode,
        name: p.name,
        price: p.unitPriceNgn,
        stock: p.stockQty,
        threshold: p.reorderThreshold,
      })),
      openCredit: await repo.listOpenCredit(merchant.id),
      todaySales: await repo.listSales(merchant.id, today, today),
      todayExpenses: await repo.listExpenses(merchant.id, today, today),
      chatSession: {
        currentStep: session?.currentStep ?? "IDLE",
        draftPayload: session?.draftPayload ?? {},
      },
      dailyAggregates: await repo.dailyAggregates(merchant.id, today),
    };
  });

  /**
   * POST /api/chat?phone=+234...
   * Exercises the same router and AI stack as the WhatsApp webhook.
   * If ?phone= is omitted, DEV_PHONE (+2340000000000) is used.
   * The merchant is resolved from the phone; if not onboarded, the
   * onboarding flow starts.
   */
  app.post("/api/chat", async (request, reply) => {
    const q = request.query as Record<string, string | undefined>;
    const phone = q.phone ?? DEV_PHONE;

    const parsed = ChatRequestBody.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "Invalid body",
        issues: parsed.error.issues.map((i) => i.message),
      });
    }
    const body = parsed.data;

    // Resolve merchant for this phone
    const merchant = await repo.getMerchantByPhone(phone);
    const merchantId = merchant?.id ?? null;
    const ctx: RouterContext = { phone, merchantId };

    try {
      let outbound: OutboundMessage;
      if (body.voicePath !== undefined) {
        // Requirement 6.2: transcribe, then parse as free text.
        let buffer: Buffer;
        try {
          buffer = await readFile(body.voicePath);
        } catch {
          return reply.code(200).send(
            makeOutbound({
              bodyText: "😅 I no fit read that voice file. Try again or type am 👇",
              ...debugMenuList,
            }),
          );
        }
        if (merchantId === null) {
          return reply.code(200).send(
            makeOutbound({ bodyText: "Please type your answer 👤 (voice note no dey work for setup)" }),
          );
        }
        outbound =
          (await orchestrator.transcribeAudio(buffer, merchantId, phone)) ??
          debugFreeTextStub("(voice note)");
      } else if (body.imageBase64 !== undefined) {
        // Requirement 6.2: photo → product upsert preview card.
        if (merchantId === null) {
          return reply.code(200).send(
            makeOutbound({ bodyText: "Please type your answer 👤 (photo upload no dey work for setup)" }),
          );
        }
        outbound =
          (await orchestrator.parsePhoto(
            Buffer.from(body.imageBase64, "base64"),
            merchantId,
            phone,
          )) ?? debugFreeTextStub("(photo)");
      } else {
        outbound =
          body.buttonId !== undefined
            ? await router.handle({ kind: "button", id: body.buttonId }, ctx)
            : await router.handle({ kind: "text", text: body.text! }, ctx);
      }
      return reply.code(200).send(outbound);
    } catch (err) {
      request.log.error(err, "router handle failed");
      return reply.code(500).send({ error: "Router failure", message: String(err) });
    }
  });

  return app;
}

// ---------------------------------------------------------------------------
// Daily brief cron (Requirement 5.3) — main entry only, never in buildApp,
// so tests never spin timers.
// ---------------------------------------------------------------------------

export type BriefSender = (phone: string, text: string) => void | Promise<void>;

export const defaultBriefSender: BriefSender = (phone, text) => {
  // eslint-disable-next-line no-console
  console.log(`\n=== DAILY BRIEF (19:30 WAT) for ${phone} ===\n${text}\n==============================\n`);
};

/**
 * Sends the daily brief for a single merchant, only when active today.
 */
export async function sendDailyBriefIfActive(
  repo: StoreRepository,
  render: (dateStr?: string) => Promise<string> | string,
  send: (text: string) => void | Promise<void>,
  now: Date = new Date(),
): Promise<boolean> {
  const merchant = await repo.getMerchant();
  if (!merchant) return false;
  // Start of the WAT day (UTC+1) as a UTC ISO instant.
  const today = new Date(now.getTime() + 60 * 60 * 1000).toISOString().slice(0, 10);
  const sinceIso = new Date(`${today}T00:00:00+01:00`).toISOString();
  if (!(await repo.hasSessionActivitySince(merchant.phoneNumber, sinceIso))) return false;
  await send(await render());
  return true;
}

/**
 * Sends the daily brief to ALL merchants active today (Requirement 12.1).
 * Returns the count of briefs sent.
 */
export async function sendDailyBriefsForAllMerchants(
  repo: StoreRepository,
  send: BriefSender = defaultBriefSender,
  now: Date = new Date(),
  model?: OrchestratorModel,
): Promise<number> {
  const merchants = await repo.listMerchantsActiveToday();
  const creditService = createCreditService(repo);
  let sent = 0;
  for (const merchant of merchants) {
    const brief = createBriefService(repo, merchant.id);
    try {
      let text = await brief.renderIntelligent(undefined, model);
      // Append overdue credit with wa.me deep links (Feature 3/5)
      const openCredit = await repo.listOpenCredit(merchant.id);
      const today = new Date(now.getTime() + 60 * 60 * 1000).toISOString().slice(0, 10);
      const overdue = openCredit.filter((c) => c.dueDate < today);
      if (overdue.length > 0) {
        const lines = overdue.map((c) => {
          const waLink = creditService.generateWaLink(c);
          return `• ${c.debtorName}: ₦${c.amountNgn.toLocaleString("en-NG")} (due ${c.dueDate})${waLink ? ` — ${waLink}` : ""}`;
        });
        text += `\n\n💳 *Outstanding debts need attention:*\n${lines.join("\n")}`;
      }
      await send(merchant.phoneNumber, text);
      sent++;
    } catch (err) {
      console.error(`[cron] brief failed for ${merchant.phoneNumber}: ${err}`);
    }
  }
  return sent;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  loadConfigAndListen().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

async function loadConfigAndListen(): Promise<void> {
  // Load .env file if present (so tsx/node pick up vars without dotenv-cli)
  const { existsSync } = await import("node:fs");
  if (existsSync(".env")) {
    const { readFileSync } = await import("node:fs");
    for (const line of readFileSync(".env", "utf8").split("\n")) {
      const m = line.match(/^\s*([^#=\s][^=]*?)=(.*)$/);
      if (m && !(m[1] in process.env)) process.env[m[1].trim()] = m[2].trim();
    }
  }
  const config = loadConfig();
  const app = await buildApp(config);
  await app.listen({ port: config.port, host: "0.0.0.0" });
  app.log.info(`ntally listening on port ${config.port} (dbDriver=${config.dbDriver})`);

  // Model reference for the cron brief
  const cronModel: OrchestratorModel | undefined = config.geminiApiKey
    ? createRealModel(config.geminiApiKey, config.openRouterApiKey)
    : undefined;

  // Requirement 5.3: optional 19:30 WAT daily brief. Disable with TALLY_CRON=off.
  if (process.env.TALLY_CRON !== "off") {
    const { default: cron } = await import("node-cron");
    cron.schedule(
      "30 19 * * *",
      () => {
        sendDailyBriefsForAllMerchants(app.repo, async (phone, text) => {
          await app.whatsapp.sendText(phone, text);
        }, undefined, cronModel).catch((err) => app.log.error(err, "daily brief failed"));
      },
      { timezone: "Africa/Lagos", name: "daily-brief" },
    );
    app.log.info("Daily brief cron scheduled for 19:30 WAT (TALLY_CRON=off to disable)");
  }
}

