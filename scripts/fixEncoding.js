// Repairs mojibake produced when UTF-8 bytes were decoded as Windows-1252
// (and re-encoded, possibly more than once). Example: "â‚¦" -> "₦".
// Usage: node scripts/fixEncoding.js [files...]
// With no arguments it repairs every *.ts file under tests/.
import fs from "node:fs";
import path from "node:path";
import { TextDecoder } from "node:util";

// Reverse Windows-1252 map: char -> byte, for the non-ASCII slots 0x80-0x9F.
const CP1252_HIGH = new Map([
  [0x20ac, 0x80], [0x201a, 0x82], [0x0192, 0x83], [0x201e, 0x84],
  [0x2026, 0x85], [0x2020, 0x86], [0x2021, 0x87], [0x02c6, 0x88],
  [0x2030, 0x89], [0x0160, 0x8a], [0x2039, 0x8b], [0x0152, 0x8c],
  [0x017d, 0x8e], [0x2018, 0x91], [0x2019, 0x92], [0x201c, 0x93],
  [0x201d, 0x94], [0x2022, 0x95], [0x2013, 0x96], [0x2014, 0x97],
  [0x02dc, 0x98], [0x2122, 0x99], [0x0161, 0x9a], [0x203a, 0x9b],
  [0x0153, 0x9c], [0x017e, 0x9e], [0x0178, 0x9f],
]);

function byteFor(ch) {
  const c = ch.codePointAt(0);
  if (CP1252_HIGH.has(c)) return CP1252_HIGH.get(c);
  if (c >= 0xa0 && c <= 0xff) return c; // latin-1 range maps 1:1
  if (c >= 0x80 && c <= 0x9f) return c; // raw C1 bytes that survived verbatim
  return -1;
}

const runRe =
  /[\u0080-\u00ff\u0152\u0153\u0160\u0161\u0178\u017d\u017e\u0192\u02c6\u02dc\u2013\u2014\u2018\u2019\u201a\u201c\u201d\u201e\u2020\u2021\u2022\u2026\u2030\u2039\u203a\u20ac\u2122]+/gu;

const decoder = new TextDecoder("utf-8", { fatal: true });

function repairOnce(text) {
  let out = "";
  let last = 0;
  let changed = false;
  for (const m of text.matchAll(runRe)) {
    const run = m[0];
    if (run.length < 2) continue;
    const bytes = [];
    let ok = true;
    for (const ch of run) {
      const b = byteFor(ch);
      if (b < 0) { ok = false; break; }
      bytes.push(b);
    }
    if (!ok) continue;
    let decoded;
    try {
      decoded = decoder.decode(Uint8Array.from(bytes));
    } catch {
      continue; // not a valid UTF-8 byte sequence; leave untouched
    }
    // Reject decodes that still contain C1 controls or lone mojibake bytes.
    if (/[\u0080-\u009f]/.test(decoded)) continue;
    out += text.slice(last, m.index) + decoded;
    last = m.index + run.length;
    changed = true;
  }
  out += text.slice(last);
  return changed ? out : null;
}

function repair(text) {
  let current = text;
  for (let i = 0; i < 4; i++) {
    const next = repairOnce(current);
    if (next === null) break;
    current = next;
  }
  return current;
}

const args = process.argv.slice(2);
const targets =
  args.length > 0
    ? args
    : fs
        .readdirSync("tests")
        .filter((f) => f.endsWith(".ts"))
        .map((f) => path.join("tests", f));

for (const file of targets) {
  const raw = fs.readFileSync(file, "utf8");
  const fixed = repair(raw);
  if (fixed !== raw) {
    fs.writeFileSync(file, fixed, "utf8");
    console.log(`FIXED: ${file}`);
  } else {
    console.log(`ok: ${file}`);
  }
}
