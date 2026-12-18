import { readFileSync, writeFileSync } from "fs";
const f = "src/router/actionRouter.ts";
let t = readFileSync(f, "utf8");
const bad = "\"AI assistant no dey available right now 🤖\nUse the guided buttons below 👇\"";
const good = "\"AI assistant no dey available right now 🤖\\nUse the guided buttons below 👇\"";
t = t.split(bad).join(good);
writeFileSync(f, t, "utf8");
console.log("fixed");