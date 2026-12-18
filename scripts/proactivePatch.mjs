import { readFileSync, writeFileSync } from "fs";
const f = "src/adapters/webhook.ts";
let t = readFileSync(f, "utf8");

const old = `    try {
      await adapter.send(phone, finalOutbound);
    } catch (err) {
      log.error(err, \`outbound send failed for \${id}\`);`;

const neo = `    try {
      await adapter.send(phone, finalOutbound);
    } catch (err) {
      log.error(err, \`outbound send failed for \${id}\`);

    // Feature 4: Proactive low-stock push — send a SEPARATE follow-up if
    // the sale confirmation mentions a low-stock alert. This ensures the
    // merchant sees the restock notice even if they scroll past the sale card.
    if (finalOutbound.bodyText?.includes("Low stock") && adapter.sendText) {
      const alertStart = finalOutbound.bodyText.indexOf("Low stock");
      const alertText = finalOutbound.bodyText.slice(alertStart);
      try {
        await adapter.sendText(phone, "🔔 Restock reminder:\n" + alertText);
      } catch { /* ignore push failures */ }
    }`;

// If the old pattern is found, replace it
if (t.includes(old)) {
  t = t.replace(old, neo);
  writeFileSync(f, t, "utf8");
  console.log("patched");
} else {
  console.log("pattern not found, checking context...");
  // find the send call and show context
  const idx = t.indexOf("await adapter.send(phone, finalOutbound)");
  console.log("found at idx:", idx);
  console.log(t.slice(Math.max(0, idx - 50), idx + 200));
}