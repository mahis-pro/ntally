/**
 * Interactive terminal harness for the deterministic router.
 * Simulates the merchant's WhatsApp session in the console.
 *
 * Usage: npm run chat
 *   - `@<ACTION_ID>` is treated as a button tap (e.g. @MENU_HOME, @DUE:TOMORROW)
 *   - anything else is free text
 *   - empty line or `exit` quits
 *
 * Uses a dedicated ./chat.db (sqlite) or the configured DATABASE_URL
 * (supabase) so sessions persist between runs.
 */
import * as readline from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { loadConfig } from "../src/config.js";
import { createStore } from "../src/db/index.js";
import { createRouter } from "../src/router/actionRouter.js";
import type { OutboundMessage } from "../src/types.js";

async function main(): Promise<void> {
  const config = loadConfig({
    ...process.env,
    MERCHANT_PHONE: process.env.MERCHANT_PHONE || "+2348012345678",
    DATABASE_PATH: process.env.DATABASE_PATH || "./chat.db",
  });

  const store = await createStore(config);
  const router = createRouter({ repo: store.repo });

  /** Render an OutboundMessage as a WhatsApp-ish card. */
  function render(m: OutboundMessage): string {
    const lines = ["┌────────────────────────────────────", m.bodyText];
    if (m.buttons?.length) {
      for (const b of m.buttons) lines.push(`  (${b.id}) ${b.title}`);
    }
    if (m.listSections?.length) {
      lines.push(`  [${m.listButtonLabel}]`);
      for (const s of m.listSections) {
        lines.push(`  — ${s.title}`);
        for (const r of s.rows) {
          lines.push(`    (${r.id}) ${r.title} — ${r.description ?? ""}`);
        }
      }
    }
    lines.push("└────────────────────────────────────");
    return lines.join("\n");
  }

  const merchant = (await store.repo.getMerchant())!;
  console.log(`\n🟢 ntally chat — ${merchant.name} (${merchant.phoneNumber}) [driver: ${config.dbDriver}]`);
  if (store.seed.seeded) {
    console.log(
      `First boot: seeded ${store.seed.products} products, ${store.seed.creditEntries} credit entries.`,
    );
  } else {
    console.log("Resuming existing store data.");
  }
  console.log("Type @MENU_HOME to start, `exit` or empty line to quit.\n");

  const rl = readline.createInterface({ input: stdin, output: stdout });

  process.stdout.write("you > ");
  try {
    for await (const raw of rl) {
      const line = raw.trim();
      if (!line || line.toLowerCase() === "exit") break;

      const input = line.startsWith("@")
        ? { kind: "button" as const, id: line.slice(1) }
        : { kind: "text" as const, text: line };

      const reply = await router.handle(input);
      console.log("\nbot >");
      console.log(render(reply));
      process.stdout.write("\nyou > ");
    }
    console.log("👋 O daaro! Session saved.\n");
  } finally {
    rl.close();
    await store.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
