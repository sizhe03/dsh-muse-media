// Helpers for publish.yml. Keep network access and all writes out of the notes preview.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const repo = "https://github.com/sizhe03/dsh-muse-media";
const name = "dsh-muse-media";
const readJSON = path => JSON.parse(readFileSync(path, "utf8"));

export function releaseNotes(changelog, version) {
  assert.match(version, /^\d+\.\d+\.\d+$/);
  const sections = changelog.replaceAll("\r", "").split(/^## /m).slice(1);
  const entries = sections.filter(section => section.startsWith(`[${version}]`));
  assert.equal(entries.length, 1, `Expected one CHANGELOG entry for ${version}`);
  const body = entries[0].split("\n").slice(1).join("\n").trim();
  assert.ok(body, "Empty release notes");
  const previous = sections.slice(sections.indexOf(entries[0]) + 1)
    .map(s => /^\[(\d+\.\d+\.\d+)\]/.exec(s)?.[1]).find(Boolean);
  const links = [`[npm 安装包](https://www.npmjs.com/package/${name}/v/${version})`];
  if (previous) links.push(`[完整变更](${repo}/compare/v${previous}...v${version})`);
  return `${body}\n\n${links.join(" · ")}\n`;
}

// npm audit has already verified the signatures. Bind that exact artifact to this tag.
export function checkProof(pkg, sha, audit, installed, registry) {
  assert.equal(pkg.name, name);
  assert.match(sha, /^[a-f0-9]{40}$/);
  assert.deepEqual(audit.invalid, []);
  assert.deepEqual(audit.missing, []);
  const { version } = pkg;
  const verified = audit.verified.find(v => v.name === name && v.version === version);
  const proof = verified?.attestationBundles?.find(b => b.predicateType === "https://slsa.dev/provenance/v1");
  assert.ok(proof, "No verified SLSA provenance");
  const statement = JSON.parse(Buffer.from(proof.bundle.dsseEnvelope.payload, "base64"));
  const build = statement.predicate.buildDefinition;
  const workflow = build.externalParameters.workflow;
  assert.equal(workflow.repository, repo);
  assert.equal(workflow.path, ".github/workflows/publish.yml");
  assert.equal(workflow.ref, `refs/tags/v${version}`);
  assert.ok(build.resolvedDependencies.some(dep =>
    dep.uri === `git+${repo}@${workflow.ref}` && dep.digest?.gitCommit === sha), "Unexpected source commit");
  assert.equal(installed.version, version);
  const subject = statement.subject.find(s => s.name === `pkg:npm/${name}@${version}`);
  assert.match(subject.digest.sha512, /^[0-9a-f]{128}$/);
  assert.equal(installed.integrity, "sha512-" + Buffer.from(subject.digest.sha512, "hex").toString("base64"));
  assert.equal(registry["dist-tags"].latest, version, "Refusing to promote a stale release");
  const published = registry.versions[version];
  assert.equal(published.dist.integrity, installed.integrity);
  assert.equal(published.gitHead, sha);
  assert.equal(published.engines.dsh, pkg.engines.dsh);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const pkg = readJSON("package.json");
  const [, , mode, dir, sha] = process.argv;
  if (mode === "notes") {
    process.stdout.write(releaseNotes(readFileSync("CHANGELOG.md", "utf8"), pkg.version));
  } else if (mode === "proof") {
    checkProof(pkg, sha, readJSON(resolve(dir, "audit.json")),
      readJSON(resolve(dir, "package-lock.json")).packages[`node_modules/${name}`],
      readJSON(resolve(dir, "registry.json")));
  } else {
    throw new Error("Expected notes or proof");
  }
}
