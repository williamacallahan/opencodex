/** Fill missing base-dictionary keys from English without overwriting shared translations. */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { en } from "../src/i18n/en.ts";
import { LOCALES } from "../src/i18n/shared.ts";

for (const { code } of LOCALES) {
  if (code === "en") continue;
  const source = new URL(`../src/i18n/${code}.ts`, import.meta.url);
  const baseCatalog = (await import(source.href))[code.replaceAll("-", "")];
  if (!baseCatalog || typeof baseCatalog !== "object") throw new Error(`${code}: missing base dictionary`);
  const missing = Object.entries(en).filter(([key]) => !Object.hasOwn(baseCatalog, key));
  const path = fileURLToPath(source);
  if (missing.length === 0) {
    console.log(`${code}: up to date`);
    continue;
  }
  let text = readFileSync(path, "utf8");
  const block = missing
    .map(([key, value]) => `  "${key}": ${JSON.stringify(value)},`)
    .join("\n");

  if (text.includes("} as const;")) {
    text = text.replace(/\n\} as const;/, `\n${block}\n} as const;`);
  } else if (/\n\};\s*\n/.test(text) || /\n\};\s*$/.test(text)) {
    text = text.replace(/\n\};\s*(?=\n|$)/, `\n${block}\n};\n`);
  } else {
    throw new Error(`${path}: missing closing brace for locale object`);
  }

  writeFileSync(path, text);
  console.log(`${code}: added ${missing.length} keys`);
}
