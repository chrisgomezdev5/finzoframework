#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const command = process.argv[2];
if (command === "migrate") {
  const file = fileURLToPath(new URL("../migrations/001-ledger.sql", import.meta.url));
  const ownership = fileURLToPath(new URL("../migrations/002-ownership.sql", import.meta.url));
  const calendar = fileURLToPath(new URL("../migrations/003-fiscal-calendar.sql", import.meta.url));
  const chart = fileURLToPath(new URL("../migrations/004-chart.sql", import.meta.url));
  const result = spawnSync("psql", ["-X", "-v", "ON_ERROR_STOP=1", "-v", "book_owners=" + (process.env.FINZO_BOOK_OWNERS ?? "{}"), "-f", file, "-f", ownership, "-f", calendar, "-f", chart], { stdio: "inherit" });
  if (result.error) console.error("Could not launch psql:", result.error.message);
  process.exitCode = result.status ?? 1;
} else {
  console.log("Usage: finzo migrate (uses standard PostgreSQL PG* connection settings)");
  if (command && command !== "--help") process.exitCode = 1;
}



