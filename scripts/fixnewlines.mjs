import { readFileSync, writeFileSync } from "fs";
const f = "src/router/actionRouter.ts";
let t = readFileSync(f, "utf8");
// Only fix the escaped literal \n inside code (not in strings)
// The patch6 converted \n newlines (actual chars) in source to escaped \\n
// but also converted \n that were part of real code blocks (like \n in template lines)
// Reverse: convert \\n back to real newlines EXCEPT inside string literals
// Actually simpler: just fix the two known bad patterns
t = t.replace(
  '    if (input.kind === "button") return onButton(phone, merchantId, input.id);\\n    if (input.kind === "text" && input.text != null) return onText(phone, merchantId, input.text.trim());',
  '    if (input.kind === "button") return onButton(phone, merchantId, input.id);\n    if (input.kind === "text" && input.text != null) return onText(phone, merchantId, input.text.trim());'
);
// General fix: \\n inside code lines (not inside string literals) should be real newlines
// Find pattern: "; \n    " which got corrupted to ";\\n    "
let count = 0;
t = t.replace(/;\\n(\s+)/g, (m, ws) => { count++; return ";\n" + ws; });
t = t.replace(/\{\\n(\s+)/g, (m, ws) => { count++; return "{\n" + ws; });
t = t.replace(/\}\\n(\s+)/g, (m, ws) => { count++; return "}\n" + ws; });
console.log("reverted", count, "code newlines");
writeFileSync(f, t, "utf8");