#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { makePostingRule } from "./make-posting-rule.js";

const usage = [
  "finzo make:posting-rule <name>",
  "finzo migrate",
  "finzo post <tenant> <principal> <book> <request-key> <journal.json>",
  "finzo book:init <tenant> <admin-principal> <book> <currency> <minor-scale>",
].join("\n");

function runPsql(args, env = process.env) {
  const result = spawnSync("psql", ["-X", "-v", "ON_ERROR_STOP=1", ...args], { stdio: "inherit", env });
  if (result.error) console.error("Could not launch psql:", result.error.message);
  process.exitCode = result.status ?? 1;
}

const [command, ...args] = process.argv.slice(2);
if (command === "make:posting-rule" && args.length === 1) {
  try { makePostingRule(args[0]); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
} else if (command === "migrate") {
  const dir = new URL("../migrations/", import.meta.url);
  const scripts = readdirSync(dir).filter(name => /^\d{3}-.+\.sql$/.test(name)).sort();
  runPsql(["-v", "book_owners=" + (process.env.FINZO_BOOK_OWNERS ?? "{}"),
    ...scripts.flatMap(name => ["-f", fileURLToPath(new URL(name, dir))])]);
} else if (command === "post" && args.length === 5 && args.every(arg => arg.trim())) {
  const [tenant, principal, book, key, file] = args;
  try {
    const journal = JSON.parse(readFileSync(file, "utf8"));
    runPsql(["-v", "tenant=" + tenant, "-v", "principal=" + principal, "-v", "book=" + book,
      "-v", "request_key=" + key, "-f", fileURLToPath(new URL("./post.sql", import.meta.url))],
      { ...process.env, FINZO_POST_BODY: JSON.stringify({ ...journal, actor: principal }) });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
} else if (command === "book:init" && args.length === 5 && args.every(arg => arg.trim())
    && /^[A-Z]{3}$/.test(args[3]) && /^[0-6]$/.test(args[4])) {
  const names = ["tenant", "principal", "book", "currency", "scale"];
  runPsql([...names.flatMap((name, i) => ["-v", name + "=" + args[i]]),
    "-f", fileURLToPath(new URL("./init-book.sql", import.meta.url))]);
} else {
  console.log(usage);
  if (command && command !== "--help") process.exitCode = 1;
}

