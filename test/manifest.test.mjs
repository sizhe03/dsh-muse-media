// A permanent test suite, replacing the throwaway verification scripts used while building this.
//
// Why these tests and not others: every one of them encodes a defect that actually shipped or nearly
// did. They are cheap to run and catch the failures that are expensive to discover late — a wrong
// version, a broken locale, a phantom theme token, a media route that 404s.
//
// Run: node --test test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { execFileSync } from "node:child_process";

const read = (path) => readFileSync(path, "utf8");
const readStrict = (path) => new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path));
const pkg = JSON.parse(read("package.json"));

/* ============================================================
 * Version and manifest
 * ========================================================== */

test("version is semver and the changelog records it", () => {
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
  assert.ok(read("CHANGELOG.md").includes(`## [${pkg.version}]`), `CHANGELOG is missing an entry for ${pkg.version}`);
});

test("the manifest points at the real repository and npm listing", () => {
  assert.equal(pkg.repository?.url, "git+https://github.com/sizhe03/dsh-muse-media.git");
  assert.equal(pkg.homepage, "https://www.npmjs.com/package/dsh-muse-media");
  assert.equal(pkg.bugs?.url, "https://github.com/sizhe03/dsh-muse-media/issues");
});

test("DSH upgrades within 0.3.x and 0.4.x do not require a new plugin release for each RC", () => {
  // Both the loader and discovery include prereleases. The -0 upper bound
  // excludes even the first 0.5 prerelease while keeping the old 0.2 range.
  assert.equal(pkg.engines.dsh, ">=0.2.2-rc.5 <0.3.0-0 || >=0.3.0-rc.1 <0.5.0-0");
});

test("every entry in files exists, so npm pack cannot silently drop it", () => {
  for (const entry of pkg.files) {
    if (entry.includes("*")) continue;
    assert.ok(existsSync(entry), `files entry missing: ${entry}`);
  }
});

/* ============================================================
 * Encoding — a PowerShell redirect once corrupted every Chinese character
 * ========================================================== */

test("every shipped text file is valid UTF-8", () => {
  const files = ["index.js", "client.js", "README.md", "CHANGELOG.md", "CONTRIBUTING.md", "docs/DESIGN.md", "locale/zh.json", "locale/en.json"];
  for (const file of files) {
    assert.doesNotThrow(() => readStrict(file), `${file} is not valid UTF-8`);
  }
});

/* ============================================================
 * Display metadata — the Host refuses to render a malformed detail document
 * ========================================================== */

test("locale files carry the fields the plugin manager reads", () => {
  for (const lang of ["zh", "en"]) {
    const data = JSON.parse(read(`locale/${lang}.json`));
    assert.ok(data.meta?.title, `${lang}: meta.title missing`);
    assert.ok(data.meta?.description?.length > 400, `${lang}: description too short`);
    assert.equal(data.meta.detail, "docs/DETAIL.md");
  }
});

/**
 * The detail document is the first screen a marketplace visitor sees.
 *
 * It used to be constrained to a single image line, which was true when it only carried a screenshot. It now explains what the plugin
 * does, so the assertion moves from shape to substance: it must be readable prose with working references, not an empty shell and not
 * a pile of dead links.
 */
test("the detail document explains the plugin and its references resolve", () => {
  const text = read("docs/DETAIL.md");

  // A marketplace page with only a picture tells a visitor nothing.
  const prose = text
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "" && !line.trim().startsWith("#") && !line.trim().startsWith("|"))
    .join("\n");
  assert.ok(prose.length > 800, `the detail document needs real prose, got ${prose.length} characters`);

  // Every relative link and image must point at a file that exists.
  const base = dirname(join(process.cwd(), "docs/DETAIL.md"));
  const targets = [...text.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)].map((match) => match[1]);
  assert.ok(targets.length > 0, "the document should reference something");

  for (const target of targets) {
    if (/^https?:/.test(target) || target.startsWith("#")) continue;
    const resolved = normalize(join(base, target.split("#")[0]));
    assert.ok(existsSync(resolved), `broken reference: ${target}`);
  }

  // It must not resurrect the retired per-generation switch.
  assert.ok(!/独立生成.{0,6}开关/.test(text), "the retired switch must not appear as a current feature");
});

test("the localized quota preview images exist and stay within size limits", () => {
  const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  for (const file of ["docs/quota-preview-zh.png", "docs/quota-preview-en.png"]) {
    assert.ok(existsSync(file), `missing preview image: ${file}`);
    assert.ok(statSync(file).size < 1024 * 1024, `${file} exceeds 1 MB`);
    const bytes = readFileSync(file);
    assert.ok(bytes.subarray(0, 8).equals(pngHeader), `${file} is not a valid PNG`);
  }
});

test("the icon is a self-contained SVG within the size limit", () => {
  const icon = read("icon.svg");
  assert.match(icon.trimStart(), /^<svg/);
  assert.ok(statSync("icon.svg").size <= 256 * 1024);
  assert.ok(!/href\s*=\s*"https?:|url\(\s*https?:/i.test(icon));
});

/* ============================================================
 * Theme tokens — four phantom names once made every primary button grey
 * ========================================================== */

test("every theme token used exists in the Host's own stylesheets", () => {
  const appDir = (process.env.DSH_APP_DIR || "E:/deepseek").replace(/[\\/]+$/, "");
  const hostRoot = `${appDir}/resources/app/dsh/node_modules/@deepseek-ai`;
  if (!existsSync(hostRoot)) {
    // On a machine without the Host checkout the check cannot run; skip rather than fail falsely.
    return;
  }

  const hostTokens = new Set();
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(full);
      else if (/\.(js|mjs|css)$/.test(entry.name)) {
        try {
          for (const match of read(full).matchAll(/--dsw-[a-z0-9-]+/g)) hostTokens.add(match[0]);
        } catch {
          /* unreadable file */
        }
      }
    }
  };
  walk(hostRoot);

  const client = read("client.js");
  const styleStart = client.indexOf("const STYLE = `");
  const css = client.slice(styleStart, client.indexOf("`;", styleStart));
  const used = [...new Set([...css.matchAll(/var\((--dsw-[a-z0-9-]+)/g)].map((m) => m[1]))];

  const unknown = used.filter((token) => !hostTokens.has(token));
  assert.deepEqual(unknown, [], `tokens the Host does not define: ${unknown.join(", ")}`);
});

/* ============================================================
 * Client rules — the Host documents these, and violating them blanks the slot
 * ========================================================== */

test("the client does not require Harness packages", () => {
  const client = read("client.js");
  const requires = [...client.matchAll(/require\(["']([^"']+)["']\)/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(requires)].sort(), ["react", "react-dom"]);
});

test("the host entry declares the services it reads", () => {
  const index = read("index.js");
  assert.match(index, /export const inject\s*=/);
  assert.match(index, /export function apply\s*\(/);
});

/* ============================================================
 * CI — a tag must never fail because a credential is missing
 * ========================================================== */

test("the publish job is gated and the verify job is not", () => {
  const code = read(".github/workflows/publish.yml")
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");

  const publish = code.slice(code.indexOf("\n  publish:"));
  assert.match(publish, /needs:\s*verify/, "publishing must depend on verification");
  assert.match(publish, /if:\s*vars\.NPM_PUBLISH_ENABLED\s*==\s*'true'/, "publishing must be gated");

  const verify = code.slice(code.indexOf("\n  verify:"), code.indexOf("\n  publish:"));
  /**
   * The job must run for every trigger, but a *step* inside it may be conditional.
   *
   * The original assertion was "nothing in verify carries an if:", which was a proxy for "verification runs
   * on every tag". The tag-comparison step now needs a condition — a manual dispatch from main has no tag to
   * compare, and without the guard it fails for a reason unrelated to the code — so the proxy no longer holds
   * while the intent still does. Asserting the intent directly is better than dropping either check.
   */
  assert.ok(!/^ {4}if:/m.test(verify), "the verify job itself must not be conditional");
  assert.match(verify, /GITHUB_REF_NAME/);
  assert.match(
    verify,
    /if: startsWith\(github\.ref, 'refs\/tags\/v'\)/,
    "the tag comparison must be limited to tag refs, or a manual run fails for the wrong reason",
  );
});

test("a separate workflow runs the tests on every push", () => {
  // Running the suite only at tag time means a broken test is first discovered while cutting a release.
  const ci = readFileSync(".github/workflows/ci.yml", "utf8");
  assert.match(ci, /push:/, "it must trigger on push");
  assert.match(ci, /pull_request:/, "and on pull requests");
  assert.match(ci, /npm test/, "and it must run the suite");
  assert.match(ci, /setup-chrome/, "and install Chrome, or the page tests skip in CI");
  assert.match(ci, /npm pack --dry-run/, "and check that the package still builds");
});

test("the workflow references no stored credential", () => {
  const code = read(".github/workflows/publish.yml")
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");
  assert.ok(!/secrets\./.test(code));
  assert.ok(!/NPM_TOKEN/.test(code));
});

/* ============================================================
 * Documentation links — a broken link on the npm page is the first thing a visitor meets
 * ========================================================== */

test("the npm README links to real repository files, including the game art example", () => {
  const readme = read("README.md");
  const raw = "https://raw.githubusercontent.com/sizhe03/dsh-muse-media/main/";
  const blob = "https://github.com/sizhe03/dsh-muse-media/blob/main/";
  assert.ok(readme.includes(raw + "docs/examples/game-art/stag.webp"));
  for (const [, target] of readme.matchAll(/(?:\]\(|(?:href|src)=")([^)"\s]+)/g)) {
    if (target.startsWith("#")) continue;
    const prefix = [raw, blob].find(value => target.startsWith(value));
    if (!prefix && /^https?:/.test(target)) continue;
    const file = target.slice(prefix?.length ?? 0).split("#")[0];
    assert.ok(existsSync(file), `README links a missing file: ${file}`);
  }
});

test("the README does not link the image-only detail document", () => {
  // DETAIL.md is a single image for the plugin page; linking it from the README shows a bare picture.
  assert.ok(!read("README.md").includes("docs/DETAIL.md"));
});

test("the English README mirrors the Chinese one", () => {
  // A visitor who does not read Chinese still needs the install command and the requirements; the
  // plugin description on npm is already bilingual, so the repository should not be the exception.
  const en = read("README.en.md");
  assert.match(en, /npm install dsh-muse-media/);
  assert.match(en, /\| `imageTimeoutSeconds`/, "config table should match the Chinese README");
  assert.match(en, /docs\/quota-preview-en\.png/, "the English preview belongs in README.en.md");
  assert.match(read("README.md"), /docs\/quota-preview-zh\.png/, "the Chinese preview belongs in README.md");
  for (const link of [...en.matchAll(/\]\((?!https?:|#)([^)]+)\)/g)].map((m) => m[1].split("#")[0])) {
    assert.ok(existsSync(link), `English README links a missing file: ${link}`);
  }
});

test("the security policy states what the plugin does not read", () => {
  const security = read("SECURITY.md");
  assert.match(security, /不读取也不存储/, "must say which credentials it never touches");
  assert.match(security, /security\/advisories\/new/, "must give a private reporting route");
  assert.match(security, /127\.0\.0\.1/, "must state the loopback-only boundary");
});

/* ============================================================
 * Working tree hygiene
 * ========================================================== */

test("no scratch files are tracked", () => {
  let tracked;
  try {
    tracked = execFileSync("git", ["ls-files"], { encoding: "utf8" }).trim().split("\n");
  } catch {
    return; // not a git checkout
  }
  const scratch = tracked.filter((file) => file.split("/").pop().startsWith("_"));
  assert.deepEqual(scratch, [], `scratch files are tracked: ${scratch.join(", ")}`);
});

test("the internal goal document is not tracked", () => {
  let tracked;
  try {
    tracked = execFileSync("git", ["ls-files"], { encoding: "utf8" }).trim().split("\n");
  } catch {
    return;
  }
  assert.ok(!tracked.includes("GOAL.md"));
});
