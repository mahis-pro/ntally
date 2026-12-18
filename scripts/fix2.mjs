import { readFileSync, writeFileSync } from "fs";
const f = "src/router/actionRouter.ts";
let t = readFileSync(f, "utf8");
// Fix remaining literal \n that should be real newlines (ones not inside string quotes)
// Pattern: a line ending with } or ) followed by \n then whitespace
t = t.replace(/\}\n(\s+)if /g, "}\n$1if ");
// Fix the specific remaining \\n
while (t.includes("\\n    if (input.kind")) {
  t = t.replace("\\n    if (input.kind", "\n    if (input.kind");
}
writeFileSync(f, t, "utf8");
console.log("done");