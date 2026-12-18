import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    // The Supabase Postgres parity suite runs over the WAN pooler; a
    // full seed (15 product upserts) legitimately takes seconds.
    testTimeout: 120_000,
    hookTimeout: 240_000,
  },
});
