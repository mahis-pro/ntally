import { readFileSync, writeFileSync } from "fs";
const f = "src/router/actionRouter.ts";
let t = readFileSync(f, "utf8");
// Fix all broken "...\n..." string literals by replacing literal newlines inside strings
// Find the exact broken pattern and fix it
const broken = '"Items so far: " + names + "\nAdd another item or confirm?"';
const fixed = '"Items so far: " + names + "\\nAdd another item or confirm?"';
const count = (t.split(broken).length - 1);
t = t.split(broken).join(fixed);
console.log("fixed occurrences:", count);
writeFileSync(f, t, "utf8");