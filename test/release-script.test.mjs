// The release script must exist and keep the index in step with the manifest.
//
// The memo tells a maintainer to run `node scripts/sync-market-index.mjs` after publishing. If that
// path ever stops existing, or the script stops being idempotent, the documented release procedure
// silently breaks — and Discover would serve a stale version.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

test("the release script exists at the path the docs name", () => {
  assert.ok(existsSync("scripts/sync-market-index.mjs"), "scripts/sync-market-index.mjs is missing");
});

test("market sync publishes exactly the npm host range and leaves previous entries intact", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "muse-market-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  const index = JSON.parse(readFileSync("market-index.json", "utf8"));
  const versions = index.plugins[0].versions;
  const previous = versions.filter(entry => entry.version !== pkg.version);
  index.plugins[0].versions = previous;
  const file = join(cwd, "market-index.json");
  const initial = JSON.stringify(index);
  writeFileSync(file, initial);
  writeFileSync(join(cwd, "package.json"), JSON.stringify(pkg));
  const script = new URL("../scripts/sync-market-index.mjs", import.meta.url).href;
  const run = (dsh) => {
    const registry = {
      versions: { [pkg.version]: { engines: { dsh } } },
      time: { [pkg.version]: "2026-12-15T00:00:00.000Z" },
    };
    return spawnSync(process.execPath, ["--input-type=module", "-e", `
      globalThis.fetch = async () => Response.json(${JSON.stringify(registry)});
      await import(${JSON.stringify(script)});
    `], { cwd, encoding: "utf8" });
  };

  for (const bad of [undefined, "0.3.0-rc.2"]) {
    const failed = run(bad);
    assert.match(failed.stderr, /mismatched engines\.dsh/);
    assert.notEqual(failed.status, 0);
    assert.equal(readFileSync(file, "utf8"), initial);
  }
  const result = run(pkg.engines.dsh);
  assert.equal(result.status, 0, result.stderr);
  const synced = readFileSync(file, "utf8");
  const entries = JSON.parse(synced).plugins[0].versions;
  assert.deepEqual(entries.slice(0, -1), previous);
  assert.equal(entries.at(-1).version, pkg.version);
  assert.deepEqual(entries.at(-1).engines, { dsh: pkg.engines.dsh });
  const repeat = run(undefined);
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.equal(readFileSync(file, "utf8"), synced);
});

test("the index timestamp rule is stated where someone will read it", () => {
  // Two mistakes were made while writing this: an ISO string, then milliseconds. Both are easy to
  // repeat, so the requirement is asserted in both the script and the test file.
  const script = readFileSync("scripts/sync-market-index.mjs", "utf8");
  assert.match(script, /Unix seconds/i);

  const index = JSON.parse(readFileSync("market-index.json", "utf8"));
  for (const version of index.plugins[0].versions) {
    assert.equal(typeof version.publishTimestamp, "number");
    assert.ok(Number.isInteger(version.publishTimestamp));
    assert.ok(version.publishTimestamp < 10 ** 11, `${version.version}: looks like milliseconds`);
  }
});

test("the memo's documented procedure matches the scripts that exist", () => {
  // The memo lives outside the repository, so this only checks the parts it names inside it.
  const guide = readFileSync("CONTRIBUTING.md", "utf8");
  assert.match(guide, /npm test/);
  assert.ok(guide.includes("node scripts/sync-market-index.mjs"));

  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  // Compare the intent, not the exact quoting: the value embeds quotes around the glob.
  assert.match(pkg.scripts.test, /node --test/, "the test script must invoke node --test");
  assert.match(pkg.scripts.test, /test\/\*\.test\.mjs/, "it must cover every test file in test/");
});
