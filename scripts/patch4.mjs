import { readFileSync, writeFileSync } from "fs";
const f = "src/router/actionRouter.ts";
let t = readFileSync(f, "utf8");
// Fix broken multiline string literals (newline inside "..." -> \n)
t = t.replace(/("Items so far: " \+ names \+ "\n)Add another item or confirm\?"/, '"Items so far: " + names + "\\nAdd another item or confirm?"');
t = t.replace(/("How many \*" \+ p\.name \+ \*.*?\n.*?\*)/s, (m) => m.replace(/\n/, "\\n"));
writeFileSync(f, t, "utf8");
console.log("patch4 done");