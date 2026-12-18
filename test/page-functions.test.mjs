// Corrected page-side tests.
//
// Two fixture mistakes produced the earlier failures, neither a code defect:
//   1. The data: URL carried no charset, so Chrome decoded the Chinese as Latin-1 and the prompt match
//      could never succeed. Every fixture now sends `<meta charset="utf-8">`.
//   2. A function returning `undefined` arrives as `null` through the CDP bridge, so the assertions must
//      accept that shape rather than treating it as an empty result.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { MusePage, museThreadUrl, pageReady, pageSnapshot, pageRoundAttachments, describeReadyState } from "../lib/muse.js";

/* ============================================================
 * describeReadyState — pure
 * ========================================================== */

test("every ready-state value maps to a sentence", () => {
  for (const state of ["ready", "no-composer", "hydrating", "connecting", "input-disabled"]) {
    const text = describeReadyState(state);
    assert.equal(typeof text, "string");
    assert.ok(text.length > 0, `${state} must describe itself`);
  }
});

test("a late gallery spans visible replies but excludes hidden siblings, other turns and posters", async t => {
  if (!handle) return t.skip("no Chrome on this machine");
  await run("<body><main></main></body>", pageSnapshot);
  const url = "https://muse.ai/thread/gallery";
  const page = new MusePage(handle);
  const read = page.snapshot.bind(page);
  const pics = await handle.js(`[700,710,720,730,740,750,760,770,498].map(size => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = size;
    return canvas.toDataURL("image/png");
  })`);
  const gallery = (indices, type = "image") => `<div data-testid="hatch-chat-attachment-presentation-${type}">` +
    indices.map(i => `<img src="${pics[i]}">`).join("") + "</div>";
  const user = id => `<div data-message-item data-message-role="user" data-message-id="${id}">${gallery([6])}</div>`;
  const reply = (id, content) => `<section data-message-item data-message-role="assistant" data-message-id="${id}">${content}</section>`;
  let polls = 0;
  t.mock.method(page, "snapshot", async deadline => {
    polls++;
    const visible = polls < 6 ? [0] : polls === 6 ? [0, 8] : [0, 1, 2];
    const html = user("old") + gallery([4]) + user("target") +
      '<div style="display:contents">' + reply("visible", gallery(visible) + gallery([7], "video") + gallery([0])) + "</div>" +
      (polls > 6 ? reply("more", gallery([3])) : "") +
      '<div hidden>' + reply("other", gallery([4])) + "</div>" +
      reply("other-image", gallery([5]).replace("<img ", "<img hidden ")) +
      '<div style="display:none">' + reply("other-css", gallery([5])) + "</div>" +
      (polls > 3 ? '<div aria-hidden="true">' + reply("other-late", "额度不足" + gallery([6])) + "</div>" : "") +
      user("later") + gallery([5]);
    await handle.js(`document.querySelector("main").innerHTML=${JSON.stringify(html)};
      Promise.all([...document.images].map(img => img.decode()))`);
    return { ...await read(deadline), href: url };
  });
  const media = await page.waitMedia({ users: [], agents: [], attachments: [] }, {
    kind: "image", expectedCount: 4, savedRound: { threadUrl: url, messageId: "target", turn: 2 }, deadline: Date.now() + 12_000,
  });
  assert.deepEqual(media.outputs.map(item => item.width), [700, 710, 720, 730]);
  assert.equal(media.incomplete, false);
  assert.ok(media.outputs.every(item => item.messageId === "target" && item.turn === 2 && !item.previewOnly));
});

test("a gallery target gives late images bounded time without resending, discarding or inventing slots", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
  const read = async (expectedCount, budget, moreAt = Infinity) => {
    const page = new MusePage({ closed: false });
    let polls = 0;
    t.mock.method(page, "snapshot", async () => ({
      users: [{ index: 0 }], agents: [], stop: false,
      attachments: (++polls < moreAt ? ["A"] : ["A", "B"]).map(image => ({
        image, video: "", testId: "image", width: 900, height: 900, userIndex: 0,
      })),
    }));
    t.mock.method(page, "sendOnce", () => assert.fail("a missing image cannot trigger a send"));
    const fetch = t.mock.method(page, "fetchMedia", async src => ({ bytes: Buffer.from(src), mime: "image/png" }));
    const start = Date.now();
    const result = page.waitMedia({ users: [], agents: [], attachments: [] },
      { kind: "image", expectedCount, deadline: start + budget });
    let elapsed;
    const done = result.then(media => { elapsed = Date.now() - start; return media; });
    while (elapsed === undefined && Date.now() <= start + budget) {
      await new Promise(setImmediate);
      t.mock.timers.tick(700);
    }
    const media = await done;
    assert.equal(fetch.mock.callCount(), media.outputs.length);
    return { elapsed, count: media.outputs.length, incomplete: media.incomplete };
  };
  const partial = await read(4, 60_000);
  assert.equal(partial.count, 1);
  assert.equal(partial.incomplete, true);
  assert.ok(partial.elapsed >= 12_000 && partial.elapsed < 16_000);
  assert.deepEqual(await read(4, 2_100), { elapsed: 2_100, count: 1, incomplete: true });
  assert.deepEqual(await read(1, 60_000), { elapsed: 1_400, count: 1, incomplete: false });
  assert.equal((await read(1, 60_000, 1)).count, 2);
  assert.equal((await read(undefined, 60_000, 5)).count, 2);
});

test("006-C a saved gallery cannot be replaced by a sibling that shares only its first reply", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
  const page = new MusePage({ closed: false });
  const threadUrl = "https://muse.ai/thread/same-request";
  const savedRound = { threadUrl, messageId: "user", turn: 2, replyIds: ["shared", "target"] };
  let polls = 0;
  t.mock.method(page, "snapshot", async () => {
    const other = ++polls <= 4;
    return {
      href: threadUrl, users: [{ index: 0, id: "prior" }, { index: 2, id: "user" }],
      agents: [], stop: false,
      attachments: ["A", "B", "C", "D"].map((letter, i) => ({
        image: other && i ? "foreign-" + letter : letter,
        replyId: i === 0 ? "shared" : other ? "other" : "target",
        testId: "image", userIndex: 2, width: 800, height: 900,
      })),
    };
  });
  const fetch = t.mock.method(page, "fetchMedia", async source => ({ bytes: Buffer.from(source), mime: "image/png" }));
  const result = page.waitMedia({ users: [], agents: [], attachments: [] },
    { kind: "image", expectedCount: 4, deadline: Date.now() + 9_000, savedRound });
  for (let i = 0; i < 14; i++) {
    await new Promise(setImmediate);
    t.mock.timers.tick(700);
  }
  const media = await result;
  assert.deepEqual(fetch.mock.calls.map(call => call.arguments[0]), [..."ABCD"]);
  assert.deepEqual(media.replyIds, savedRound.replyIds);
  assert.equal(media.incomplete, false);
});

test("006-C a failed fourth download keeps its reply identity when a fork shares the first three", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
  const round = { threadUrl: "https://muse.ai/thread/partial", messageId: "user", turn: 1 };
  const read = async (savedRound, recovery = false) => {
    const page = new MusePage({ closed: false });
    let polls = 0;
    t.mock.method(page, "snapshot", async () => ({
      href: round.threadUrl, users: [{ index: 0, id: "user" }], agents: [], stop: false,
      // Switch immediately after the first failed download, then switch again
      // on reopening the thread. Neither read may fetch the sibling's D.
      attachments: ["A", "B", "C", ++polls <= 4 && (recovery || polls > 2) ? "foreign" : "D"].map(image => ({
        image, replyId: "reply-" + image, testId: "image", userIndex: 0, width: 900, height: 900,
      })),
    }));
    const fetch = t.mock.method(page, "fetchMedia", async source =>
      source === "D" && !recovery ? undefined : { bytes: Buffer.from(source), mime: "image/png" });
    const result = page.waitMedia({ users: [], agents: [], attachments: [] },
      { kind: "image", expectedCount: 4, deadline: Date.now() + 9_000, savedRound });
    for (let i = 0; i < 14; i++) {
      await new Promise(setImmediate);
      t.mock.timers.tick(700);
    }
    assert.ok(!fetch.mock.calls.some(call => call.arguments[0] === "foreign"));
    return result;
  };
  const first = await read(round);
  assert.deepEqual(first.outputs.map(item => item.bytes?.toString()), ["A", "B", "C", undefined]);
  const recovered = await read({ ...round, replyIds: first.replyIds }, true);
  assert.deepEqual(recovered.outputs.map(item => item.bytes?.toString()), [..."ABCD"]);
  assert.deepEqual(first.replyIds, ["reply-A", "reply-B", "reply-C", "reply-D"]);
});

test("an unreadable gallery member leaves its slot while its siblings are delivered", async t => {
  const page = new MusePage({ closed: false });
  const attachments = ["A", "B", "C"].map(image => ({
    image, video: "", testId: "image", width: 900, height: 900, userIndex: 0,
  }));
  t.mock.method(page, "snapshot", async () => ({ users: [{ index: 0 }], agents: [], attachments, stop: false }));
  const fetch = t.mock.method(page, "fetchMedia", async src =>
    src === "B" ? undefined : { bytes: Buffer.from(src), mime: "image/png" });
  const result = await page.waitMedia({ users: [], agents: [], attachments: [] },
    { kind: "image", deadline: Date.now() + 6500 });
  assert.deepEqual(result.outputs.map(row => row.bytes?.toString()), ["A", undefined, "C"]);
  assert.match(result.outputs[1].error, /补取/);
  assert.equal(fetch.mock.callCount(), 5);
});

test("an unknown ready state still produces something readable", () => {
  // The case that matters when Muse adds a state this build has never seen.
  const text = describeReadyState("something-new");
  assert.equal(typeof text, "string");
  assert.ok(text.length > 0);
});

/* ============================================================
 * a real browser through the plugin's own CDP layer
 * ========================================================== */

let browser;
let handle;
let home;

before(async () => {
  const { MuseBrowser, MusePaths } = await import("../lib/browser.js");
  home = mkdtempSync(join(tmpdir(), "muse-page-"));

  try {
    browser = new MuseBrowser({
      paths: new MusePaths(home).ensure(),
      getConfig: () => ({
        chromePath: "",
        headlessAfterLogin: true,
        debugPortBase: 19_970,
        idleReapSeconds: 0,
      }),
      log: () => {},
    });
    const opened = await browser.open("page-fns", { visible: false, url: "about:blank" });
    handle = opened.page;
  } catch (error) {
    /**
     * A browser that will not start means two different things depending on where it happens.
     *
     * Locally, it usually means Chrome is not installed, and blocking a contributor over that is wrong —
     * so the tests skip and say why.
     *
     * In CI it means the Chrome install step or the launch flags broke. Skipping there would let
     * `npm test` exit 0 while the entire page layer went untested, which is the failure mode a test suite
     * exists to prevent. So CI rethrows.
     */
    const reason = error instanceof Error ? error.message : String(error);
    if (process.env.CI === "true" || process.env.GITHUB_ACTIONS === "true") {
      throw new Error(
        `[page-functions] Chrome failed to start in CI (${reason}).` +
          " The page tests cover the code that breaks when Muse changes its markup; skipping them here" +
          " would report success while nothing was verified.",
      );
    }

    console.warn("\n[page-functions] no Chrome available, skipping the browser-backed tests");
    console.warn(`[page-functions] reason: ${reason}\n`);
    browser = undefined;
    handle = undefined;
  }
});

after(async () => {
  try {
    await browser?.closeAll("page-fns");
  } catch {
    /* disposable */
  }
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    /* disposable */
  }
});

/** Load a fixture with an explicit UTF-8 charset, then run one page-side function. */
async function run(html, fn, ...args) {
  const page = `<!doctype html><html><head><meta charset="utf-8"></head>${html}</html>`;
  await handle.navigate(`data:text/html;charset=utf-8,${encodeURIComponent(page)}`);
  const result = await handle.js(`((${fn.toString()})(...${JSON.stringify(args)}))`);
  // `undefined` crosses the bridge as null.
  return result === null ? undefined : result;
}

/* ---- pageReady ---- */

test("video metadata comes from the transferred file and decoding is optional", async t => {
  if (handle === undefined) return t.skip("no Chrome on this machine");
  const bytes = readFileSync(new URL("./fixtures/portrait-1s.webm", import.meta.url));
  const page = new MusePage(handle);
  const fetchVideo = data => page.fetchMedia("data:video/webm;base64," + data.toString("base64"), { kind: "video" });
  const media = await fetchVideo(bytes);
  assert.deepEqual(media.bytes, bytes);
  assert.deepEqual([media.width, media.height, media.durationSeconds], [32, 48, 1]);
  const bad = Buffer.from("no readable video header");
  const unknown = await fetchVideo(bad);
  assert.deepEqual(unknown.bytes, bad);
  assert.equal(unknown.width, undefined);
  assert.equal(unknown.durationSeconds, undefined);
  assert.equal(await handle.js("window.__museMediaCache === undefined"), true);
});

test("waitMedia waits past a sibling upload preview and delivers the assistant's bytes", async (t) => {
  if (handle === undefined) return t.skip("no Chrome on this machine");
  const baseline = await run("<body><main><textarea></textarea></main></body>", pageSnapshot);
  const [reference, preview, original] = await handle.js(`[1, 8, 64].map(size => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;
    return canvas.toDataURL('image/png');
  })`);
  const append = async (role, src) => {
    const message = `<div class="group/msg"><div class="hatch-chat-groupable-bubble ${role}">sample</div>` +
      `<div data-testid="hatch-chat-attachment-presentation-image"><img src="${src}"></div></div>`;
    await handle.js(`document.querySelector('main').insertAdjacentHTML('beforeend', ${JSON.stringify(message)});
      [...document.images].at(-1).decode()`);
  };
  await append("chat-user-bubble", reference);
  const page = new MusePage(handle);
  const snapshot = page.snapshot.bind(page);
  let samples = 0;
  t.mock.method(page, "snapshot", async (...args) => {
    samples++;
    if (samples === 2) await append("hatch-agent-bubble-bg", preview);
    if (samples === 3) await handle.js(`document.images[1].src=${JSON.stringify(original)};document.images[1].decode()`);
    return snapshot(...args);
  });
  const media = await page.waitMedia(baseline, { kind: "image", deadline: Date.now() + 5000 });
  assert.deepEqual(media.bytes, Buffer.from(original.split(",")[1], "base64"));
  assert.equal(media.width, 64);
  assert.ok(samples >= 4);
});

test("only saved Muse thread URLs can be reopened", () => {
  assert.equal(museThreadUrl("https://muse.ai/thread/work-1/?view=chat"), "https://muse.ai/thread/work-1");
  for (const url of [undefined, "/thread/id", "https://muse.ai/thread/new", "https://muse.ai/thread/new/",
    "https://other.test/thread/id", "https://user@muse.ai/thread/id", "https://muse.ai/thread/id/path"]) {
    assert.equal(museThreadUrl(url), undefined);
  }
});

test("a reopened conversation ignores delayed prior media and returns only this edit", async (t) => {
  if (!handle) return t.skip("no Chrome on this machine");
  const threadUrl = "https://muse.ai/thread/original";
  const revision = { threadUrl, turn: 1 };
  const html = '<body><main><textarea></textarea><button aria-label="Send">Send</button>' +
    '<div class="hatch-chat-groupable-bubble chat-user-bubble">原图</div>' +
    '<div class="group/msg" id="old"><div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg">好了</div>' +
    '<div data-testid="hatch-chat-attachment-presentation-image"><img></div></div></main></body>';
  await run(html, pageSnapshot);
  const page = new MusePage(handle);
  t.mock.method(page, "openThread", async ({ url }) => assert.equal(url, threadUrl));
  const read = page.snapshot.bind(page);
  t.mock.method(page, "snapshot", async deadline => ({ ...await read(deadline), href: threadUrl }));
  await page.openRevision(revision, ["原图"]);
  const baseline = await page.snapshot();
  // The local fixture has a different origin. The actual button must stay untouched.
  assert.equal((await page.sendOnce({ expectedPrompt: "", revision })).reason, "thread-changed");
  const [old, edited] = await handle.js(`[8, 16].map(size => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;
    return canvas.toDataURL('image/png');
  })`);
  await handle.js(`document.querySelector('main').insertAdjacentHTML('beforeend',
    '<div class="hatch-chat-groupable-bubble chat-user-bubble">改蓝</div>');
    document.querySelector('#old img').src = ${JSON.stringify(old)}; document.images[0].decode()`);
  let samples = 0;
  t.mock.method(page, "snapshot", async deadline => {
    if (++samples === 4) {
      await handle.js(`document.querySelector('main').insertAdjacentHTML('beforeend',
        '<div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg">已修改</div>' +
        '<div data-testid="hatch-chat-attachment-presentation-image"><img></div>');
        document.images[1].src = ${JSON.stringify(edited)}; document.images[1].decode()`);
    }
    return { ...await read(deadline), href: threadUrl };
  });
  const media = await page.waitMedia(baseline, { kind: "image", deadline: Date.now() + 6000, revision, expectedPrompt: "改蓝" });
  assert.deepEqual(media.bytes, Buffer.from(edited.split(",")[1], "base64"));
  assert.equal(media.threadUrl, threadUrl);
  assert.equal(media.turn, 2);
  await assert.rejects(page.openRevision(revision, ["原图"]), { code: "REVISION_UNAVAILABLE" });
});

test("a fresh draft changing IDs delivers the original from its own lightbox", async t => {
  if (!handle) return t.skip("no Chrome on this machine");
  const url = "https://muse.ai/thread/offline-lightbox";
  const html = `<meta charset="utf-8"><main><section data-message-item data-message-role="user" data-message-id="saved">
    <p class="hatch-chat-groupable-bubble chat-user-bubble">test image</p>
    <div data-testid="hatch-chat-attachment-presentation-image"><button data-pel-click="chat_media_click" onclick="window.wrong=true"><img></button></div>
    </section><section data-message-item data-message-role="assistant">
    <div data-testid="hatch-chat-attachment-presentation-image"><button data-pel-click="chat_media_click" id="output"><img></button></div>
    </section><section data-message-item data-message-role="assistant" hidden>
    <div data-testid="hatch-chat-attachment-presentation-image"><button data-pel-click="chat_media_click" onclick="window.wrong=true"><img></button></div>
    </section></main><script>function png(size){const c=document.createElement("canvas");c.width=size;c.height=size;return c.toDataURL()}
    const thumb=png(498); for(const img of document.images)img.src=thumb;
    window.original=png(900);
    output.onclick=()=>{const el=document.createElement("div");el.id="viewer";el.setAttribute("data-hatch-media-lightbox","true");
    el.setAttribute("role","dialog");el.innerHTML='<img class="object-contain"><img class="blurred"><button data-pel-click="media_close">close</button>';
    document.body.append(el);el.querySelector(".blurred").src=png(1400);el.querySelector(".object-contain").src=window.original;
    el.querySelector("button").onclick=()=>el.remove()};</script>`;
  await handle.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
  const off = handle.on("Fetch.requestPaused", event => {
    void handle.send("Fetch.fulfillRequest", { requestId: event.requestId, responseCode: 200,
      responseHeaders: [{ name: "Content-Type", value: "text/html; charset=utf-8" }], body: Buffer.from(html).toString("base64") });
  });
  try {
    await handle.navigate(url);
    const page = new MusePage(handle);
    const draft = { href: "https://muse.ai/thread/new", users: [], agents: [], attachments: [], tail: "" };
    const read = page.snapshot.bind(page);
    let polls = 0, anchor;
    t.mock.method(page, "snapshot", deadline => ++polls === 1 ?
      { ...draft, users: [{ index: 0, id: "optimistic", text: "test image" }] } : read(deadline));
    const result = await page.waitMedia(draft, { kind: "image", expectedPrompt: "test image",
      onRound: round => { anchor = round; }, deadline: Date.now() + 6500 });
    assert.deepEqual(anchor, { threadUrl: url, turn: 1, messageId: "saved" });
    assert.equal(result.previewOnly, false);
    assert.deepEqual(result.bytes, Buffer.from((await handle.js("window.original")).split(",")[1], "base64"));
    assert.equal(await handle.js("!window.wrong && !document.getElementById('viewer')"), true);
  } finally {
    off();
    await handle.send("Fetch.disable");
  }
});

test("four previews open sequentially even when the previous lightbox closes asynchronously", async t => {
  if (!handle) return t.skip("no Chrome on this machine");
  const url = "https://muse.ai/thread/offline-four-originals";
  const replies = ["a", "b", "c", "d"];
  const html = `<meta charset="utf-8"><main><section data-message-item data-message-role="user" data-message-id="saved">
    <p class="hatch-chat-groupable-bubble chat-user-bubble">four images</p></section>
    ${replies.map(id => `<section data-message-item data-message-role="assistant" data-message-id="${id}">
      <div data-testid="hatch-chat-attachment-presentation-image"><button data-pel-click="chat_media_click"><img></button></div>
      </section>`).join("")}</main><script>
    function png(size, color) {
      const c = document.createElement("canvas"); c.width = c.height = size;
      const ctx = c.getContext("2d"); ctx.fillStyle = color; ctx.fillRect(0,0,size,size); return c.toDataURL();
    }
    window.opened=[]; window.originals=[];
    document.querySelectorAll("main button").forEach((b,i)=>{
      const color = ["red","blue","green","black"][i];
      b.querySelector("img").src = png(498,color);
      originals.push(png(900,color));
      b.onclick=()=>{
        opened.push(i);
        const d=document.createElement("div"); d.id="viewer";
        d.setAttribute("data-hatch-media-lightbox","true"); d.setAttribute("role","dialog");
        d.innerHTML='<img class="object-contain"><button data-pel-click="media_close">close</button>';
        document.body.append(d); d.querySelector("img").src=originals[i];
        d.querySelector("button").onclick=()=>{d.dataset.state="closed";setTimeout(()=>d.remove(),250)};
      };
    });</script>`;
  await handle.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
  const off = handle.on("Fetch.requestPaused", event => {
    void handle.send("Fetch.fulfillRequest", { requestId: event.requestId, responseCode: 200,
      responseHeaders: [{ name: "Content-Type", value: "text/html; charset=utf-8" }], body: Buffer.from(html).toString("base64") });
  });
  try {
    await handle.navigate(url);
    const page = new MusePage(handle);
    const result = await page.waitMedia({ users: [], agents: [], attachments: [] }, {
      kind: "image", expectedCount: 4, deadline: Date.now() + 16000,
      savedRound: { threadUrl: url, messageId: "saved", turn: 1, replyIds: replies.slice(0, 2) },
    });
    assert.deepEqual(result.replyIds, replies);
    assert.deepEqual(await handle.js("window.opened"), [0, 1, 2, 3]);
    assert.equal(await handle.js("!!document.getElementById('viewer')"), false);
    assert.deepEqual(result.outputs.map(o => o.bytes.toString("base64")),
      (await handle.js("window.originals")).map(src => src.split(",")[1]));
  } finally {
    off();
    await handle.send("Fetch.disable");
  }
});

test("a virtualized conversation keeps turn 3's image when turn 4 arrives", async t => {
  if (!handle) return t.skip("no Chrome on this machine");
  const threadUrl = "https://muse.ai/thread/virtual";
  const user = (id, text, folded = false) =>
    `<section data-message-item data-message-role="user" data-message-id="${id}">` +
    (folded ? `<div style="height:20px"></div><span data-message-accessibility-surrogate>用户消息：${text}</span>`
      : `<div class="hatch-chat-groupable-bubble chat-user-bubble">你：${text}</div>`) + "</section>";
  const output = (text, src) => `<section data-message-item data-message-role="assistant">
    <div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg">${text}</div>
    <div data-testid="hatch-chat-attachment-presentation-image"><img src="${src}"></div></section>`;
  await run("<body><main><textarea></textarea></main></body>", pageSnapshot);
  const [old, own, other] = await handle.js(`[16,32,64].map(size => {
    const canvas = document.createElement("canvas"); canvas.width = canvas.height = size;
    return canvas.toDataURL("image/png");
  })`);
  const append = html => handle.js(`document.querySelector("main").insertAdjacentHTML("beforeend",${JSON.stringify(html)})`);
  await append(user("one", "原作", true) + user("two", "同一条提示") + output("好了", old) +
    '<button aria-label="Send" onclick="this.dataset.sent=1">Send</button>');
  const page = new MusePage(handle);
  t.mock.method(page, "openThread", async () => {});
  const read = page.snapshot.bind(page);
  t.mock.method(page, "snapshot", async deadline => ({ ...await read(deadline), href: threadUrl }));
  const revision = { threadUrl, turn: 2, messageId: "two" };
  await page.openRevision(revision, ["同一条提示"]);
  const baseline = await page.snapshot();
  assert.equal(baseline.users.length, 2);
  const fixtureUrl = await handle.js('location.origin + location.pathname');
  const send = messageId => page.sendOnce({ expectedPrompt: "", revision: { turn: 2, threadUrl: fixtureUrl, messageId } });
  assert.equal((await send("one")).reason, "thread-changed");
  assert.equal((await send("two")).fired, true);
  await handle.js('document.querySelector("[data-message-id=one]").remove()');
  await append(user("three", "同一条提示") + output("生成失败，正在重试", own));
  const delivery = await page.waitDelivery(baseline, { revision, expectedPrompt: "同一条提示", unknownMs: 500 });
  assert.deepEqual(delivery.round, { threadUrl, messageId: "three", turn: 3 });
  let samples = 0;
  t.mock.method(page, "snapshot", async deadline => {
    if (++samples === 2) {
      await handle.js('document.querySelector("[data-message-id=three]").innerHTML=' +
        JSON.stringify('<span data-message-accessibility-surrogate>用户消息：同一条提示</span>'));
      await append(user("four", "同一条提示") + output("本次生成失败", other) +
        '<button aria-label="Stop">Stop</button>');
    }
    return { ...await read(deadline), href: threadUrl };
  });
  const result = await page.waitMedia(baseline, { kind: "image", deadline: Date.now() + 4500,
    revision, expectedPrompt: "同一条提示", savedRound: delivery.round });
  assert.deepEqual(result.bytes, Buffer.from(own.split(",")[1], "base64"));
  assert.equal(result.messageId, "three");
  assert.equal(result.turn, 3);
});

test("a revision whose echoed ID changes must still match its parent, position and full prompt", async t => {
  if (!handle) return t.skip("no Chrome on this machine");
  await run('<main><section data-message-item data-message-role="user" data-message-id="parent">original</section>' +
    '<section data-message-item data-message-role="user" data-message-id="saved">change pose</section>' +
    '<section data-message-item data-message-role="assistant"><div data-testid="hatch-chat-attachment-presentation-image">' +
    '<img></div></section></main>', pageSnapshot);
  await handle.js('const c=document.createElement("canvas"); c.width=c.height=800; document.images[0].src=c.toDataURL(); document.images[0].decode()');
  const page = new MusePage(handle);
  const url = "https://muse.ai/thread/continued";
  const read = page.snapshot.bind(page);
  t.mock.method(page, "snapshot", async d => ({ ...await read(d), href: url }));
  const revision = { threadUrl: url, messageId: "parent", turn: 1 };
  const savedRound = { threadUrl: url, messageId: "temporary", turn: 2 };
  const baseline = { href: url, users: [{ index: 0, id: "parent" }], agents: [], attachments: [] };
  const wait = (overrides, budget) => page.waitMedia(baseline, {
    kind: "image", revision, savedRound, expectedPrompt: "change pose", deadline: Date.now() + budget, ...overrides,
  });
  let newRound;
  const result = await wait({ onRound: round => { newRound = round; } }, 4500);
  assert.deepEqual(newRound, { ...savedRound, messageId: "saved" });
  assert.equal(result.messageId, "saved");
  assert.equal(result.width, 800);
  // The first user message is no longer mounted. Both initial matching and
  // replacement of an optimistic ID must still persist the absolute turn.
  const fullBaseline = { ...baseline, users: [{ id: "first" }, ...baseline.users] };
  const foldedRevision = { ...revision, turn: 2 };
  for (const prior of [undefined, { ...savedRound, turn: 3 }]) {
    let checkpoint;
    const media = await page.waitMedia(fullBaseline, { kind: "image", revision: foldedRevision, savedRound: prior,
      expectedPrompt: "change pose", deadline: Date.now() + 4500, onRound: round => { checkpoint = round; } });
    assert.deepEqual(checkpoint, { threadUrl: url, messageId: "saved", turn: 3 });
    assert.equal(media.turn, 3);
  }
  for (const overrides of [{ expectedPrompt: "change" }, { revision: { ...revision, messageId: "another-parent" } }]) {
    await assert.rejects(wait(overrides, 250), { code: "MEDIA_TIMEOUT" });
  }
  await handle.js('document.querySelector("main").append(document.querySelector("[data-message-id=saved]").cloneNode(true)); document.querySelector("main").lastChild.dataset.messageId="later"');
  await assert.rejects(wait({}, 250), { code: "MEDIA_TIMEOUT" });
});

test("DSH returns the scoped Muse error card even when a preceding bubble still says generating", async t => {
  if (!handle) return t.skip("no Chrome on this machine");
  const baseline = await run("<body><main></main></body>", pageSnapshot);
  await handle.js(`document.querySelector("main").innerHTML =
    '<section data-message-item data-message-role="user" data-message-id="u">生成短片</section>' +
    '<section data-message-item data-message-role="assistant">' +
    '<div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg">正在生成</div>' +
    '<div role="alert">视频渲染失败，输入文件损坏。</div></section>'`);
  const page = new MusePage(handle);
  await assert.rejects(page.waitMedia(baseline, { kind: "video", expectedPrompt: "生成短片",
    deadline: Date.now() + 3500 }), e => e.code === "GENERATION_FAILED" && e.message.includes("输入文件损坏"));
});

test("read-only recovery finds the saved message among identical prompts and ignores unowned media", async t => {
  if (!handle) return t.skip("no Chrome on this machine");
  await run("<body><main></main></body>", pageSnapshot);
  const images = await handle.js(`[640,720].map(size => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = size;
    return canvas.toDataURL("image/png");
  })`);
  const html = images.map((src, i) => `<section data-message-item data-message-role="user" data-message-id="m${i}">
    <span data-message-accessibility-surrogate>用户消息：相同的提示</span></section>
    <section data-message-item data-message-role="assistant"><div data-testid="hatch-chat-attachment-presentation-image">
    <img src="${src}"></div></section>`).join("");
  await handle.js(`document.querySelector("main").innerHTML=${JSON.stringify(html)};
    Promise.all([...document.images].map(img => img.decode()))`);
  const page = new MusePage(handle);
  const url = "https://muse.ai/thread/readonly";
  const snapshot = page.snapshot.bind(page);
  t.mock.method(page, "snapshot", async d => ({ ...await snapshot(d), href: url }));
  t.mock.method(page, "sendOnce", () => assert.fail("recovery must never send"));
  const read = (id, budget) => page.waitMedia({ attachments: [], agents: [], users: [] }, {
    kind: "image", savedRound: { threadUrl: url, messageId: id }, deadline: Date.now() + budget });
  const media = await read("m0", 4000);
  assert.equal(media.width, 640);
  assert.equal(media.messageId, "m0");
  assert.deepEqual(media.bytes, Buffer.from(images[0].split(",")[1], "base64"));
  await assert.rejects(read("missing", 250), { code: "MEDIA_TIMEOUT" });
});

test("a retry or another turn's failure cannot terminate the pending image", async t => {
  const page = new MusePage({ closed: false });
  const href = "https://muse.ai/thread/test-error";
  const baseline = { href, users: [], agents: [], attachments: [] };
  const users = [{ index: 0, text: "my prompt", id: "mine" }, { index: 3, text: "other", id: "other" }];
  let polls = 0;
  t.mock.method(page, "snapshot", () => {
    const text = ++polls <= 2 ? "上次生成失败，我正在重试。" : "渲染失败，解码器无法读取文件。";
    return { ...baseline, users, agents: [{ index: 1, text }, { index: 4, text: "Video generation is not available in your country" }],
      tail: "too many requests", stop: true };
  });
  await assert.rejects(page.waitMedia(baseline, { kind: "image", expectedPrompt: "my prompt",
    deadline: Date.now() + 5500 }), error => error.code === "GENERATION_FAILED" && error.message.includes("解码器"));
  assert.equal(polls, 4);
});

test("an undecodable 0×0 image stops at the media deadline", async (t) => {
  const page = new MusePage({ closed: false });
  const baseline = { agents: [], attachments: [], tail: "" };
  let polls = 0;
  t.mock.method(page, "snapshot", async () => {
    if (++polls > 1) throw new Error("polled again after the deadline");
    return { ...baseline, tail: "loading preview", attachments: [
      { image: "blob:pending", video: "", testId: "image", width: 0, height: 0 },
    ] };
  });
  const fetch = t.mock.method(page, "fetchMedia", () => assert.fail("fetched an undecoded image"));
  await assert.rejects(page.waitMedia(baseline, { kind: "image", deadline: Date.now() + 65 }),
    { code: "MEDIA_TIMEOUT", diagnosticTail: "loading preview" });
  assert.equal(fetch.mock.callCount(), 0);
});

test("media send checks the whole composer, including edits of equal length", async (t) => {
  if (!handle) return t.skip("no Chrome on this machine");
  const expectedPrompt = "请独立生成。\r\n\r\n@audio88 烟紫卡带 🎮，4096 × 4096，PNG，sRGB。";
  const page = new MusePage(handle);
  await run('<body><textarea></textarea><button aria-label="Send" onclick="window.sent++">Send</button></body>',
    () => { window.sent = 0; });
  await page.setPrompt(expectedPrompt);
  for (const altered of [expectedPrompt.replace("PNG", "JPG"), expectedPrompt.slice(0, -9)]) {
    await handle.js("document.querySelector('textarea').value = " + JSON.stringify(altered));
    assert.equal((await page.sendOnce({ expectedPrompt })).fired, false);
  }
  assert.equal(await handle.js("window.sent"), 0);
  await page.setPrompt(expectedPrompt);
  assert.equal((await page.sendOnce({ expectedPrompt })).fired, true);
  assert.equal(await handle.js("window.sent"), 1);
  await handle.js("document.querySelector('button').remove();document.querySelector('textarea').value='partial'");
  assert.equal((await page.sendOnce({ expectedPrompt })).fired, false, "a mismatch also prevents Enter");
});

test("pageReady reports a missing composer", async (t) => {
  if (handle === undefined) return t.skip("no Chrome on this machine");
  assert.equal(await run("<body><p>nothing</p></body>", pageReady), "no-composer");
});

test("pageReady reports an unhydrated shell", async (t) => {
  if (handle === undefined) return t.skip("no Chrome on this machine");
  const html = '<body><div data-hatch-shell-hydration-state="pending"></div><textarea></textarea></body>';
  assert.equal(await run(html, pageReady), "hydrating");
});

test("pageReady reports a connecting body", async (t) => {
  if (handle === undefined) return t.skip("no Chrome on this machine");
  // The status line lives outside the transcript; the matcher only looks there now.
  const html =
    '<body><div data-hatch-shell-hydration-state="hydrated"></div><textarea></textarea>' +
    '<div role="status">Connecting...</div></body>';
  assert.equal(await run(html, pageReady), "connecting");
});

test("pageReady is not fooled by the phrase appearing in the transcript", async (t) => {
  if (handle === undefined) return t.skip("no Chrome on this machine");
  // A user quoting the status, or an earlier reply mentioning it, must not pin the account at "connecting"
  // for the rest of the session.
  const html = [
    "<body>",
    '<div data-hatch-shell-hydration-state="hydrated"></div>',
    "<textarea></textarea>",
    '<div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg">页面显示 Connecting... 的时候就是在连</div>',
    "</body>",
  ].join("");
  assert.equal(await run(html, pageReady), "ready", "a transcript mention is not a status notice");
});

test("pageReady reports a disabled input", async (t) => {
  if (handle === undefined) return t.skip("no Chrome on this machine");
  const html =
    '<body><div data-hatch-shell-hydration-state="hydrated"></div><textarea disabled></textarea></body>';
  assert.equal(await run(html, pageReady), "input-disabled");
});

test("pageReady says ready only when everything lines up", async (t) => {
  if (handle === undefined) return t.skip("no Chrome on this machine");
  const html = '<body><div data-hatch-shell-hydration-state="hydrated"></div><textarea></textarea></body>';
  assert.equal(await run(html, pageReady), "ready");
});

/* ---- pageSnapshot ---- */

test("pageSnapshot separates user bubbles from agent bubbles", async (t) => {
  if (handle === undefined) return t.skip("no Chrome on this machine");
  const html = [
    "<body><main>",
    '<div class="hatch-chat-groupable-bubble chat-user-bubble">用户说的话</div>',
    '<div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg">助手说的话</div>',
    "</main></body>",
  ].join("");
  const snapshot = await run(html, pageSnapshot);
  assert.equal(snapshot.users.length, 1);
  assert.equal(snapshot.agents.length, 1);
  assert.match(snapshot.users[0].text, /用户/);
  assert.match(snapshot.agents[0].text, /助手/);
});

test("pageSnapshot reports no stop control when idle", async (t) => {
  if (handle === undefined) return t.skip("no Chrome on this machine");
  const snapshot = await run("<body><main></main></body>", pageSnapshot);
  assert.equal(snapshot.stop, false);
});

test("pageSnapshot sees a visible stop control while generating", async (t) => {
  if (handle === undefined) return t.skip("no Chrome on this machine");
  const html =
    '<body><main><button data-testid="hatch-composer-stop-button" style="display:block">Stop</button></main></body>';
  const snapshot = await run(html, pageSnapshot);
  assert.equal(snapshot.stop, true);
});

test("pageSnapshot ignores a hidden stop control", async (t) => {
  if (handle === undefined) return t.skip("no Chrome on this machine");
  // Muse keeps the node mounted and hides it; reading that as "generating" makes the plugin wait for a
  // task that already finished.
  const html =
    '<body><main><button data-testid="hatch-composer-stop-button" style="display:none">Stop</button></main></body>';
  const snapshot = await run(html, pageSnapshot);
  assert.equal(snapshot.stop, false);
});

test("pageSnapshot carries the tail a timeout message quotes", async (t) => {
  if (handle === undefined) return t.skip("no Chrome on this machine");
  const snapshot = await run("<body><main>生成中</main><div>视频生成在你的地区不可用</div></body>", pageSnapshot);
  assert.match(snapshot.tail, /地区不可用/);
});

/* ---- pageRoundAttachments ---- */

test("an image inside the bubble counts once, not twice", async (t) => {
  if (handle === undefined) return t.skip("no Chrome on this machine");
  // The container encloses the bubble, so the same node is reachable from both. Counting it twice was a
  // real defect: the attachment check cited evidence that did not exist.
  const html = [
    "<body><main>",
    '<div class="group/msg flex" id="container">',
    '<div class="hatch-chat-groupable-bubble chat-user-bubble">',
    "<span>你：</span><div>生成一张图</div>",
    '<img alt="one.png" width="32" height="32">',
    "</div>",
    '<div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg">好的</div>',
    "</div></main></body>",
  ].join("");

  const evidence = await run(html, pageRoundAttachments, "生成一张图");
  assert.ok(evidence !== undefined, "the round must be found");
  assert.equal(evidence.count, 1, "one nested image must not be counted as two");
});

test("two thumbnails in the container count as two", async (t) => {
  if (handle === undefined) return t.skip("no Chrome on this machine");
  const html = [
    "<body><main>",
    '<div class="group/msg flex" id="container">',
    '<div class="hatch-chat-groupable-bubble chat-user-bubble"><div>生成一张图</div></div>',
    '<img alt="a.png" width="32" height="32">',
    '<img alt="b.png" width="32" height="32">',
    "</div></main></body>",
  ].join("");

  const evidence = await run(html, pageRoundAttachments, "生成一张图");
  assert.ok(evidence !== undefined);
  assert.equal(evidence.count, 2);
});

test("a message whose text differs from the prompt is not attributed", async (t) => {
  if (handle === undefined) return t.skip("no Chrome on this machine");
  // Attributing the wrong message would make the plugin claim an upload it never made.
  const html = [
    "<body><main>",
    '<div class="group/msg flex" id="container">',
    '<div class="hatch-chat-groupable-bubble chat-user-bubble">',
    "<div>完全不相关的话</div>",
    '<img alt="x.png" width="32" height="32">',
    "</div></div></main></body>",
  ].join("");

  const evidence = await run(html, pageRoundAttachments, "生成一张图");
  const count = evidence === undefined ? 0 : evidence.count;
  assert.equal(count, 0, "a different message must not be attributed");
});

test("the same prompt sent twice resolves to the most recent round", async (t) => {
  if (handle === undefined) return t.skip("no Chrome on this machine");
  /**
   * This is the behaviour that replaced "exactly one match".
   *
   * Before, a second message with the same text made the lookup return null — so a resend or a retry could
   * never confirm its own upload, and the evidence was silently missing rather than wrong. The fixture gives
   * the two rounds different attachment counts so the assertion can tell which one was read: if it still
   * required a unique match it would return nothing, and if it took the first it would report 1.
   */
  const html = [
    "<body><main>",
    // Earlier round: one image.
    '<div class="group/msg flex" id="first">',
    '<div class="hatch-chat-groupable-bubble chat-user-bubble">',
    "<span>你：</span><div>生成一张图</div>",
    '<img alt="old.png" width="32" height="32">',
    "</div>",
    '<div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg">第一轮</div>',
    "</div>",
    // Later round, same prompt: two images.
    '<div class="group/msg flex" id="second">',
    '<div class="hatch-chat-groupable-bubble chat-user-bubble">',
    "<span>你：</span><div>生成一张图</div>",
    "</div>",
    '<img alt="new-a.png" width="32" height="32">',
    '<img alt="new-b.png" width="32" height="32">',
    "</div>",
    "</main></body>",
  ].join("");

  const evidence = await run(html, pageRoundAttachments, "生成一张图");
  assert.ok(evidence !== undefined, "a repeated prompt must still resolve, not return null");
  assert.equal(evidence.count, 2, "it must read the most recent round, which has two attachments");
});

test("a repeated prompt with no attachment in the newest round reports zero, not the older count", async (t) => {
  if (handle === undefined) return t.skip("no Chrome on this machine");
  // The complement of the test above: taking the last round must not fall back to an earlier one, or a task
  // with no upload would inherit the previous round's attachments as evidence.
  const html = [
    "<body><main>",
    '<div class="group/msg flex" id="first">',
    '<div class="hatch-chat-groupable-bubble chat-user-bubble">',
    "<div>生成一张图</div>",
    '<img alt="old.png" width="32" height="32">',
    "</div></div>",
    '<div class="group/msg flex" id="second">',
    '<div class="hatch-chat-groupable-bubble chat-user-bubble">',
    "<div>生成一张图</div>",
    "</div></div>",
    "</main></body>",
  ].join("");

  const evidence = await run(html, pageRoundAttachments, "生成一张图");
  // Either the newest round is found with zero attachments, or there is nothing to report — never 1.
  const count = evidence === undefined ? 0 : evidence.count;
  assert.equal(count, 0, "the newest round has no attachments, so the older count must not leak in");
});

test("Stage 06: synthetic local Chrome pages distinguish video timeout stages without leaking URLs or IDs", async (t) => {
  if (handle === undefined) return t.skip("no Chrome on this machine");
  const url = "https://muse.ai/thread/synthetic-vid-diag";
  const secretSrc = "https://secret-media.example.test/private-clip-999.mp4?token=abc123";
  const userTurn = (id, inner = "") =>
    `<div data-message-item data-message-role="user" data-message-id="${id}"><div class="hatch-chat-groupable-bubble chat-user-bubble">prompt ${id}</div>${inner}</div>`;
  const assistantTurn = (id, inner = "") =>
    `<section data-message-item data-message-role="assistant" data-message-id="${id}">${inner}</section>`;
  const videoNode = (src = "", testId = "hatch-chat-attachment-presentation-video") =>
    `<div data-testid="${testId}"><video${src ? ` src="${src}"` : ""}></video></div>`;

  const runScenario = async (html, { overrideAttachments, fetchImpl, savedRound = { threadUrl: url, messageId: "u-cur", turn: 2 } } = {}) => {
    await run(`<body><main>${html}</main></body>`, pageSnapshot);
    const page = new MusePage(handle);
    const origSnap = page.snapshot.bind(page);
    t.mock.method(page, "snapshot", async (deadline) => {
      const snap = await origSnap(deadline);
      return {
        ...snap,
        href: url,
        ...(overrideAttachments ? { attachments: overrideAttachments(snap.attachments) } : {}),
      };
    });
    if (fetchImpl) {
      t.mock.method(page, "fetchMedia", fetchImpl);
    }
    let caught;
    try {
      await page.waitMedia({ users: [], agents: [], attachments: [] }, {
        kind: "video",
        savedRound,
        deadline: Date.now() + 2_200,
      });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, "expected MEDIA_TIMEOUT");
    assert.equal(caught.code, "MEDIA_TIMEOUT");
    assert.ok(caught.mediaDiagnostic, "expected concise mediaDiagnostic on video timeout");
    // Ensure zero leakage of secret URL, token, thread ID, message ID, or email in diagnostic block
    const diagBracket = caught.message.match(/\[stage=[^\]]+\]/)?.[0] ?? "";
    assert.ok(diagBracket.length > 0, "timeout message must include concise stage bracket");
    assert.doesNotMatch(diagBracket, /secret-media|private-clip|token=abc123|synthetic-vid-diag|u-cur|u-old|@/);
    return caught;
  };

  // 1) No player appeared
  const noPlayer = await runScenario(
    userTurn("u-old") + userTurn("u-cur") + assistantTurn("a-cur", "<div>Rendering...</div>"),
  );
  assert.equal(noPlayer.mediaDiagnostic.stage, "no-player");
  assert.equal(noPlayer.mediaDiagnostic.turn, 0);
  assert.equal(noPlayer.mediaDiagnostic.foreign, 0);
  assert.match(noPlayer.message, /未出现新的视频播放器/);

  // 2) Player element exists in current turn, but has no src/currentSrc
  const noSource = await runScenario(
    userTurn("u-old") + userTurn("u-cur") + assistantTurn("a-cur", videoNode("")),
  );
  assert.equal(noSource.mediaDiagnostic.stage, "player-no-source");
  assert.equal(noSource.mediaDiagnostic.turn, 1);
  assert.match(noSource.message, /已出现播放器但无可用视频源/);

  // 3a) Candidate attribution mismatch — video belongs to an earlier turn
  const wrongTurn = await runScenario(
    userTurn("u-old") + assistantTurn("a-old", videoNode(secretSrc)) + userTurn("u-cur") + assistantTurn("a-cur", "<div>Wait</div>"),
  );
  assert.equal(wrongTurn.mediaDiagnostic.stage, "attribution-mismatch");
  assert.equal(wrongTurn.mediaDiagnostic.turn, 0);
  assert.equal(wrongTurn.mediaDiagnostic.foreign, 1);
  assert.match(wrongTurn.message, /归属与本轮不符/);

  // 3b) Candidate attribution mismatch — video is inside the user bubble
  const inUser = await runScenario(
    userTurn("u-old") + userTurn("u-cur", videoNode(secretSrc)) + assistantTurn("a-cur", "<div>Wait</div>"),
  );
  assert.equal(inUser.mediaDiagnostic.stage, "attribution-mismatch");
  assert.equal(inUser.mediaDiagnostic.turn, 0);
  assert.equal(inUser.mediaDiagnostic.foreign, 1);

  // 4a) Player has src, but dimensions remain 0x0 (unsettled) — never fetched
  const unsettled = await runScenario(
    userTurn("u-old") + userTurn("u-cur") + assistantTurn("a-cur", videoNode(secretSrc)),
    {
      fetchImpl: () => assert.fail("unsettled 0x0 video must not be fetched"),
    },
  );
  assert.equal(unsettled.mediaDiagnostic.stage, "size-unsettled");
  assert.equal(unsettled.mediaDiagnostic.tries, 0);
  assert.ok(unsettled.mediaDiagnostic.unsettled >= 1);

  // 4b) Player has settled dimensions, fetchMedia fails and exhausts retry budget (MAX_FETCH_ATTEMPTS = 3)
  let failedReads = 0;
  const fetchFailed = await runScenario(
    userTurn("u-old") + userTurn("u-cur") + assistantTurn("a-cur", videoNode(secretSrc)),
    {
      overrideAttachments: (rows) => rows.map((r) => ({ ...r, width: 640, height: 360 })),
      fetchImpl: async function () {
        failedReads += 1;
        this.lastMediaFetchCode = "http-4xx";
        return undefined;
      },
    },
  );
  assert.equal(failedReads, 3, "video fetch must honor MAX_FETCH_ATTEMPTS=3 retry budget");
  assert.equal(fetchFailed.mediaDiagnostic.stage, "fetch-failed");
  assert.equal(fetchFailed.mediaDiagnostic.tries, 3);
  assert.equal(fetchFailed.mediaDiagnostic.failed, 3);
  assert.equal(fetchFailed.mediaDiagnostic.exhausted, 1);
  assert.equal(fetchFailed.mediaDiagnostic.fetch, "http-4xx");

  // 5) Unsupported format — server returns text/html or image/png even on a .mp4 URL
  let formatReads = 0;
  const unsupported = await runScenario(
    userTurn("u-old") + userTurn("u-cur") + assistantTurn("a-cur", videoNode(secretSrc)),
    {
      overrideAttachments: (rows) => rows.map((r) => ({ ...r, width: 640, height: 360 })),
      fetchImpl: async () => {
        formatReads += 1;
        return { bytes: Buffer.from("<html>blocked</html>"), mime: "text/html", size: 20, receivedAt: Date.now() };
      },
    },
  );
  assert.equal(formatReads, 3);
  assert.equal(unsupported.mediaDiagnostic.stage, "unsupported-format");
  assert.equal(unsupported.mediaDiagnostic.format, 3);
  assert.equal(unsupported.mediaDiagnostic.exhausted, 1);
  assert.match(unsupported.message, /取回的文件类型与请求不一致/);
});
