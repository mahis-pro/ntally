import { z } from "zod";

const envSchema = z.object({
  DB_DRIVER: z.enum(["sqlite", "supabase"]).default("sqlite"),
  DATABASE_URL: z.string().optional(),
  DATABASE_PATH: z.string().optional(),
  GEMINI_API_KEY: z.string().optional(), AGENTROUTER_API_KEY: z.string().optional(), OPENROUTER_API_KEY: z.string().optional(),
  WHATSAPP_TOKEN: z.string().optional(),
  WHATSAPP_PHONE_ID: z.string().optional(),
  VERIFY_TOKEN: z.string().optional(),
  WHATSAPP_APP_SECRET: z.string().optional(),
  /**
   * MERCHANT_PHONE is now optional (multi-tenant: any sender can onboard).
   * Kept for backward-compat and as ADMIN_PHONE alias.
   */
  MERCHANT_PHONE: z.string().optional(),
  ADMIN_PHONE: z.string().optional(),
  WHATSAPP_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === "true"),
  PORT: z.coerce.number().int().positive().default(3000),
});

export type Config = {
  dbDriver: "sqlite" | "supabase";
  databaseUrl?: string;
  databasePath?: string;
  geminiApiKey?: string; agentRouterApiKey?: string; openRouterApiKey?: string;
  whatsappToken?: string;
  whatsappPhoneId?: string;
  verifyToken?: string;
  whatsappAppSecret?: string;
  /**
   * Optional admin phone (formerly MERCHANT_PHONE).
   * Not used for routing â€” kept for cron brief delivery and future admin use.
   */
  adminPhone?: string;
  /**
   * @deprecated Use adminPhone. Kept for backward-compat.
   */
  merchantPhone: string;
  whatsappEnabled: boolean;
  port: number;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = envSchema.safeParse(env);

  if (!parsed.success) {
    const missing = parsed.error.issues.map((i) => i.path.join("."));
    throw new Error(
      `Invalid environment configuration. Problem vars: ${missing.join(", ")}`,
    );
  }

  const e = parsed.data;
  const errors: string[] = [];

  // MERCHANT_PHONE is now optional (multi-tenant). We still require it for
  // backward-compat tests that pass it explicitly, but we don't throw when
  // it's absent (fall back to empty string â€” only used as adminPhone).
  const adminPhone = e.ADMIN_PHONE ?? e.MERCHANT_PHONE;

  if (e.DB_DRIVER === "supabase" && !e.DATABASE_URL)
    errors.push("DATABASE_URL (required when DB_DRIVER=supabase)");
  if (e.WHATSAPP_ENABLED) {
    for (const v of ["WHATSAPP_TOKEN", "WHATSAPP_PHONE_ID", "VERIFY_TOKEN"]) {
      if (!e[v as "WHATSAPP_TOKEN"]) errors.push(`${v} (required when WHATSAPP_ENABLED=true)`);
    }
  }

  if (errors.length > 0) {
    throw new Error(
      `Missing required environment variables: ${errors.join(", ")}`,
    );
  }

  if (e.WHATSAPP_ENABLED && !e.WHATSAPP_APP_SECRET) {
    // Requirement 7.3: signature verification needs the app secret. Without
    // it the webhook accepts unsigned deliveries (dev only) â€” warn loudly.
    // eslint-disable-next-line no-console
    console.warn(
      "[config] WHATSAPP_APP_SECRET is not set â€” webhook signature verification is DISABLED. Set it before going live.",
    );
  }

  return {
    dbDriver: e.DB_DRIVER,
    databaseUrl: e.DATABASE_URL,
    databasePath: e.DATABASE_PATH,
    geminiApiKey: e.GEMINI_API_KEY, agentRouterApiKey: e.AGENTROUTER_API_KEY, openRouterApiKey: e.OPENROUTER_API_KEY,
    whatsappToken: e.WHATSAPP_TOKEN,
    whatsappPhoneId: e.WHATSAPP_PHONE_ID,
    verifyToken: e.VERIFY_TOKEN,
    whatsappAppSecret: e.WHATSAPP_APP_SECRET,
    adminPhone,
    merchantPhone: adminPhone ?? "",
    whatsappEnabled: e.WHATSAPP_ENABLED,
    port: e.PORT,
  };
}
