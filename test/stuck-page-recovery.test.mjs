// The stuck-shell incident behind #1 (2026-12-04), encoded as tests.
//
// Measured on the reporter's machine that day:
//   - 12:57 a video task succeeded and its browser was idle-reaped.
//   - 15:49:53 the next task's fresh browser reached a ready composer.
//   - 15:49:55 clearComposer's reload of /thread/new produced a complete
//     document with no textarea at all. Chrome's History shows that one visit
//     then lasted 874 s with no further navigation and no login redirect.
//   - Three more attempts and one quota read polled the same page (a reused
//     page on the muse.ai origin is never re-navigated) and all failed
//     no-composer. Account, sign-in and quota were fine throughout; a fresh
//     browser worked immediately once the old one was reaped.
//
// The remedies under test, narrowed per review:
//   - a *pre-send* waitReady may reload a persistently composer-less page
//     once, inside its original budget; waits without the opt-in (post-send
//     among them) never reload, so the one-send rule cannot be re-entered;
//   - clearComposer names its own reset failure;
//   - only the explicit stuck marker (a wait that ended in no-composer)
//     earns a browser recycle — PAGE_SCRIPT and a lone missing upload
//     input do not;
//   - diagnostics carry path / state / wait / reload outcome only, never
//     page text.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MusePage, THREAD_URL, formatReadyDiagnostic } from "../lib/muse.js";
import { isPageStuck, MuseFailure, FAILURE } from "../lib/pool.js";

const SECRET = "USER-CONVERSATION-TEXT-THAT-MUST-NOT-BE-LOGGED";

/**
 * A fake raw page whose clock jumps 3 s per readiness poll.
 *
 * `waitReady` reads `Date.now()` and the page functions arrive as source
 * text, so the fake dispatches on the shipped function names and answers
 * from `state`. `readyAfterNavigations` models a shell that only a reload
 * can fix — the incident's exact shape. The snapshot tail carries a marker
 * string standing in for conversation text, so tests can prove it is read
 * for the sign-in check but never logged or stored.
 */
function fakeHandle(state) {
  const calls = { navigated: [], cleared: 0 };
  const handle = {
    closed: false,
    async js(expression) {
      if (expression.includes("function pageReady")) {
        state.now += 3_000;
        return calls.navigated.length > state.readyAfterNavigations ? "ready" : state.readyState;
      }
      if (expression.includes("function pageSnapshot")) {
        return {
          href: THREAD_URL,
          path: "/thread/new",
          tail: state.tail,
          stop: false,
          users: [],
          agents: [],
          attachments: [],
          composer: { text: "", attachments: 0 },
        };
      }
      if (expression.includes("function pageClearAttachments")) {
        calls.cleared += 1;
        return 0;
      }
      throw new Error(`unexpected page function: ${expression.slice(0, 80)}`);
    },
    async navigate(url) {
      calls.navigated.push(url);
    },
  };
  return { handle, calls };
}

function stuckPage(t, overrides = {}) {
  const state = {
    now: 1_700_000_000_000,
    readyState: "no-composer",
    readyAfterNavigations: 0,
    tail: SECRET,
    ...overrides,
  };
  t.mock.method(Date, "now", () => state.now);
  const { handle, calls } = fakeHandle(state);
  const logs = [];
  const page = new MusePage(handle, (line) => logs.push(line));
  return { page, calls, logs, state };
}

test("a pre-send waitReady reloads a persistently composer-less page once and then reports ready", async (t) => {
  const { page, calls, logs } = stuckPage(t, { readyAfterNavigations: 0 });
  const result = await page.waitReady({ timeoutMs: 45_000, reloadIfStuck: true });
  assert.equal(result, "ready");
  assert.deepEqual(calls.navigated, [THREAD_URL], "exactly one forced reload, of the page it was on");
  assert.equal(page.lastReadyDiagnostic, undefined, "a recovered wait keeps no stale diagnostic");
  assert.ok(logs.some((line) => line.includes("强制重新加载")), "the reload is logged");
  assert.ok(!logs.join("\n").includes(SECRET), "page text is never logged");
});

test("waitReady without the pre-send opt-in never reloads", async (t) => {
  // The send-once boundary: waits after a send (media hunting, delivery)
  // call waitReady/openThread without reloadIfStuck. Even a permanently
  // composer-less page must simply time out there — no navigation that
  // could re-enter a send path.
  const { page, calls } = stuckPage(t, { readyAfterNavigations: 0 });
  const result = await page.waitReady({ timeoutMs: 45_000 });
  assert.equal(result, "no-composer");
  assert.deepEqual(calls.navigated, []);
  assert.equal(page.lastReadyDiagnostic.reloaded, false);
});

test("waitReady does not reload a sign-in wall", async (t) => {
  const { page, calls } = stuckPage(t, { tail: `Log in to continue ${SECRET}` });
  const result = await page.waitReady({ timeoutMs: 45_000, reloadIfStuck: true });
  assert.equal(result, "signed-out");
  assert.deepEqual(calls.navigated, []);
});

test("waitReady gives up after one reload and records metadata only", async (t) => {
  const { page, calls, logs } = stuckPage(t, { readyAfterNavigations: Infinity });
  const result = await page.waitReady({ timeoutMs: 45_000, reloadIfStuck: true });
  assert.equal(result, "no-composer");
  assert.equal(calls.navigated.length, 1, "one reload per wait, never a reload loop");
  const diagnostic = page.lastReadyDiagnostic;
  assert.equal(diagnostic.path, "/thread/new");
  assert.equal(diagnostic.state, "no-composer");
  assert.equal(diagnostic.reloaded, true);
  assert.ok(diagnostic.waitedMs >= 45_000, "the wait duration is recorded");
  const rendered = formatReadyDiagnostic(diagnostic);
  assert.match(rendered, /path=\/thread\/new state=no-composer waitedMs=\d+ reloaded=true/);
  assert.ok(!rendered.includes(SECRET), "the diagnostic carries no page text");
  assert.ok(!logs.join("\n").includes(SECRET), "the log carries no page text either");
  assert.ok(logs.some((line) => line.includes(rendered)), "the final log line is the metadata diagnostic");
});

test("clearComposer names its own failed reset instead of blaming the upload control", async (t) => {
  const { page, calls } = stuckPage(t, { readyAfterNavigations: Infinity });
  await assert.rejects(page.clearComposer({ fresh: true }), (error) => {
    assert.equal(error.code, "PAGE_NOT_READY");
    assert.equal(error.kind, FAILURE.SHARED);
    assert.equal(error.pageStuck, true, "an exhausted no-composer wait is the explicit stuck marker");
    assert.match(error.diagnosticTail, /path=\/thread\/new state=no-composer/);
    assert.ok(!error.diagnosticTail.includes(SECRET));
    return true;
  });
  assert.equal(calls.cleared, 0, "attachments are not cleared on a page that never rendered");
  // clearComposer's own navigation plus waitReady's single forced reload.
  assert.equal(calls.navigated.length, 2);
});

test("isPageStuck follows the explicit marker, not a code family", () => {
  assert.equal(isPageStuck(new MuseFailure("x", { code: "PAGE_NOT_READY", pageStuck: true })), true);
  // The two the review called out, plus the rest of the former code family:
  // none of them may recycle a browser on their code alone.
  for (const code of ["PAGE_SCRIPT", "NO_UPLOAD_INPUT", "PAGE_NOT_READY", "PAGE_NO-COMPOSER", "NO_COMPOSER", "PAGE_LOADING"]) {
    assert.equal(isPageStuck({ code }), false, code);
    assert.equal(isPageStuck(new MuseFailure("x", { code })), false, code);
  }
  assert.equal(isPageStuck(undefined), false);
  assert.equal(isPageStuck(new Error("plain")), false);
});

/* ---- wiring that only the full runtime exercises ---- */

test("only pre-send waits opt into the reload; post-send thread reloads do not", () => {
  const muse = readFileSync("lib/muse.js", "utf8");
  // The media hunt reloads the thread to shake loose the original image.
  // Those opens happen after the send and must stay opt-out.
  for (const snippet of ["await this.openThread({ url: thread, timeoutMs:", "await this.openThread({ url: snapshot.href, timeoutMs:"]) {
    const at = muse.indexOf(snippet);
    assert.ok(at !== -1, snippet);
    assert.ok(!muse.slice(at, at + 160).includes("reloadIfStuck"), `post-send open must not opt in: ${snippet}`);
  }
  // The pre-send revision opens and the fresh-composer reset do opt in.
  assert.match(muse, /openSelectedThread\(threadUrl\) \{\s*\/\/ Pre-send[\s\S]{0,120}reloadIfStuck: true/);
  assert.match(muse, /openRevision\(revision, prompts\) \{\s*\/\/ Pre-send[\s\S]{0,120}reloadIfStuck: true/);
  assert.match(muse, /waitReady\(\{ timeoutMs: 25_000, reloadIfStuck: true \}\)/, "clearComposer's fresh reset");

  const index = readFileSync("index.js", "utf8");
  assert.match(index, /waitReady\(\{ timeoutMs: 45_000, reloadIfStuck: true \}\)/, "generation prepare");
  assert.match(index, /waitReady\(\{ timeoutMs: 40_000, reloadIfStuck: true \}\)/, "quota read");
  assert.match(index, /else if \(isPageStuck\(failure\)\) \{\s*\/\/ The transport survived/, "generation recycles on the marker");
  assert.match(index, /额度读取时页面卡死，回收浏览器/, "quota recycles on the marker");
  // The attachment branch (a lone missing upload input lives there) must not close the browser.
  const attachment = index.slice(index.indexOf("FAILURE.ATTACHMENT_INCOMPLETE || failure.kind === FAILURE.INVALID"));
  assert.ok(!attachment.slice(0, 300).includes("#browser.close"), "attachment failures never recycle");
});

test("the quota tool's launch behaviour is unchanged in this change", () => {
  // Whether a manual quota query may start a browser is a separate,
  // user-visible decision (review on #1) — this fix must not ride it in.
  const tools = readFileSync("lib/tools.js", "utf8");
  assert.match(tools, /quotaView\(\{ accountId: account\.id, force: false \}\)/);
  assert.ok(!tools.includes("allowLaunch"));
});
