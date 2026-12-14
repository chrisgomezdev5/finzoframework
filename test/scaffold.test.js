import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

test("generates working rules in a clean host from the npm tarball", () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const host = mkdtempSync(path.join(tmpdir(), "finzo-scaffold-"));
  const npm = process.env.npm_execpath;
  assert.ok(npm, "Run with npm test");
  function run(args, cwd = host, success = true) {
    const result = spawnSync(process.execPath, args, { cwd, encoding: "utf8",
      env: { ...process.env, npm_config_cache: path.join(host,"cache") } });
    if (success) assert.equal(result.status, 0, result.stderr + result.stdout);
    else assert.equal(result.status, 1, result.stderr + result.stdout);
    return result.stdout;
  }
  try {
    const packed = JSON.parse(run([npm,"pack","--ignore-scripts","--json","--pack-destination",host],root));
    writeFileSync(path.join(host,"package.json"), '{"private":true}');
    run([npm,"install","--offline","--ignore-scripts","--no-audit","--no-fund",path.join(host,packed[0].filename)]);
    const cli = path.join(host,"node_modules/@finzo/core/bin/finzo.js");
    for (const name of ["invoice-issued","payment-received","custom-rule"]) {
      run([cli,"make:posting-rule",name]);
      run(["--experimental-strip-types","--test",`posting-rules/${name}/rule.test.mjs`]);
    }
    const rule = path.join(host,"posting-rules/invoice-issued/rule.mts");
    writeFileSync(rule,"// host edit");
    run([cli,"make:posting-rule","invoice-issued"],host,false);
    assert.equal(readFileSync(rule,"utf8"), "// host edit");
    run([cli,"make:posting-rule","../escape"],host,false);
    assert.equal(existsSync(path.join(host,"escape")),false);
  } finally {
    rmSync(host,{ recursive:true, force:true });
  }
});
