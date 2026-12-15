import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { checkProof, releaseNotes } from "../scripts/release.mjs";

test("release notes use only the matching changelog section and skip Unreleased", () => {
  const log = "# Log\r\n## [1.2.0] — date\r\n\r\n- 本轮修复\r\n### Notes\r\nThanks @test\r\n## [Unreleased]\nNext\n## [1.1.0]\nOld";
  const notes = releaseNotes(log, "1.2.0");
  assert.match(notes, /^- 本轮修复\n### Notes\nThanks @test/);
  assert.ok(notes.includes("/compare/v1.1.0...v1.2.0"));
  assert.ok(notes.includes("/dsh-muse-media/v/1.2.0"));
  assert.doesNotMatch(notes, /Next|Old|Unreleased/);
  for (const invalid of ["", "## [1.2.0]\n\n## [1.1.0]\nold", log + "\n" + log]) {
    assert.throws(() => releaseNotes(invalid, "1.2.0"));
  }
});

function fixture() {
  const name = "dsh-muse-media", version = "1.2.0", sha = "a".repeat(40);
  const repository = "https://github.com/sizhe03/dsh-muse-media";
  const workflow = { repository, path: ".github/workflows/publish.yml", ref: "refs/tags/v1.2.0" };
  const source = { uri: `git+${repository}@${workflow.ref}`, digest: { gitCommit: sha } };
  const sha512 = "ab".repeat(64);
  const integrity = "sha512-" + Buffer.from(sha512, "hex").toString("base64");
  const statement = {
    subject: [{ name: `pkg:npm/${name}@${version}`, digest: { sha512 } }],
    predicate: { buildDefinition: { externalParameters: { workflow }, resolvedDependencies: [source] } },
  };
  const pkg = { name, version, engines: { dsh: "0.3.0" } };
  const installed = { version, integrity };
  const published = { gitHead: sha, engines: { ...pkg.engines }, dist: { integrity } };
  const registry = { "dist-tags": { latest: version }, versions: { [version]: published } };
  const verified = { name, version };
  const audit = { missing: [], invalid: [], verified: [verified] };
  return { workflow, source, installed, published, registry, audit, check() {
    const payload = Buffer.from(JSON.stringify(statement)).toString("base64");
    verified.attestationBundles = [{ predicateType: "https://slsa.dev/provenance/v1", bundle: { dsseEnvelope: { payload } } }];
    checkProof(pkg, sha, audit, installed, registry);
  } };
}

test("npm proof must cover the downloaded artifact and the exact repository, workflow, tag and commit", () => {
  fixture().check();
  for (const change of [
    f => f.audit.invalid.push({}),
    f => f.audit.verified.pop(),
    f => f.workflow.repository = "https://github.com/other/fork",
    f => f.workflow.path = ".github/workflows/other.yml",
    f => f.workflow.ref = "refs/heads/main",
    f => f.source.digest.gitCommit = "b".repeat(40),
    f => f.installed.integrity = "wrong",
    f => f.published.dist.integrity = "wrong",
    f => f.published.engines.dsh = "0.4.0",
    f => f.registry["dist-tags"].latest = "1.2.1",
  ]) {
    const f = fixture();
    change(f);
    assert.throws(() => f.check(), String(change));
  }
});

test("only successful tag publication can write the index and release, manual rehearsal is opt-in", () => {
  const workflow = readFileSync(".github/workflows/publish.yml", "utf8");
  const finalize = workflow.split("\n  finalize:")[1].split("\n  oidc-rehearsal:")[0];
  assert.match(finalize, /needs: publish/);
  assert.match(finalize, /github.event_name == 'push' && github.ref_type == 'tag' && needs.publish.result == 'success'/);
  assert.match(finalize, /contents: write/);
  assert.doesNotMatch(finalize, /id-token: write/);
  assert.equal(workflow.match(/contents: write/g)?.length, 1);
  assert.match(workflow, /rehearse_oidc:[\s\S]*?default: false/);
  assert.match(workflow, /github.ref_type == 'branch' && inputs.rehearse_oidc/);
  const script = readFileSync("scripts/finish-release.sh", "utf8");
  assert.match(script, /release\.mjs proof[\s\S]*sync-market-index\.mjs[\s\S]*git push origin HEAD:refs\/heads\/main[\s\S]*gh release create/);
  assert.doesNotMatch(script, /--force|gh release (?:edit|delete)/);
});
