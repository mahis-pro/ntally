import { readFileSync, writeFileSync } from "fs";
const f = "src/router/actionRouter.ts";
let t = readFileSync(f, "utf8");
// Fix all literal newlines inside string literals
// Pattern: "...\n..." where the newline is literal not escaped
let fixed = 0;
t = t.replace(/"([^"]*)\n([^"]*)"/g, (match, before, after) => {
  fixed++;
  return '"' + before + '\\n' + after + '"';
});
console.log("fixed:", fixed, "occurrences");
writeFileSync(f, t, "utf8");