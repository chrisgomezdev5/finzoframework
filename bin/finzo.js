#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const usage = [
  "finzo migrate",
  "finzo book:init <tenant> <admin-principal> <book> <currency> <minor-scale>",
].join("\n");

function runPsql(args) {
  const result = spawnSync("psql", ["-X", "-v", "ON_ERROR_STOP=1", ...args], { stdio: "inherit" });
  if (result.error) console.error("Could not launch psql:", result.error.message);
  process.exitCode = result.status ?? 1;
}

const [command, ...args] = process.argv.slice(2);
if (command === "migrate") {
  const dir = new URL("../migrations/", import.meta.url);
  const scripts = readdirSync(dir).filter(name => /^\d{3}-.+\.sql$/.test(name)).sort();
  runPsql(["-v", "book_owners=" + (process.env.FINZO_BOOK_OWNERS ?? "{}"),
    ...scripts.flatMap(name => ["-f", fileURLToPath(new URL(name, dir))])]);
} else if (command === "book:init" && args.length === 5 && args.every(arg => arg.trim())
    && /^[A-Z]{3}$/.test(args[3]) && /^[0-6]$/.test(args[4])) {
  const names = ["tenant", "principal", "book", "currency", "scale"];
  runPsql([...names.flatMap((name, i) => ["-v", name + "=" + args[i]]),
    "-f", fileURLToPath(new URL("./init-book.sql", import.meta.url))]);
} else {
  console.log(usage);
  if (command && command !== "--help") process.exitCode = 1;
}
