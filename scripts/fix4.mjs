import { readFileSync, writeFileSync } from "fs";
const f = "src/router/actionRouter.ts";
let t = readFileSync(f, "utf8");
// Fix the one remaining literal newline inside a string literal (line 489)
const bad = "\"💵 Which item did customer buy? Tap from the list below 👇\n(Or type manually: *2 RICE-PAINT*)\"";
const good = "\"💵 Which item did customer buy? Tap from the list below 👇\\n(Or type manually: *2 RICE-PAINT*)\"";
t = t.split(bad).join(good);
writeFileSync(f, t, "utf8");
console.log("fixed");