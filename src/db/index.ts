import type { Config } from "../config.js";
import { SqliteRepository, type StoreRepository } from "./repository.js";
import { SupabasePostgresRepository } from "./postgresRepository.js";

export interface StoreHandle {
  repo: StoreRepository;
  close(): Promise<void>;
}

/**
 * Build the store from config (Requirement 7.1 dual-mode):
 * - DB_DRIVER=sqlite   → local SQLite file (default).
 * - DB_DRIVER=supabase → Supabase Postgres over the session pooler.
 *
 * No auto-seed on boot (Requirement 7.4): merchants are created during
 * the onboarding flow, not at startup.
 */
export async function createStore(config: Config): Promise<StoreHandle> {
  if (config.dbDriver === "supabase") {
    if (!config.databaseUrl) throw new Error("DATABASE_URL is required when DB_DRIVER=supabase");
    const repo = new SupabasePostgresRepository({
      connectionString: config.databaseUrl,
      schema: process.env.DATABASE_SCHEMA || "public",
    });
    return {
      repo,
      close: () => repo.close(),
    };
  }
  const repo = new SqliteRepository(config.databasePath || "./ntally.db");
  return {
    repo,
    close: async () => {
      repo.close();
    },
  };
}

/** Wrap an externally-provided repository (tests / DI). Caller owns the repo's lifecycle. */
export async function createStoreFromRepo(repo: StoreRepository): Promise<StoreHandle> {
  return {
    repo,
    close: async () => {
      /* caller owns the injected repository */
    },
  };
}

export { seedIfEmpty, seedStarterCatalogue } from "./seed.js";
export type { SeedSummary } from "./seed.js";
export type { StoreRepository } from "./repository.js";
