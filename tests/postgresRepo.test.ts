import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SupabasePostgresRepository } from "../src/db/postgresRepository.js";
import { defineRepositorySuite } from "./repoSuite.js";

/**
 * Postgres parity suite (Requirement 7.1) — the full shared repository
 * suite against the live Supabase project, in a dedicated throwaway
 * schema that is dropped afterwards.
 *
 * Gate: TEST_POSTGRES=1 plus DATABASE_URL. Without the gate the suite is
 * skipped so normal dev/CI runs (no network) stay green.
 */

const enabled = process.env.TEST_POSTGRES === "1" && Boolean(process.env.DATABASE_URL);

const schema = `ntally_test_${Math.random().toString(36).slice(2, 10)}`;
let repo: SupabasePostgresRepository;

function registerSuite(): void {
  beforeAll(async () => {
    repo = new SupabasePostgresRepository({
      connectionString: process.env.DATABASE_URL!,
      schema,
    });
    // Touch the repo once so the schema + DDL exist.
    await repo.getMerchant();
  });

  afterAll(async () => {
    await repo.dropAll();
    await repo.close();
  });

  /** Fresh empty repo per test: truncate every table in the schema. */
  const newRepo = async () => {
    await repo.truncateAll();
    return repo;
  };

  defineRepositorySuite("SupabasePostgresRepository", newRepo);
}

if (enabled) {
  describe("SupabasePostgresRepository", () => {
    registerSuite();

    it("runs inside the dedicated throwaway schema", async () => {
      const merchant = await repo.getMerchant();
      expect(merchant).not.toBeNull();
    });
  });
} else {
  describe.skip("SupabasePostgresRepository (set TEST_POSTGRES=1 and DATABASE_URL to enable)", () => {
    registerSuite();
  });
}
