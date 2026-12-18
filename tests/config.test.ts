import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

const baseEnv = {
  MERCHANT_PHONE: "+2348000000001",
};

describe("loadConfig", () => {
  it("parses a valid minimal env with defaults", () => {
    const cfg = loadConfig({ ...baseEnv });
    expect(cfg.dbDriver).toBe("sqlite");
    expect(cfg.port).toBe(3000);
    expect(cfg.whatsappEnabled).toBe(false);
    expect(cfg.merchantPhone).toBe("+2348000000001");
    expect(cfg.adminPhone).toBe("+2348000000001");
  });

  it("boots without MERCHANT_PHONE (multi-tenant — no longer required)", () => {
    const cfg = loadConfig({ DB_DRIVER: "sqlite" });
    expect(cfg.dbDriver).toBe("sqlite");
    expect(cfg.merchantPhone).toBe("");
    expect(cfg.adminPhone).toBeUndefined();
  });

  it("accepts ADMIN_PHONE as the new canonical name", () => {
    const cfg = loadConfig({ ADMIN_PHONE: "+2340000000099" });
    expect(cfg.adminPhone).toBe("+2340000000099");
    expect(cfg.merchantPhone).toBe("+2340000000099");
  });

  it("throws when DB_DRIVER=supabase without DATABASE_URL", () => {
    expect(() =>
      loadConfig({ ...baseEnv, DB_DRIVER: "supabase" }),
    ).toThrow(/DATABASE_URL/);
  });

  it("accepts supabase driver with DATABASE_URL", () => {
    const cfg = loadConfig({
      ...baseEnv,
      DB_DRIVER: "supabase",
      DATABASE_URL: "postgres://user:pass@host:5432/db",
    });
    expect(cfg.dbDriver).toBe("supabase");
    expect(cfg.databaseUrl).toBe("postgres://user:pass@host:5432/db");
  });

  it("throws when WHATSAPP_ENABLED=true lacks WhatsApp vars", () => {
    expect(() =>
      loadConfig({ ...baseEnv, WHATSAPP_ENABLED: "true" }),
    ).toThrow(/WHATSAPP_TOKEN/);
  });

  it("accepts WHATSAPP_ENABLED=true with all WhatsApp vars", () => {
    const cfg = loadConfig({
      ...baseEnv,
      WHATSAPP_ENABLED: "true",
      WHATSAPP_TOKEN: "tok",
      WHATSAPP_PHONE_ID: "123",
      VERIFY_TOKEN: "verify",
    });
    expect(cfg.whatsappEnabled).toBe(true);
  });
});
