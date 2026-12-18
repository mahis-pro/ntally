/**
 * scripts/migrate.ts — run with: npx tsx scripts/migrate.ts
 *
 * Additive schema migration for the live Postgres/Supabase database.
 * ESM (type:module) — imports only, no require().
 *
 * - Loads .env manually with node:fs when present (no dotenv dependency).
 * - Reads DATABASE_URL from process.env.
 * - Applies idempotent ALTER TABLE ... ADD COLUMN IF NOT EXISTS statements:
 *     1. merchants.default_reorder_threshold INTEGER NOT NULL DEFAULT 5
 *     2. credit_ledger.debtor_phone TEXT
 *     3. credit_ledger.merchant_id INTEGER REFERENCES merchants(id) (legacy fix)
 * - Prints success/failure per statement.
 */

import { existsSync, readFileSync } from "node:fs";
import pg from "pg";

function loadDotEnv(path = ".env"): void {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const m = line.match(/^\s*([^#=\s][^=]*?)=(.*)$/);
    if (m && process.env[m[1].trim()] === undefined) {
      process.env[m[1].trim()] = m[2].trim();
    }
  }
}

interface Migration {
  name: string;
  sql: string;
}

const MIGRATIONS: Migration[] = [
  {
    name: "merchants.default_reorder_threshold",
    sql: "ALTER TABLE merchants ADD COLUMN IF NOT EXISTS default_reorder_threshold INTEGER NOT NULL DEFAULT 5",
  },
  {
    name: "credit_ledger.debtor_phone",
    sql: "ALTER TABLE credit_ledger ADD COLUMN IF NOT EXISTS debtor_phone TEXT",
  },
  {
    name: "credit_ledger.merchant_id",
    sql: "ALTER TABLE credit_ledger ADD COLUMN IF NOT EXISTS merchant_id INTEGER REFERENCES merchants(id)",
  },
];

async function main(): Promise<void> {
  loadDotEnv();

  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    console.error("❌ DATABASE_URL is not set — nothing to migrate.");
    process.exit(1);
  }

  const pool = new pg.Pool({ connectionString, max: 1 });

  try {
    console.log("Running migrations against:", connectionString.replace(/:[^:@]+@/, ":***@"));

    let failed = 0;
    for (const migration of MIGRATIONS) {
      try {
        await pool.query(migration.sql);
        console.log(`✅ Applied ${migration.name}`);
      } catch (err) {
        failed++;
        console.error(`❌ Failed ${migration.name}: ${err instanceof Error ? err.message : err}`);
      }
    }

    if (failed > 0) {
      console.error(`\n${failed} migration(s) failed.`);
      process.exitCode = 1;
    } else {
      console.log("\nAll migrations complete 🎉");
    }
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error("Migration failed:", err);
  process.exit(1);
});
