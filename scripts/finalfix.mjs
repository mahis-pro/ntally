import { readFileSync, writeFileSync } from "fs";
const f = "src/router/actionRouter.ts";
let t = readFileSync(f, "utf8");

// Find and fix all remaining literal \n (the two-char sequence backslash+n)
// that are NOT inside a string literal (i.e., not preceded by a non-closing quote)
// Simple heuristic: \n followed by anything that is NOT preceded by a " or '
// We will scan token by token

let result = "";
let i = 0;
let inString = false;
let stringChar = "";

while (i < t.length) {
  if (!inString && (t[i] === '"' || t[i] === "'") && t[i-1] !== "\\") {
    inString = true; stringChar = t[i];
    result += t[i]; i++; continue;
  }
  if (inString && t[i] === stringChar && t[i-1] !== "\\") {
    inString = false;
    result += t[i]; i++; continue;
  }
  // Check for literal \n (backslash + n) outside string
  if (!inString && t[i] === "\\" && t[i+1] === "n") {
    result += "\n"; i += 2; continue;
  }
  result += t[i]; i++;
}

writeFileSync(f, result, "utf8");
console.log("done, len=" + result.length);