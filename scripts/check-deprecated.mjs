#!/usr/bin/env node
// Fails when a package-lock.json pins a package that npm has flagged as deprecated (the packages
// behind `npm warn deprecated` during `npm ci`). Reads the lockfiles only: no install, no network.
//
//   node scripts/check-deprecated.mjs [lockfile ...]     (default: package-lock.json site/package-lock.json)
//
// Deliberately accepted entries go in scripts/deprecated-allowlist.json as { "name@version": "reason" }.
//
// npm records `deprecated` when it resolves a package, so this flags deprecated packages a change
// introduces. A version deprecated after it was locked shows up the next time the lockfile is
// regenerated, which the scheduled Updates workflow does.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const lockfiles = process.argv.length > 2 ? process.argv.slice(2) : ["package-lock.json", "site/package-lock.json"];
const allowlist = JSON.parse(readFileSync(join(here, "deprecated-allowlist.json"), "utf8"));

const used = new Set();
const offenders = [];

for (const file of lockfiles) {
  const lock = JSON.parse(readFileSync(file.startsWith("/") ? file : join(root, file), "utf8"));
  for (const [path, pkg] of Object.entries(lock.packages ?? {})) {
    if (!path || !pkg.deprecated) continue;
    const name = path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length);
    const id = `${name}@${pkg.version}`;
    if (id in allowlist) {
      used.add(id);
      continue;
    }
    const where = [pkg.dev && "dev", pkg.optional && "optional"].filter(Boolean).join(", ") || "prod";
    offenders.push({ file, id, where, reason: String(pkg.deprecated).split("\n")[0].slice(0, 160) });
  }
}

for (const id of Object.keys(allowlist)) {
  if (!used.has(id)) console.warn(`::warning::${id} is in the deprecated allowlist but no lockfile pins it any more; remove it.`);
}

if (offenders.length === 0) {
  console.log(`No deprecated packages in ${lockfiles.join(", ")}.`);
} else {
  console.error(`${offenders.length} deprecated package(s) are pinned:\n`);
  for (const o of offenders) console.error(`  ${o.id} (${o.where}, ${o.file})\n    ${o.reason}`);
  console.error("\nReplace or upgrade them, or, if you accept the risk, add them to scripts/deprecated-allowlist.json with a reason.");
  process.exit(1);
}
