import { describe, expect, it } from "vitest";
import { SqliteRepository } from "../src/db/repository.js";
import { defineRepositorySuite } from "./repoSuite.js";

/**
 * The full parity suite runs against in-memory SQLite (always — no
 * network needed). The same suite runs against the live Supabase
 * Postgres project in tests/postgresRepo.test.ts (TEST_POSTGRES=1).
 */

defineRepositorySuite("SqliteRepository", async () => new SqliteRepository(":memory:"));

describe("SqliteRepository — file-backed store", () => {
  it("persists across instances via the database file path", async () => {
    const path = `./.tmp-repo-${process.pid}-${Date.now()}.db`;
    {
      const repo = new SqliteRepository(path);
      await repo.ensureMerchant({
        name: "Aunty Fatima",
        shopName: "Fatima Foodstuff & Provisions",
        location: "Oja Oba Market, Ilorin",
        phoneNumber: "+2348012345678",
        closingTime: "19:30",
      });
      repo.close();
    }
    {
      const repo2 = new SqliteRepository(path);
      const merchant = await repo2.getMerchant();
      expect(merchant).not.toBeNull();
      expect(merchant!.name).toBe("Aunty Fatima");
      repo2.close();
    }
  });
});
