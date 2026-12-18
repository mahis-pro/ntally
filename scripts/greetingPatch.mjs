import { readFileSync, writeFileSync } from "fs";
const f = "src/router/actionRouter.ts";
let t = readFileSync(f, "utf8");

const oldDefault = `            default:
        // IDLE: free text goes to the LLM hook (or deterministic fallback).
        return onFreeText(text, s);`;

const newDefault = `            default: {
        // Greeting interceptor: hi/hello/hey etc. -> welcome back or menu (no LLM needed)
        const greetings = /^(hi|hello|hey|howdy|hola|good morning|good afternoon|good evening|good day|how far|wetin|oya|yo|sup|hiya|start|menu|help|home|start over)[\s!?.]*$/i;
        if (greetings.test(text.trim())) {
          return home(phone);
        }
        // IDLE: free text goes to the LLM hook (or deterministic fallback).
        return onFreeText(text, s);
      }`;

t = t.replace(oldDefault, newDefault);
writeFileSync(f, t, "utf8");
console.log("done");