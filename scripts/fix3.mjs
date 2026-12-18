import { readFileSync, writeFileSync } from "fs";
const f = "src/router/actionRouter.ts";
let t = readFileSync(f, "utf8");
// Replace ALL remaining literal \n (backslash-n) that appear outside of string literals
// These come from the over-aggressive patch6. We need to restore them to real newlines.
// Strategy: replace \n followed by whitespace when NOT between double quotes
let count = 0;
// Simple approach: replace \n that is preceded by whitespace, &&, ||, (, { etc.
t = t.replace(/\\n(\s)/g, (m, ws) => { count++; return "\n" + ws; });
// Also handle \n at start of lines
t = t.replace(/\\n$/gm, (m) => { count++; return "\n"; });
console.log("fixed", count, "occurrences");
writeFileSync(f, t, "utf8");