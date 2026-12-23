import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../bin/agdrive.mjs", import.meta.url));
const key = () => generateKeyPairSync("ed25519").privateKey
  .export({ type: "pkcs8", format: "der" }).toString("base64");

function runner(t) {
  const env = { DROP_STATE: mkdtempSync(join(tmpdir(), "agdrive-")), DROP_SIGNING_KEY: key() };
  t.after(() => rmSync(env.DROP_STATE, { recursive: true, force: true }));

  return (...args) => {
    const result = spawnSync(process.execPath, [cli, ...args], { env, encoding: "utf8" });
    assert.ok(![result.stdout, result.stderr].join("").includes(env.DROP_SIGNING_KEY));

    return result;
  };
}

test("reported version matches package", t => {
  assert.equal(runner(t)("--version").stdout.trim(), pkg.version);
});

test("new queue is empty and requires pairing", t => {
  const run = runner(t);
  assert.equal(run("status").stdout, "");
  assert.match(run("check").stderr, /Run pair/);
});

test("pairing is stable and only reveals a public request", t => {
  const run = runner(t);
  const first = run("pair", "Runner1");
  assert.equal(first.status, 0);
  assert.match(first.stdout, /\/drivepair [a-f0-9]{24} Runner1\n$/);
  assert.equal(run("pair", "Runner1").stdout, first.stdout);
  assert.notEqual(run("pair", "../invalid").status, 0);
});
