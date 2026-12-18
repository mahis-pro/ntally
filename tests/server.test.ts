import { describe, expect, it } from "vitest";
import { buildApp } from "../src/index.js";
import { loadConfig } from "../src/config.js";
import { SqliteRepository } from "../src/db/repository.js";

const config = loadConfig({ ...process.env, MERCHANT_PHONE: "+2348000000001" });
const PHONE = "+2348000000001";

describe("GET /health", () => {
  it("returns 200 with status ok", async () => {
    const repo = new SqliteRepository(":memory:");
    const app = await buildApp(config, { repo, seedRepo: true, merchantPhone: PHONE });
    const res = await app.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "ok" });
    await app.close();
    repo.close();
  });

  it("decorates the app with a seeded repository", async () => {
    const repo = new SqliteRepository(":memory:");
    const app = await buildApp(config, { repo, seedRepo: true, merchantPhone: PHONE });
    const merchant = await app.repo.getMerchant();
    expect(merchant?.name).toBe("Aunty Fatima");
    expect(await app.repo.listProducts(merchant!.id)).toHaveLength(15);
    await app.close();
    repo.close();
  });
});
