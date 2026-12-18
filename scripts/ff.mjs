import { readFileSync, writeFileSync } from "fs";
const f = "src/router/actionRouter.ts";
let t = readFileSync(f, "utf8");
// Replace lines that are ONLY "\n" (the literal two chars) with an empty line
// These are top-level code gaps that got corrupted
let count = 0;
t = t.replace(/^\\n$/gm, (m) => { count++; return ""; });
// Also replace \n that appears at start of a line followed by identifier chars
t = t.replace(/^\\n([a-zA-Z\/\*])/gm, (m, c) => { count++; return "\n" + c; });
console.log("fixed", count);
writeFileSync(f, t, "utf8");