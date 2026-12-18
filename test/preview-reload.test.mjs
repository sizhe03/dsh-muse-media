// The behaviour that ended this: a page mid-generation does not repaint when generation finishes.
//
// Measured, side by side, every 3 s for 90 s on a live generation:
//   plugin snapshot: 498×498, stop=false, same blob throughout
//   raw DOM read:    498×498, same blob
//   the same thread, loaded fresh: 1600×1600 within 5 s
//
// So Muse mounts a preview and leaves it until the page reloads. Waiting on size, on the Stop control, or on elapsed time all watch
// for a change that never comes. The remedy is to reload.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MusePage, imagePixelSize, isIntermediateImage } from "../lib/muse.js";

const webp = (width, height = width) => {
  const buffer = Buffer.alloc(40);
  buffer.write("RIFF", 0, "ascii");
  buffer.write("WEBP", 8, "ascii");
  buffer.write("VP8 ", 12, "ascii");
  buffer.writeUInt16LE(width, 26);
  buffer.writeUInt16LE(height, 28);
  return buffer;
};

test("four reloads that still return 498px deliver an explicitly labelled preview", async (t) => {
  const page = new MusePage({ closed: false });
  const threadUrl = "https://muse.ai/thread/preview-test";
  const bytes = webp(498);
  const snapshot = { href: threadUrl, users: [{ index: 0 }], agents: [], stop: false, tail: "",
    attachments: [{ testId: "image", inUser: false, userIndex: 0, width: 498, height: 498, image: "blob:one", video: "" }] };
  t.mock.method(page, "snapshot", async () => snapshot);
  t.mock.method(page, "fetchMedia", async () => ({ bytes, mime: "image/webp" }));
  const reload = t.mock.method(page, "openThread", async ({ url }) => assert.equal(url, threadUrl));
  const result = await page.waitMedia({ users: [], agents: [], attachments: [] }, { kind: "image", deadline: Date.now() + 90_000 });
  assert.equal(reload.mock.callCount(), 4);
  assert.equal(result.previewOnly, true);
  assert.equal(result.threadUrl, threadUrl);
  assert.equal(result.bytes, bytes);
});

test("a reload replaces one preview without dropping or downgrading its finished sibling", async t => {
  const page = new MusePage({ closed: false });
  const href = "https://muse.ai/thread/paired";
  const picture = (attachmentId, width, image) => ({
    attachmentId, testId: "image", image, userIndex: 0, width, height: width,
  });
  let reloaded = false;
  const full = picture("first", 1024, "blob:first");
  const thumb = picture("second", 498, "blob:thumb");
  t.mock.method(page, "snapshot", async () => ({
    href, users: [{ index: 0 }], agents: [], stop: false,
    attachments: reloaded ? [picture("first", 498, "blob:small"), picture("second", 1200, "blob:full")] : [full, thumb],
  }));
  t.mock.method(page, "openThread", async () => { reloaded = true; });
  t.mock.method(page, "fetchMedia", async src => ({
    mime: "image/webp", bytes: webp(src === "blob:first" ? 1024 : src === "blob:full" ? 1200 : 498),
  }));
  const result = await page.waitMedia({ users: [], agents: [], attachments: [] }, { kind: "image", deadline: Date.now() + 40_000 });
  assert.deepEqual(result.outputs.map(row => row.width), [1024, 1200]);
  assert.ok(result.outputs.every(row => !row.previewOnly));
});

test("an interrupted image transfer reports a partial gallery and keeps the completed bytes", async t => {
  const page = new MusePage({ closed: false });
  let polls = 0;
  t.mock.method(page, "snapshot", async () => {
    if (++polls === 3) throw new Error("connection lost");
    return { users: [{ index: 0 }], agents: [], attachments: ["A", "B"].map(image => ({
      testId: "image", image, width: 900, height: 900, userIndex: 0,
    })) };
  });
  t.mock.method(page, "fetchMedia", async src => src === "A" ? { bytes: webp(900), mime: "image/webp" } : undefined);
  const result = await page.waitMedia({ users: [], agents: [], attachments: [] }, { kind: "image", deadline: Date.now() + 5000 });
  assert.equal(result.incomplete, true);
  assert.deepEqual(result.outputs[0].bytes, webp(900));
  assert.match(result.outputs[1].error, /补取/);
});

/* ---- the decision to reload ---- */

test("a preview triggers a reload rather than another wait", () => {
  const muse = readFileSync("lib/muse.js", "utf8");

  assert.match(muse, /await this\.openThread\(\{ url: snapshot\.href/, "reloads the same thread");
  assert.match(muse, /reloads \+= 1/, "counts the attempt");
  assert.match(muse, /reloads < MAX_PREVIEW_RELOADS/, "bounded");
});

test("the reload budget is small and explicit", () => {
  const muse = readFileSync("lib/muse.js", "utf8");
  assert.match(muse, /const MAX_PREVIEW_RELOADS = 4/);
  assert.match(muse, /const PREVIEW_RELOAD_DELAY_MS = 2_500/, "lets the page settle before reading");
});

test("a failed reload does not abort the task", () => {
  // The attempt may fail for reasons unrelated to the image; the loop must continue.
  const muse = readFileSync("lib/muse.js", "utf8");
  const at = muse.indexOf("await this.openThread({ url: snapshot.href");
  const after = muse.slice(at, at + 420);
  assert.match(after, /catch \{/, "the reload is wrapped");
  assert.match(after, /continue;/, "and the loop carries on");
});

test("the stop gate is still present, and still saves fetches", () => {
  const muse = readFileSync("lib/muse.js", "utf8");
  assert.match(muse, /if \(snapshot\.stop === true && nextIndex === Infinity\)/);
});

/* ---- the size rule, unchanged ---- */

test("498 is never accepted as a finished image", () => {
  assert.equal(isIntermediateImage(webp(498), 498), true);
  assert.equal(isIntermediateImage(webp(1600), 1600), false);
});

test("the reported size comes from the bytes, not from the page", () => {
  // The page said 498 while holding 498; the stored dimensions must describe the file that was written.
  const muse = readFileSync("lib/muse.js", "utf8");
  assert.match(muse, /width: decodedSize\?\.width/);
});

test("an undecodable payload is delivered, not reloaded forever", () => {
  assert.equal(isIntermediateImage(Buffer.from("not an image"), 1600), false);
  assert.equal(imagePixelSize(Buffer.from("not an image")), undefined);
});

test("Stage 06D: same-URL preview retries viewer after reload for single, four-image, and mixed galleries while reusing previews", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });

  const runGallery = async ({ initialWidths, readyAt, viewerOutcome = "ok", switchReplyOnReload = false, deadlineMs = 90_000 }) => {
    const href = "https://muse.ai/thread/s06d-same-url";
    let reloads = 0;
    let viewerCalls = 0;
    let closeCalls = 0;
    let thumbFetches = 0;
    let fullFetches = 0;
    const page = new MusePage({
      closed: false,
      async js(expr) {
        if (expr.includes("function pageViewerSource(")) {
          viewerCalls += 1;
          if (viewerOutcome === "no-button") return { reason: "no-button" };
          if (viewerOutcome === "viewer-not-ready") return { id: "dlg-stuck", reason: "viewer-not-ready" };
          if (reloads < readyAt) return null;
          const args = JSON.parse(expr.slice(expr.lastIndexOf(")(...") + 5, -1));
          const i = Number(args[2].split("-").at(-1));
          return { id: "dlg-" + i, source: "blob:full-" + i, width: 1600 + i };
        }
        if (expr.includes("function pageCloseViewer(")) {
          closeCalls += 1;
          return;
        }
        throw new Error("unexpected js call");
      },
    });
    page.snapshot = async () => ({
      href,
      users: [{ index: 0, id: "u1" }],
      agents: [],
      stop: false,
      tail: "",
      attachments: initialWidths.map((w, i) => ({
        testId: "image",
        inUser: false,
        replyId: switchReplyOnReload && reloads > 0 ? "foreign-reply-" + i : "r-" + i,
        userIndex: 0,
        width: w,
        height: w,
        image: "blob:thumb-same-" + i,
        attachmentId: "att-" + i,
      })),
    });
    page.openThread = async () => { reloads += 1; };
    page.fetchMedia = async (source) => {
      const i = Number(source.split("-").at(-1));
      if (source.startsWith("blob:full-")) {
        fullFetches += 1;
        if (viewerOutcome === "fetch-fail") return undefined;
        return { bytes: webp(1600 + i), mime: "image/webp" };
      }
      thumbFetches += 1;
      return { bytes: webp(initialWidths[i]), mime: "image/webp" };
    };

    const start = Date.now();
    const promise = page.waitMedia(
      { users: [], agents: [], attachments: [] },
      {
        kind: "image",
        expectedCount: initialWidths.length,
        deadline: start + deadlineMs,
        savedRound: {
          threadUrl: href,
          messageId: "u1",
          turn: 1,
          ...(switchReplyOnReload ? { replyIds: initialWidths.map((_, i) => "r-" + i) } : {}),
        },
      },
    );
    let done = false;
    let out;
    let err;
    promise.then(
      (res) => { out = res; done = true; },
      (e) => { err = e; done = true; },
    );
    while (!done && Date.now() <= start + deadlineMs + 5_000) {
      await new Promise(setImmediate);
      t.mock.timers.tick(700);
    }
    if (err) throw err;
    return { out, reloads, viewerCalls, closeCalls, thumbFetches, fullFetches };
  };

  // 1) Single image: unchanged preview URL, viewer ready after 1 reload
  const single = await runGallery({ initialWidths: [498], readyAt: 1 });
  assert.deepEqual(single.out.outputs.map((o) => o.width), [1600]);
  assert.equal(single.out.previewOnly, false);
  assert.equal(single.reloads, 1);
  assert.equal(single.viewerCalls, 2);
  assert.equal(single.thumbFetches, 1, "must reuse saved preview without re-downloading thumb");
  assert.equal(single.fullFetches, 1);
  assert.equal(single.out.viewerDiagnostic.recovered, 1);

  // 2) Four-image gallery: all unchanged preview URLs, viewer ready after 1 reload
  const four = await runGallery({ initialWidths: [498, 498, 498, 498], readyAt: 1 });
  assert.deepEqual(four.out.outputs.map((o) => o.width), [1600, 1601, 1602, 1603]);
  assert.equal(four.out.incomplete, false);
  assert.equal(four.reloads, 1);
  assert.equal(four.viewerCalls, 8);
  assert.equal(four.thumbFetches, 4);
  assert.equal(four.fullFetches, 4);
  assert.equal(four.closeCalls, 4);

  // 3) Mixed gallery: 2 full originals + 2 same-URL previews -> ONLY the 2 previews retry viewer!
  const mixed = await runGallery({ initialWidths: [1600, 498, 1602, 498], readyAt: 1 });
  assert.deepEqual(mixed.out.outputs.map((o) => o.width), [1600, 1601, 1602, 1603]);
  assert.equal(mixed.reloads, 1);
  assert.equal(mixed.viewerCalls, 4, "must open viewer only for the 2 preview slots (2 initial + 2 post-reload)");
  assert.equal(mixed.thumbFetches, 4);
  assert.equal(mixed.fullFetches, 2);

  // 4) Original permanently unavailable: bounded reloads, keeps preview warning & safe integer diagnostics
  const noBtn = await runGallery({ initialWidths: [498], readyAt: 99, viewerOutcome: "no-button" });
  assert.equal(noBtn.reloads, 4);
  assert.equal(noBtn.viewerCalls, 5, "1 initial + 4 reloads = bounded 5 attempts");
  assert.equal(noBtn.out.previewOnly, true);
  assert.equal(noBtn.out.viewerDiagnostic.noButton, 5);
  assert.equal(noBtn.out.viewerDiagnostic.recovered, 0);

  const stuck = await runGallery({ initialWidths: [498], readyAt: 99, viewerOutcome: "viewer-not-ready" });
  assert.equal(stuck.reloads, 4);
  assert.equal(stuck.closeCalls, 5, "must still close timed-out lightbox dialogs on every attempt");
  assert.equal(stuck.out.previewOnly, true);
  assert.equal(stuck.out.viewerDiagnostic.viewerNotReady, 5);

  const fetchFail = await runGallery({ initialWidths: [498], readyAt: 0, viewerOutcome: "fetch-fail" });
  assert.equal(fetchFail.reloads, 4);
  assert.equal(fetchFail.out.previewOnly, true);
  assert.equal(fetchFail.out.viewerDiagnostic.fetchFailed, 5);

  // 5) Insufficient budget for viewer -> records budgetShort without opening viewer
  const shortBudget = await runGallery({ initialWidths: [498], readyAt: 0, deadlineMs: 2_100 });
  assert.equal(shortBudget.viewerCalls, 0);
  assert.equal(shortBudget.out.previewOnly, true);
  assert.ok(shortBudget.out.viewerDiagnostic.budgetShort >= 1);

  // 6) Branch switch after reload (foreign replyId) must NOT adopt foreign images
  const foreignBranch = await runGallery({ initialWidths: [498, 498], readyAt: 1, switchReplyOnReload: true, deadlineMs: 30_000 });
  assert.deepEqual(foreignBranch.out.outputs.map((o) => o.width), [498, 498]);
  assert.equal(foreignBranch.out.previewOnly, true);
  assert.equal(foreignBranch.fullFetches, 0, "foreign branch after reload must never be opened or adopted");
});
