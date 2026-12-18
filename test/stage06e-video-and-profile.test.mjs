// Stage 06E offline synthetic Chrome & runtime integration tests:
// - Video card detection (including hidden decorative posters & delayed posters),
//   video-card-no-player diagnostics, lightbox video retrieval, unrelated 480x480
//   videos outside lightbox, pre-existing dialogs & mid-read switch rejection,
//   inline video compatibility, recover-task with repo WebM/MP4 samples (0 sends),
//   and image preview rescan order preservation.
// - Muse "Add your full name" / 「添加你的全名」 modal detection & independent
//   `autoSubmitRandomName` setting (default on, explicit false persists across
//   restart, mid-flight toggle off, multi-account isolation, concurrency coalescing,
//   prefilled input preservation, reversed label order, ZH/EN modals, identity
//   switch guard, anti-double-submit across re-render/timeout/restart, manual
//   escalation for ID/real-name/consent/checkbox/unexpected fields, zero leakage
//   of generated names, and exact pre-send / post-send / rescan prompts & send counts).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";

import { MuseBrowser, MusePaths, locateChrome } from "../lib/browser.js";
import { MusePage } from "../lib/muse.js";
import {
  handleProfileGate,
  pageInspectProfileGate,
  PROFILE_GATE_POST_SEND_MESSAGE,
  PROFILE_GATE_PRE_SEND_MESSAGE,
  PROFILE_GATE_RESCAN_MESSAGE,
  ProfileGateLedger,
} from "../lib/profile-gate.js";
import { apply } from "../index.js";
import { TASK_STATE, TaskStore } from "../lib/store.js";

function mountPlugin(home, initialConfig = {}, accounts = [], tasks = []) {
  const root = join(home, "muse-media");
  mkdirSync(root, { recursive: true });
  if (accounts.length || !existsSync(join(root, "state.json"))) {
    writeFileSync(join(root, "state.json"), JSON.stringify({ selectedId: accounts[0]?.id, accounts }));
  }
  if (tasks.length || !existsSync(join(root, "tasks.json"))) {
    writeFileSync(join(root, "tasks.json"), JSON.stringify({ version: 1, tasks }));
  }
  const configValues = { homeDir: home, autoRefreshQuotaSeconds: 0, idleReapSeconds: 0, ...initialConfig };
  const tools = new Map();
  const routes = new Map();
  const cleanups = [];
  const settingsEntry = { options: { id: "muse-media", name: "dsh-muse-media" } };
  const services = {
    configEditor: {
      entries: () => [settingsEntry],
      edit: async (_entry, cb) => {
        Object.assign(configValues, cb(configValues));
      },
    },
    connection: { requestRejection: () => undefined },
    webServer: { register(def) { routes.set(def.path, def.handler); } },
    tools: { register(def) { tools.set(def.name, def); } },
    attachments: {
      imageLimits: { mediaTypes: ["image/png", "image/webp", "image/jpeg"] },
      saveImage: async () => ({ attachmentId: "sha256:saved", mediaType: "image/png", bytes: 64, width: 498, height: 498 }),
    },
  };
  const ctx = {
    get: (name) => services[name],
    inject: (_deps, fn) => fn(ctx),
    effect: (fn) => cleanups.push(fn()),
    logger: () => ({ info: () => {}, warn: () => {}, error: () => {} }),
  };
  apply(ctx, configValues);

  const callRoute = async (path, { method = "GET", body, headers = {}, query = {} } = {}) => {
    const handler = routes.get(path);
    assert.ok(handler, `missing route ${path}`);
    const qs = Object.keys(query).length
      ? "?" + Object.entries(query).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&")
      : "";
    let status = 200;
    const chunks = [];
    const req = body instanceof Readable
      ? Object.assign(body, {
          method,
          url: path + qs,
          headers: { host: "localhost", "content-type": "application/octet-stream", ...headers },
          socket: { localAddress: "127.0.0.1", remoteAddress: "127.0.0.1" },
        })
      : Object.assign(
          Readable.from(body === undefined ? [] : [Buffer.from(typeof body === "string" ? body : JSON.stringify(body))]),
          {
            method,
            url: path + qs,
            headers: { host: "localhost", "content-type": "application/json", ...headers },
            socket: { localAddress: "127.0.0.1", remoteAddress: "127.0.0.1" },
          },
        );
    const res = {
      statusCode: 200,
      setHeader() {},
      writeHead(code) { status = code; this.statusCode = code; },
      end(chunk) { if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))); },
    };
    await handler(req, res);
    const raw = Buffer.concat(chunks).toString("utf8");
    return { status: res.statusCode ?? status, body: raw ? JSON.parse(raw) : undefined };
  };

  return {
    root,
    configValues,
    tools,
    callRoute,
    accounts: () => callRoute("/plugins/dsh-muse-media/accounts"),
    action: (payload) => callRoute("/plugins/dsh-muse-media/accounts/action", { method: "POST", body: payload }),
    tasks: () => new TaskStore(join(root, "tasks.json")).load(),
    close: () => { for (const fn of cleanups) fn?.(); },
  };
}

const SAMPLE_WEBM = readFileSync("test/fixtures/portrait-1s.webm");
const SAMPLE_MP4 = readFileSync("docs/examples/crystal-waveform-avatar.mp4");

let chromeBrowser;
let chromeHome;
let tab;
let fulfillHtml = "";
let stopIntercept;

before(async () => {
  if (!locateChrome().path) return;
  chromeHome = mkdtempSync(join(tmpdir(), "muse-06e-chrome-"));
  chromeBrowser = new MuseBrowser({
    paths: new MusePaths(chromeHome).ensure(),
    getConfig: () => ({ idleReapSeconds: 0, debugPortBase: 19984 }),
  });
  const opened = await chromeBrowser.open("offline-06e", { url: "about:blank", visible: false });
  tab = opened.page;
  await tab.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
  stopIntercept = tab.on("Fetch.requestPaused", (event) => {
    const reqUrl = event.request?.url || "";
    if (reqUrl.endsWith("/api/session")) {
      void tab.send("Fetch.fulfillRequest", {
        requestId: event.requestId,
        responseCode: 200,
        responseHeaders: [{ name: "Content-Type", value: "application/json" }],
        body: Buffer.from(JSON.stringify({ status: "active", vm_id: "vm-06e" })).toString("base64"),
      });
      return;
    }
    void tab.send("Fetch.fulfillRequest", {
      requestId: event.requestId,
      responseCode: 200,
      responseHeaders: [{ name: "Content-Type", value: "text/html; charset=utf-8" }],
      body: Buffer.from(fulfillHtml).toString("base64"),
    });
  });
});

after(async () => {
  stopIntercept?.();
  await chromeBrowser?.closeAll();
  if (chromeHome) rmSync(chromeHome, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
});

async function mountMusePage(url, html) {
  fulfillHtml = `<!doctype html><meta charset="utf-8"><body>${html}</body>`;
  await tab.navigate(url);
}

function makeCanvasPosterScript(selector = "img", size = 498) {
  return `(() => {
    const c = document.createElement("canvas");
    c.width = c.height = ${size};
    const data = c.toDataURL("image/webp");
    for (const img of document.querySelectorAll(${JSON.stringify(selector)})) img.src = data;
    return Promise.all([...document.querySelectorAll(${JSON.stringify(selector)})].map(i => i.decode().catch(() => {})));
  })()`;
}

function makeBlobVideoScript(bytes, mime) {
  const b64 = bytes.toString("base64");
  return `(() => {
    const bin = atob(${JSON.stringify(b64)});
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return URL.createObjectURL(new Blob([arr], { type: ${JSON.stringify(mime)} }));
  })()`;
}

/* ============================================================
 * 1. Video card detection, lightbox retrieval, and safety guards
 * ========================================================== */

test("06E video card: normal display, hidden poster, unrelated 480x480 videos, and lightbox MP4 retrieval", async (t) => {
  if (!tab) return t.skip("no Chrome on this machine");
  const url = "https://muse.ai/thread/vid-card-ok";
  const page = new MusePage(tab);

  for (const hiddenPoster of [false, true]) {
    await mountMusePage(
      url,
      `
      <div id="bg-noise">
        <video id="unrelated-1" width="480" height="480" src="blob:https://muse.ai/unrelated-1"></video>
        <video id="unrelated-2" width="480" height="480" src="blob:https://muse.ai/unrelated-2"></video>
      </div>
      <main>
        <div data-message-item data-message-role="user" data-message-id="u1">Make a 4s video</div>
        <div data-message-item data-message-role="assistant" data-message-id="a1">
          <button id="share-btn" type="button">Share</button>
          <button id="edit-btn" type="button">Edit</button>
          <div data-testid="hatch-chat-attachment-presentation-video">
            <div role="button" data-hatch-thread-media data-hatch-video-wrapper data-hatch-video-ready="false" data-hatch-video-poster aria-label="打开视频.mp4">
              <img ${hiddenPoster ? 'aria-hidden="true"' : ""}>
              <span>0:04</span>
            </div>
          </div>
        </div>
      </main>
      `,
    );
    await tab.js(makeCanvasPosterScript("main img", 498));
    await tab.js(`(() => {
      window.__cardClicks = 0;
      window.__noiseClicks = 0;
      window.__closedIds = [];
      document.getElementById("share-btn").addEventListener("click", () => window.__noiseClicks++);
      document.getElementById("edit-btn").addEventListener("click", () => window.__noiseClicks++);
      const bin = atob(${JSON.stringify(SAMPLE_MP4.toString("base64"))});
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      const blobUrl = URL.createObjectURL(new Blob([arr], { type: "video/mp4" }));
      const card = document.querySelector('[data-hatch-video-wrapper][data-hatch-thread-media]');
      card.addEventListener("click", () => {
        window.__cardClicks++;
        const dlg = document.createElement("div");
        dlg.id = "lb-video-1";
        dlg.setAttribute("role", "dialog");
        dlg.setAttribute("data-hatch-media-lightbox", "true");
        dlg.dataset.state = "open";
        dlg.style.cssText = "position:fixed;inset:0;width:600px;height:400px;background:#000;";
        dlg.innerHTML = '<button data-pel-click="media_close">Close</button><div data-hatch-video-wrapper><video width="1280" height="720"></video></div>';
        dlg.querySelector("video").src = blobUrl;
        dlg.querySelector('button[data-pel-click="media_close"]').addEventListener("click", () => {
          window.__closedIds.push(dlg.id);
          dlg.remove();
        });
        document.body.appendChild(dlg);
      });
    })()`);

    const snap = await page.snapshot();
    assert.equal(snap.attachments.length, 1, `hiddenPoster=${hiddenPoster}: visible video card must not be dropped`);
    assert.equal(snap.attachments[0].hasVideoCard, true);
    assert.equal(snap.attachments[0].posterReady, true);
    assert.equal(snap.attachments[0].image, "", "video poster must never be exposed as an image output");

    const media = await page.waitMedia(
      { users: [], agents: [], attachments: [] },
      { kind: "video", savedRound: { threadUrl: url, messageId: "u1", turn: 1 }, deadline: Date.now() + 8_000 },
    );
    assert.equal(media.kind, "video");
    assert.equal(media.mime, "video/mp4");
    assert.ok(media.bytes.equals(SAMPLE_MP4), "must fetch exact MP4 bytes from target lightbox, ignoring unrelated 480x480 videos");
    assert.equal(await tab.js("window.__cardClicks"), 1);
    assert.equal(await tab.js("window.__noiseClicks"), 0, "must never click share/edit buttons");
    assert.deepEqual(await tab.js("window.__closedIds"), ["lb-video-1"], "must close only the lightbox it opened");
    assert.equal(await tab.js("document.querySelectorAll('[role=\"dialog\"]').length"), 0);
  }
});

test("06E video card: delayed poster & loading placeholder never trigger premature clicks, then succeed while data-hatch-video-ready=false", async (t) => {
  if (!tab) return t.skip("no Chrome on this machine");
  const url = "https://muse.ai/thread/vid-card-delayed";
  const page = new MusePage(tab);

  await mountMusePage(
    url,
    `
    <main>
      <div data-message-item data-message-role="user" data-message-id="u1">Delayed poster test</div>
      <div data-message-item data-message-role="assistant" data-message-id="a1">
        <div data-testid="hatch-chat-attachment-presentation-video">
          <div data-testid="chat-video-placeholder" class="chat-video-loading">Loading...</div>
          <div role="button" data-hatch-thread-media data-hatch-video-wrapper data-hatch-video-ready="false" data-hatch-video-poster aria-label="打开视频.webm">
            <img aria-hidden="true">
          </div>
        </div>
      </div>
    </main>
    `,
  );

  await tab.js(`(() => {
    window.__clicks = 0;
    const bin = atob(${JSON.stringify(SAMPLE_WEBM.toString("base64"))});
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    const blobUrl = URL.createObjectURL(new Blob([arr], { type: "video/webm" }));
    const card = document.querySelector('[data-hatch-video-wrapper][data-hatch-thread-media]');
    card.addEventListener("click", () => {
      window.__clicks++;
      const dlg = document.createElement("div");
      dlg.id = "lb-delayed";
      dlg.setAttribute("role", "dialog");
      dlg.setAttribute("data-hatch-media-lightbox", "true");
      dlg.dataset.state = "open";
      dlg.style.cssText = "position:fixed;inset:0;width:400px;height:300px;";
      dlg.innerHTML = '<button data-pel-click="media_close">Close</button><div data-hatch-video-wrapper><video></video></div>';
      dlg.querySelector("video").src = blobUrl;
      dlg.querySelector('button[data-pel-click="media_close"]').addEventListener("click", () => dlg.remove());
      document.body.appendChild(dlg);
    });
  })()`);

  let polls = 0;
  const origSnap = page.snapshot.bind(page);
  t.mock.method(page, "snapshot", async (deadline) => {
    polls += 1;
    if (polls <= 2) {
      assert.equal(await tab.js("window.__clicks"), 0, "must not click while loading placeholder or 0x0 poster");
    }
    if (polls === 2) {
      // Remove loading placeholder, but poster still has naturalWidth === 0 on poll 2
      await tab.js('document.querySelector("[data-testid=chat-video-placeholder]")?.remove()');
    }
    if (polls === 3) {
      assert.equal(await tab.js("window.__clicks"), 0, "must not click before poster naturalWidth > 0");
      // Decode poster while keeping data-hatch-video-ready="false"
      await tab.js(makeCanvasPosterScript("main img", 498));
    }
    return origSnap(deadline);
  });

  const media = await page.waitMedia(
    { users: [], agents: [], attachments: [] },
    { kind: "video", savedRound: { threadUrl: url, messageId: "u1", turn: 1 }, deadline: Date.now() + 10_000 },
  );
  assert.equal(media.mime, "video/webm");
  assert.ok(media.bytes.equals(SAMPLE_WEBM));
  assert.equal(await tab.js("window.__clicks"), 1);
});

test("06E video card: rejects wrong attribution, pre-existing dialog, mid-read switch, and distinguishes video-card-no-player vs inline video", async (t) => {
  if (!tab) return t.skip("no Chrome on this machine");
  const page = new MusePage(tab);

  // A) Wrong attribution: earlier turn, user bubble, hidden branch -> zero clicks, attribution-mismatch
  const urlWrong = "https://muse.ai/thread/vid-wrong-owner";
  await mountMusePage(
    urlWrong,
    `
    <main>
      <div data-message-item data-message-role="user" data-message-id="u-old">Old</div>
      <div data-message-item data-message-role="assistant" data-message-id="a-old">
        <div data-testid="hatch-chat-attachment-presentation-video">
          <div role="button" data-hatch-thread-media data-hatch-video-wrapper><img aria-hidden="true"></div>
        </div>
      </div>
      <div data-message-item data-message-role="user" data-message-id="u-cur">
        Current
        <div data-testid="hatch-chat-attachment-presentation-video">
          <div role="button" data-hatch-thread-media data-hatch-video-wrapper><img aria-hidden="true"></div>
        </div>
      </div>
      <div hidden>
        <div data-message-item data-message-role="assistant" data-message-id="a-hidden">
          <div data-testid="hatch-chat-attachment-presentation-video">
            <div role="button" data-hatch-thread-media data-hatch-video-wrapper><img aria-hidden="true"></div>
          </div>
        </div>
      </div>
      <div data-message-item data-message-role="assistant" data-message-id="a-cur">Still rendering</div>
    </main>
    `,
  );
  await tab.js(makeCanvasPosterScript("main img", 498));
  await tab.js('window.__clicks = 0; document.addEventListener("click", () => window.__clicks++);');
  let err;
  try {
    await page.waitMedia(
      { users: [], agents: [], attachments: [] },
      { kind: "video", savedRound: { threadUrl: urlWrong, messageId: "u-cur", turn: 2 }, deadline: Date.now() + 2_200 },
    );
  } catch (e) {
    err = e;
  }
  assert.equal(err?.code, "MEDIA_TIMEOUT");
  assert.equal(err?.mediaDiagnostic?.stage, "attribution-mismatch");
  assert.equal(await tab.js("window.__clicks"), 0);

  // B) Pre-existing unrelated dialog -> zero clicks on video card, stage = video-card-no-player
  const urlDialog = "https://muse.ai/thread/vid-existing-dialog";
  await mountMusePage(
    urlDialog,
    `
    <main>
      <div data-message-item data-message-role="user" data-message-id="u1">Video</div>
      <div data-message-item data-message-role="assistant" data-message-id="a1">
        <div data-testid="hatch-chat-attachment-presentation-video">
          <div role="button" data-hatch-thread-media data-hatch-video-wrapper><img aria-hidden="true"></div>
        </div>
      </div>
    </main>
    <div id="existing-modal" role="dialog" data-state="open" style="position:fixed;inset:0;width:300px;height:200px;">Notice</div>
    `,
  );
  await tab.js(makeCanvasPosterScript("main img", 498));
  await tab.js('window.__clicks = 0; document.querySelector("[data-hatch-video-wrapper]").addEventListener("click", () => window.__clicks++);');
  err = undefined;
  try {
    await page.waitMedia(
      { users: [], agents: [], attachments: [] },
      { kind: "video", savedRound: { threadUrl: urlDialog, messageId: "u1", turn: 1 }, deadline: Date.now() + 2_500 },
    );
  } catch (e) {
    err = e;
  }
  assert.equal(err?.code, "MEDIA_TIMEOUT");
  assert.equal(err?.mediaDiagnostic?.stage, "video-card-no-player");
  assert.match(err?.message, /手动下载/);
  assert.equal(await tab.js("window.__clicks"), 0, "must never click video card while another dialog is open");
  assert.equal(await tab.js('Boolean(document.getElementById("existing-modal"))'), true, "must never close pre-existing dialog");

  // C) Mid-read source switch inside lightbox -> post-fetch verification rejects mismatched bytes!
  const urlSwitch = "https://muse.ai/thread/vid-mid-switch";
  await mountMusePage(
    urlSwitch,
    `
    <main>
      <div data-message-item data-message-role="user" data-message-id="u1">Video</div>
      <div data-message-item data-message-role="assistant" data-message-id="a1">
        <div data-testid="hatch-chat-attachment-presentation-video">
          <div role="button" data-hatch-thread-media data-hatch-video-wrapper><img aria-hidden="true"></div>
        </div>
      </div>
    </main>
    `,
  );
  await tab.js(makeCanvasPosterScript("main img", 498));
  await tab.js(`(() => {
    const bin = atob(${JSON.stringify(SAMPLE_WEBM.toString("base64"))});
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    const blobUrl1 = URL.createObjectURL(new Blob([arr], { type: "video/webm" }));
    const blobUrl2 = URL.createObjectURL(new Blob([arr], { type: "video/webm" }));
    window.__switched = false;
    document.querySelector('[data-hatch-video-wrapper]').addEventListener("click", () => {
      const dlg = document.createElement("div");
      dlg.id = "lb-switch";
      dlg.setAttribute("role", "dialog");
      dlg.setAttribute("data-hatch-media-lightbox", "true");
      dlg.dataset.state = "open";
      dlg.style.cssText = "position:fixed;inset:0;width:400px;height:300px;";
      dlg.innerHTML = '<button data-pel-click="media_close">Close</button><div data-hatch-video-wrapper><video></video></div>';
      dlg.querySelector("video").src = blobUrl1;
      dlg.querySelector('button[data-pel-click="media_close"]').addEventListener("click", () => dlg.remove());
      document.body.appendChild(dlg);
      window.__otherBlob = blobUrl2;
    });
  })()`);
  const origFetch = page.fetchMedia.bind(page);
  const fetchSpy = t.mock.method(page, "fetchMedia", async (source, opts) => {
    const res = await origFetch(source, opts);
    // Simulate user switching work inside lightbox before post-fetch check!
    await tab.js('const v = document.querySelector("#lb-switch video"); if (v) v.src = window.__otherBlob;');
    return res;
  });
  err = undefined;
  try {
    await page.waitMedia(
      { users: [], agents: [], attachments: [] },
      { kind: "video", savedRound: { threadUrl: urlSwitch, messageId: "u1", turn: 1 }, deadline: Date.now() + 4_500 },
    );
  } catch (e) {
    err = e;
  }
  fetchSpy.mock.restore();
  assert.equal(err?.code, "MEDIA_TIMEOUT", "mid-read work switch must abort acceptance");
  assert.ok(fetchSpy.mock.callCount() >= 1 && fetchSpy.mock.callCount() <= 3);
  assert.equal(await tab.js("document.querySelectorAll('#lb-switch').length"), 1, "leave the user’s switched lightbox open");

  // D) Inline <video> path remains intact and takes priority without clicking cards
  const urlInline = "https://muse.ai/thread/vid-inline-ok";
  await mountMusePage(
    urlInline,
    `
    <main>
      <div data-message-item data-message-role="user" data-message-id="u1">Inline video</div>
      <div data-message-item data-message-role="assistant" data-message-id="a1">
        <div data-testid="hatch-chat-attachment-presentation-video">
          <video width="640" height="360"></video>
        </div>
      </div>
    </main>
    `,
  );
  const inlineBlob = await tab.js(makeBlobVideoScript(SAMPLE_WEBM, "video/webm"));
  await tab.js(`const v = document.querySelector("video"); v.src = ${JSON.stringify(inlineBlob)};`);
  const inlineOrigSnap = page.snapshot.bind(page);
  const inlineSnapSpy = t.mock.method(page, "snapshot", async (deadline) => {
    const snap = await inlineOrigSnap(deadline);
    return { ...snap, attachments: snap.attachments.map((a) => ({ ...a, width: 640, height: 360 })) };
  });
  const inlineMedia = await page.waitMedia(
    { users: [], agents: [], attachments: [] },
    { kind: "video", savedRound: { threadUrl: urlInline, messageId: "u1", turn: 1 }, deadline: Date.now() + 6_000 },
  );
  inlineSnapSpy.mock.restore();
  assert.equal(inlineMedia.kind, "video");
  assert.ok(inlineMedia.bytes.equals(SAMPLE_WEBM));
});

test("06E video recover-task: old unknown video task recovers WebM via lightbox with ZERO sends and supports manual fallback", async (t) => {
  if (!tab) return t.skip("no Chrome on this machine");
  const home = mkdtempSync(join(tmpdir(), "muse-06e-recover-"));
  const threadUrl = "https://muse.ai/thread/old-unknown-video";
  const plugin = mountPlugin(
    home,
    { headlessAfterLogin: true },
    [{ id: "acc-01", label: "视频号", status: "ready" }],
    [
      {
        id: "t-old-vid",
        kind: "video",
        prompt: "old unknown video",
        accountId: "acc-01",
        accountLabel: "视频号",
        state: TASK_STATE.UNKNOWN,
        threadUrl,
        messageId: "u-old-vid",
        turn: 1,
        createdAt: Date.now() - 60_000,
      },
      {
        id: "t-manual-vid",
        kind: "video",
        prompt: "manual fallback video",
        accountId: "acc-01",
        accountLabel: "视频号",
        state: TASK_STATE.UNKNOWN,
        threadUrl,
        messageId: "u-manual",
        turn: 1,
        createdAt: Date.now() - 50_000,
      },
    ],
  );
  try {
    await mountMusePage(
      threadUrl,
      `
      <main>
        <div data-message-item data-message-role="user" data-message-id="u-old-vid">old unknown video</div>
        <div data-message-item data-message-role="assistant" data-message-id="a-old-vid">
          <div data-testid="hatch-chat-attachment-presentation-video">
            <div role="button" data-hatch-thread-media data-hatch-video-wrapper data-hatch-video-ready="false"><img aria-hidden="true"><span>0:04</span></div>
          </div>
        </div>
      </main>
      `,
    );
    await tab.js(makeCanvasPosterScript("main img", 498));
    await tab.js(`(() => {
      const bin = atob(${JSON.stringify(SAMPLE_WEBM.toString("base64"))});
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      const blobUrl = URL.createObjectURL(new Blob([arr], { type: "video/webm" }));
      document.querySelector('[data-hatch-video-wrapper]').addEventListener("click", () => {
        const dlg = document.createElement("div");
        dlg.id = "lb-recover-1";
        dlg.setAttribute("role", "dialog");
        dlg.setAttribute("data-hatch-media-lightbox", "true");
        dlg.dataset.state = "open";
        dlg.style.cssText = "position:fixed;inset:0;width:400px;height:300px;";
        dlg.innerHTML = '<button data-pel-click="media_close">Close</button><div data-hatch-video-wrapper><video></video></div>';
        dlg.querySelector("video").src = blobUrl;
        dlg.querySelector('button[data-pel-click="media_close"]').addEventListener("click", () => dlg.remove());
        document.body.appendChild(dlg);
      });
    })()`);

    let sends = 0;
    t.mock.method(MusePage.prototype, "sendOnce", () => {
      sends += 1;
      assert.fail("recover-task must never send a generation prompt");
    });
    t.mock.method(MusePage.prototype, "openThread", async () => {});
    t.mock.method(MuseBrowser.prototype, "withPage", async (_id, _opts, fn) => fn(tab, undefined));

    const recovered = await plugin.action({ action: "recover-task", taskId: "t-old-vid" });
    assert.equal(recovered.status, 200);
    assert.equal(recovered.body.ok, true);
    assert.equal(sends, 0);
    const updated = plugin.tasks().get("t-old-vid");
    assert.equal(updated.state, TASK_STATE.DELIVERED);
    assert.equal(updated.resolvedBy, "muse");
    assert.ok(readFileSync(updated.media).equals(SAMPLE_WEBM));

    // Also verify manual fallback (reviewable + attach-task-file with repo MP4 sample)
    const snapRes = await plugin.accounts();
    const histItem = snapRes.body.history.find((h) => h.id === "t-manual-vid");
    assert.equal(histItem.reviewable, true);
    const attached = await plugin.callRoute("/plugins/dsh-muse-media/task-file", {
      method: "POST",
      query: { taskId: "t-manual-vid" },
      body: Readable.from([SAMPLE_MP4]),
    });
    assert.equal(attached.status, 200);
    assert.equal(attached.body.ok, true);
    assert.equal(plugin.tasks().get("t-manual-vid").state, TASK_STATE.DELIVERED);
    assert.equal(plugin.tasks().get("t-manual-vid").resolvedBy, "local");
  } finally {
    plugin.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  }
});

test("06E image preview rescan preserves gallery order and excludes video posters", async (t) => {
  if (!tab) return t.skip("no Chrome on this machine");
  const url = "https://muse.ai/thread/img-order-check";
  await mountMusePage(
    url,
    `
    <main>
      <div data-message-item data-message-role="user" data-message-id="u1">4 images</div>
      <div data-message-item data-message-role="assistant" data-message-id="a1">
        <div data-testid="hatch-chat-attachment-presentation-video">
          <div role="button" data-hatch-thread-media data-hatch-video-wrapper><img id="vposter" aria-hidden="true"></div>
        </div>
        <div data-testid="hatch-chat-attachment-presentation-image" id="gallery"></div>
      </div>
    </main>
    `,
  );
  await tab.js(`(() => {
    const mkImg = (w, label) => {
      const c = document.createElement("canvas");
      c.width = c.height = w;
      const ctx = c.getContext("2d");
      ctx.fillStyle = label;
      ctx.fillRect(0, 0, w, w);
      return c.toDataURL("image/png");
    };
    document.getElementById("vposter").src = mkImg(498, "#111");
    const gallery = document.getElementById("gallery");
    const colors = ["#f00", "#0f0", "#00f", "#ff0"];
    colors.forEach((color, idx) => {
      const btn = document.createElement("button");
      btn.setAttribute("data-pel-click", "chat_media_click");
      const img = document.createElement("img");
      img.src = mkImg(498, color);
      const hi = mkImg(1000 + idx * 10, color);
      btn.appendChild(img);
      btn.addEventListener("click", () => {
        const dlg = document.createElement("div");
        dlg.id = "lb-img-" + idx;
        dlg.setAttribute("role", "dialog");
        dlg.setAttribute("data-hatch-media-lightbox", "true");
        dlg.dataset.state = "open";
        dlg.innerHTML = '<button data-pel-click="media_close">x</button><img class="object-contain">';
        dlg.querySelector("img").src = hi;
        dlg.querySelector('button[data-pel-click="media_close"]').addEventListener("click", () => dlg.remove());
        document.body.appendChild(dlg);
      });
      gallery.appendChild(btn);
    });
    return Promise.all([...document.images].map(i => i.decode()));
  })()`);
  const page = new MusePage(tab);
  const media = await page.waitMedia(
    { users: [], agents: [], attachments: [] },
    { kind: "image", expectedCount: 4, savedRound: { threadUrl: url, messageId: "u1", turn: 1 }, deadline: Date.now() + 10_000 },
  );
  assert.deepEqual(media.outputs.map((o) => o.width), [1000, 1010, 1020, 1030], "image order must be preserved and video poster excluded");
});

/* ============================================================
 * 2. Profile-completion modal & autoSubmitRandomName tests
 * ========================================================== */

function modalHtml({
  title = "添加你的全名",
  fields = [
    { id: "last", label: "姓", value: "" },
    { id: "first", label: "名", value: "" },
  ],
  extraHtml = "",
  buttons = ["退出", "继续"],
  dismissOnContinue = true,
  dialogAttrs = 'role="dialog" data-state="open"',
} = {}) {
  const inputsHtml = fields
    .map(
      (f) =>
        `<label for="${f.id}">${f.label}</label><input id="${f.id}" type="${f.type || "text"}" value="${f.value || ""}">`,
    )
    .join("");
  const buttonsHtml = buttons
    .map((b, i) => `<button type="button" id="modal-btn-${i}" data-btn="${b}">${b}</button>`)
    .join("");
  return `
    <main>
      <textarea id="composer"></textarea>
      <button id="send-btn" type="button">发送</button>
    </main>
    <section id="profile-modal" ${dialogAttrs} style="position:fixed;inset:40px;width:420px;height:280px;background:#fff;">
      <h2>${title}</h2>
      ${inputsHtml}
      ${extraHtml}
      <div>${buttonsHtml}</div>
    </section>
    <script>
      window.__continueClicks = 0;
      window.__exitClicks = 0;
      window.__sendClicks = 0;
      window.__enterKeys = 0;
      window.__submittedValues = [];
      document.addEventListener("keydown", (e) => { if (e.key === "Enter") window.__enterKeys++; });
      document.getElementById("send-btn").addEventListener("click", () => window.__sendClicks++);
      for (const btn of document.querySelectorAll("#profile-modal button")) {
        btn.addEventListener("click", () => {
          const text = btn.textContent.trim();
          if (/退出|log out|exit|cancel/i.test(text)) { window.__exitClicks++; return; }
          if (/继续|continue|submit/i.test(text)) {
            window.__continueClicks++;
            const snap = {};
            for (const inp of document.querySelectorAll("#profile-modal input")) snap[inp.id] = inp.value;
            window.__submittedValues.push(snap);
            if (${Boolean(dismissOnContinue)}) document.getElementById("profile-modal")?.remove();
          }
        });
      }
    </script>
  `;
}

const verified = identityFingerprint => async () => ({ ok: true, identityFingerprint });

test("06E profile-gate: default-on auto-submits ZH (reversed 姓/名) and EN (First/Last & reversed Last/First) ONCE without human action or name leakage", async (t) => {
  if (!tab) return t.skip("no Chrome on this machine");
  const cases = [
    {
      name: "ZH-last-first",
      title: "添加你的全名",
      fields: [{ id: "surname", label: "姓" }, { id: "given", label: "名" }],
      buttons: ["退出", "继续"],
      expectFirstId: "given",
      expectLastId: "surname",
    },
    {
      name: "EN-first-last",
      title: "Add your full name",
      fields: [{ id: "fn", label: "First name" }, { id: "ln", label: "Last name" }],
      buttons: ["Log out", "Continue"],
      expectFirstId: "fn",
      expectLastId: "ln",
    },
    {
      name: "EN-reversed-last-first",
      title: "Add your full name",
      fields: [{ id: "ln", label: "Last name" }, { id: "fn", label: "First name" }],
      buttons: ["Log out", "Continue"],
      expectFirstId: "fn",
      expectLastId: "ln",
    },
  ];

  for (const c of cases) {
    const home = mkdtempSync(join(tmpdir(), `muse-06e-pg-${c.name}-`));
    try {
      await mountMusePage("https://muse.ai/thread/new", modalHtml({ title: c.title, fields: c.fields, buttons: c.buttons }));
      const page = new MusePage(tab);
      const ledger = new ProfileGateLedger(home);
      const logs = [];
      let genCalls = 0;
      const SECRET_FIRST = "SecretFirstZeta";
      const SECRET_LAST = "SecretLastOmega";

      const result = await handleProfileGate({
        page,
        accountId: "acc-1",
        identityFingerprint: "sha256:fp-1",
        checkIdentity: verified("sha256:fp-1"),
        isEnabled: () => true,
        ledger,
        inFlight: new Map(),
        log: (m) => logs.push(m),
        nameGenerator: () => {
          genCalls += 1;
          return { firstName: SECRET_FIRST, lastName: SECRET_LAST };
        },
      });

      assert.equal(result.resolved, true, c.name);
      assert.equal(result.submitted, true, c.name);
      assert.equal(genCalls, 1, c.name);
      assert.equal(await tab.js("window.__continueClicks"), 1, c.name);
      assert.equal(await tab.js("window.__exitClicks"), 0, "must never click Exit/Log out");
      assert.equal(await tab.js("window.__sendClicks"), 0, "must never click Send");
      assert.equal(await tab.js("window.__enterKeys"), 0, "must never press Enter");

      const submitted = await tab.js("window.__submittedValues");
      assert.equal(submitted.length, 1);
      assert.equal(submitted[0][c.expectFirstId], SECRET_FIRST, `${c.name}: First name must land in First name field`);
      assert.equal(submitted[0][c.expectLastId], SECRET_LAST, `${c.name}: Last name must land in Last name field`);

      // Zero leakage of generated name in result, logs, and profile-gate.json
      const serialized = JSON.stringify({ result, logs }) + readFileSync(join(home, "profile-gate.json"), "utf8");
      assert.ok(!serialized.includes(SECRET_FIRST), "first name must never leak");
      assert.ok(!serialized.includes(SECRET_LAST), "last name must never leak");
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    }
  }
});

test("06E profile-gate: disabled -> 0 gen/fill/click; explicit false persists across restart; mid-flight toggle off stops before click", async (t) => {
  if (!tab) return t.skip("no Chrome on this machine");
  const home = mkdtempSync(join(tmpdir(), "muse-06e-toggle-"));
  const plugin1 = mountPlugin(home, {}, [{ id: "acc-01", label: "Main", status: "ready" }]);
  let plugin2;
  try {
    // 1. Default-on when config omits autoSubmitRandomName; explicit false survives restart
    const snap1 = await plugin1.accounts();
    assert.equal(snap1.body.settings.autoSubmitRandomName, true);

    const saved = await plugin1.action({ action: "save-settings", settings: { autoSubmitRandomName: false } });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.ok, true);
    assert.equal(plugin1.configValues.autoSubmitRandomName, false);
    assert.equal(saved.body.snapshot.settings.autoSubmitRandomName, false);

    // Simulate restart/upgrade with saved config
    plugin2 = mountPlugin(home, { ...plugin1.configValues }, [{ id: "acc-01", label: "Main", status: "ready" }]);
    const snap2 = await plugin2.accounts();
    assert.equal(snap2.body.settings.autoSubmitRandomName, false, "explicit false must persist across restart");

    // 2. When disabled: ZERO name generation, ZERO fill, ZERO click
    await mountMusePage("https://muse.ai/thread/new", modalHtml());
    const page = new MusePage(tab);
    let genCalls = 0;
    const offRes = await handleProfileGate({
      page,
      accountId: "acc-off",
      isEnabled: () => false,
      ledger: new ProfileGateLedger(home),
      inFlight: new Map(),
      nameGenerator: () => {
        genCalls += 1;
        return { firstName: "Nope", lastName: "Never" };
      },
    });
    assert.equal(offRes.blocked, true);
    assert.equal(offRes.status, "disabled");
    assert.equal(genCalls, 0);
    assert.equal(await tab.js("window.__continueClicks"), 0);
    assert.equal(await tab.js('document.getElementById("first").value'), "");
    assert.equal(await tab.js('document.getElementById("last").value'), "");

    // 3. Turned off mid-flight (after fill, before click) -> stops before clicking Continue!
    await mountMusePage("https://muse.ai/thread/new", modalHtml());
    let enabled = true;
    const midRes = await handleProfileGate({
      page,
      accountId: "acc-mid",
      checkIdentity: verified("fp-mid"),
      isEnabled: () => enabled,
      ledger: new ProfileGateLedger(home),
      inFlight: new Map(),
      nameGenerator: () => {
        setTimeout(() => { enabled = false; }, 10);
        return { firstName: "MidFirst", lastName: "MidLast" };
      },
    });
    assert.equal(midRes.blocked, true);
    assert.equal(midRes.status, "disabled");
    assert.equal(await tab.js("window.__continueClicks"), 0, "mid-flight toggle off must prevent clicking Continue");
  } finally {
    plugin1.close();
    plugin2?.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  }
});

test("06E profile-gate: concurrency coalescing, multi-account isolation, prefilled input, identity change, repeated/unknown restart guard, and manual escalation", async (t) => {
  if (!tab) return t.skip("no Chrome on this machine");
  const home = mkdtempSync(join(tmpdir(), "muse-06e-guards-"));
  try {
    const page = new MusePage(tab);
    const ledger = new ProfileGateLedger(home);
    const inFlight = new Map();

    // A) Concurrent calls on same account coalesce to 1 submit; second account is isolated
    await mountMusePage("https://muse.ai/thread/new", modalHtml());
    let genA = 0;
    const [r1, r2] = await Promise.all([
      handleProfileGate({
        page, accountId: "acc-1", identityFingerprint: "fp-a", checkIdentity: verified("fp-a"),
        isEnabled: () => true, ledger, inFlight,
        nameGenerator: () => ({ firstName: `F${++genA}`, lastName: "LA" }),
      }),
      handleProfileGate({
        page, accountId: "acc-1", identityFingerprint: "fp-a", checkIdentity: verified("fp-a"),
        isEnabled: () => true, ledger, inFlight,
        nameGenerator: () => ({ firstName: `F${++genA}`, lastName: "LA" }),
      }),
    ]);
    assert.equal(r1.resolved, true);
    assert.equal(r2.resolved, true);
    assert.equal(genA, 1, "concurrent calls on same account must coalesce");
    assert.equal(await tab.js("window.__continueClicks"), 1);

    // Second account acc-2 still runs independently
    await mountMusePage("https://muse.ai/thread/new", modalHtml());
    const rAcc2 = await handleProfileGate({
      page, accountId: "acc-2", identityFingerprint: "fp-b", checkIdentity: verified("fp-b"),
      isEnabled: () => true, ledger, inFlight,
    });
    assert.equal(rAcc2.resolved, true);
    assert.equal(await tab.js("window.__continueClicks"), 1);

    // B) Repeated modal after already submitted -> NEVER double-submits!
    await mountMusePage("https://muse.ai/thread/new", modalHtml({ dismissOnContinue: false }));
    let genRepeat = 0;
    const repeatRes = await handleProfileGate({
      page, accountId: "acc-1", identityFingerprint: "fp-a", checkIdentity: verified("fp-a"),
      isEnabled: () => true, ledger, inFlight,
      deadline: Date.now() + 900,
      nameGenerator: () => ({ firstName: `R${++genRepeat}`, lastName: "Repeat" }),
    });
    assert.equal(repeatRes.blocked, true);
    assert.equal(genRepeat, 0, "repeated modal on already-submitted identity must not generate or submit again");
    assert.equal(await tab.js("window.__continueClicks"), 0);

    // C) Unknown submit outcome (modal fails to close) + simulated process restart -> NEVER double-submits!
    await mountMusePage("https://muse.ai/thread/new", modalHtml({ dismissOnContinue: false }));
    let genUnknown = 0;
    const unknownRes = await handleProfileGate({
      page, accountId: "acc-3", identityFingerprint: "fp-c", checkIdentity: verified("fp-c"),
      isEnabled: () => true, ledger, inFlight,
      deadline: Date.now() + 1_100,
      nameGenerator: () => ({ firstName: `U${++genUnknown}`, lastName: "Unknown" }),
    });
    assert.equal(unknownRes.blocked, true);
    assert.equal(unknownRes.status, "submit-unconfirmed");
    assert.equal(genUnknown, 1);
    assert.equal(await tab.js("window.__continueClicks"), 1);

    // Re-instantiate ProfileGateLedger from disk (simulating process restart!)
    const restartedLedger = new ProfileGateLedger(home);
    assert.equal(restartedLedger.get("acc-3", "fp-c")?.state, "unknown");
    const afterRestart = await handleProfileGate({
      page, accountId: "acc-3", identityFingerprint: "fp-c", checkIdentity: verified("fp-c"),
      isEnabled: () => true, ledger: restartedLedger, inFlight: new Map(),
      deadline: Date.now() + 900,
      nameGenerator: () => ({ firstName: `U${++genUnknown}`, lastName: "Unknown" }),
    });
    assert.equal(afterRestart.blocked, true);
    assert.equal(genUnknown, 1, "restarted process after unknown submit must NOT submit a second random name");
    assert.equal(await tab.js("window.__continueClicks"), 1);

    // D) Prefilled / user-typed input preserved -> never overwritten, 0 clicks
    await mountMusePage(
      "https://muse.ai/thread/new",
      modalHtml({
        fields: [
          { id: "last", label: "姓", value: "张" },
          { id: "first", label: "名", value: "" },
        ],
      }),
    );
    const prefilledRes = await handleProfileGate({
      page, accountId: "acc-4", identityFingerprint: "fp-d",
      isEnabled: () => true, ledger, inFlight,
    });
    assert.equal(prefilledRes.blocked, true);
    assert.equal(prefilledRes.status, "prefilled");
    assert.equal(await tab.js('document.getElementById("last").value'), "张");
    assert.equal(await tab.js("window.__continueClicks"), 0);

    // E) Identity change mid-flight stops before click
    await mountMusePage("https://muse.ai/thread/new", modalHtml());
    let idChecks = 0;
    const idSwitchRes = await handleProfileGate({
      page, accountId: "acc-5", identityFingerprint: "fp-orig",
      isEnabled: () => true, ledger, inFlight,
      checkIdentity: async () => {
        idChecks += 1;
        return idChecks === 1
          ? { ok: true, identityFingerprint: "fp-orig" }
          : { ok: true, identityFingerprint: "fp-switched" };
      },
    });
    assert.equal(idSwitchRes.blocked, true);
    assert.equal(idSwitchRes.status, "identity-changed");
    assert.equal(await tab.js("window.__continueClicks"), 0, "identity switch before click must abort");

    // F) Manual escalation: legal/real-name, ID/passport, consent/checkbox, unexpected field
    const escalationCases = [
      { title: "添加你的全名", extraHtml: "<p>请填写真实姓名，以便通过身份证核验。</p>" },
      { title: "Add your full name", extraHtml: "<p>Enter your legal name matching your government ID or passport.</p>" },
      { title: "添加你的全名", extraHtml: '<label><input type="checkbox"> 我同意声明与授权条款</label>' },
      { title: "添加你的全名", fields: [{ id: "last", label: "姓" }, { id: "first", label: "名" }, { id: "code", label: "验证码" }] },
    ];
    for (const [idx, ec] of escalationCases.entries()) {
      await mountMusePage("https://muse.ai/thread/new", modalHtml(ec));
      const res = await handleProfileGate({
        page, accountId: `acc-esc-${idx}`, identityFingerprint: `fp-esc-${idx}`,
        isEnabled: () => true, ledger, inFlight,
      });
      assert.equal(res.blocked, true, `escalation case ${idx} must block`);
      assert.equal(res.status, "manual-required", `escalation case ${idx} must require manual`);
      assert.equal(await tab.js("window.__continueClicks"), 0);
    }

    // G) Exclusions: chat body text, hidden modal, settings modal, media lightbox, /settings page
    await mountMusePage(
      "https://muse.ai/thread/new",
      `
      <main>
        <div data-message-item data-message-role="assistant" data-message-id="a1">
          <div role="dialog" data-state="open"><h2>添加你的全名</h2><label>姓<input></label><label>名<input></label><button>继续</button></div>
        </div>
      </main>
      <section role="dialog" data-state="closed"><h2>添加你的全名</h2><label>姓<input></label><label>名<input></label><button>继续</button></section>
      <section role="dialog" data-state="open" data-hatch-media-lightbox="true"><h2>添加你的全名</h2><label>姓<input></label><label>名<input></label><button>继续</button></section>
      <section role="dialog" data-state="open"><h2>设置</h2><label>姓<input></label><label>名<input></label><button>继续</button></section>
      `,
    );
    const excluded = await page.call(pageInspectProfileGate);
    assert.equal(excluded.found, false, "chat body, closed dialog, media lightbox, and settings modal must be excluded");

    await mountMusePage("https://muse.ai/settings/profile", modalHtml());
    const settingsPage = await page.call(pageInspectProfileGate);
    assert.equal(settingsPage.found, false, "profile edit /settings page must be excluded");
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  }
});

test("06E lifecycle: late modal before send (off vs on), post-send block (video unknown + image previews preserved), and recovery/rescan send counts", async (t) => {
  if (!tab) return t.skip("no Chrome on this machine");
  const home = mkdtempSync(join(tmpdir(), "muse-06e-lifecycle-"));
  const postSendUrl = "https://muse.ai/thread/life-1";
  const plugin = mountPlugin(
    home,
    { headlessAfterLogin: true, autoSubmitRandomName: false },
    [
      { id: "acc-01", label: "账号一", status: "ready" },
      { id: "acc-02", label: "账号二", status: "ready" },
    ],
    [
      {
        id: "t-closed-vid",
        kind: "video",
        prompt: "already closed",
        accountId: "acc-02",
        accountLabel: "账号二",
        state: TASK_STATE.CLOSED,
        threadUrl: postSendUrl,
        messageId: "u-closed",
        turn: 1,
        createdAt: Date.now() - 90_000,
      },
    ],
  );
  try {
    let mediaSends = 0;
    let profileSubmits = 0;
    let currentPhase = "pre-send-late-off";

    t.mock.method(MuseBrowser.prototype, "withPage", async (_id, _opts, fn) => fn(tab, undefined));
    t.mock.method(MusePage.prototype, "waitReady", async () => "ready");
    t.mock.method(MusePage.prototype, "checkSession", async () => ({ verdict: "signed-in", identity: { email: "fixture@example.test", source: "session" } }));
    t.mock.method(MusePage.prototype, "clearComposer", async () => {});
    t.mock.method(MusePage.prototype, "setPrompt", async (text) => {
      if (currentPhase === "pre-send-late-off" || currentPhase === "pre-send-late-on") {
        await mountMusePage("https://muse.ai/thread/new", modalHtml());
      }
      await tab.js(`document.getElementById("composer").value = ${JSON.stringify(text)};`);
      return { length: text.length };
    });
    t.mock.method(MusePage.prototype, "sendOnce", async () => {
      mediaSends += 1;
      return { fired: true, action: "click" };
    });
    t.mock.method(MusePage.prototype, "waitDelivery", async () => ({
      evidence: "user-bubble",
      round: { threadUrl: postSendUrl, messageId: "u-life-1", turn: 1 },
    }));

    const execCtx = {
      agent: {
        session: {
          id: "sess-06e",
          deriveMessages: () => [
            {
              id: "msg-round-1",
              role: "user",
              source: { kind: "user" },
              content: [{ type: "text", text: "用 Muse 生成 1 张猫图，每轮最多一次调用。" }],
            },
          ],
        },
      },
    };
    const drawImage = plugin.tools.get("muse_draw_image");
    const drawVideo = plugin.tools.get("muse_draw_video");

    // 1) Pre-send late modal with toggle OFF -> 0 media sends, does NOT switch to acc-02, exact pre-send prompt, round not consumed!
    await mountMusePage("https://muse.ai/thread/new", '<main><textarea id="composer"></textarea></main>');
    let caught;
    try {
      await drawImage.execute({ prompt: "draw a cat", account: "acc-01", roundIndex: 1 }, execCtx);
    } catch (e) {
      caught = e;
    }
    assert.equal(caught?.code, "PROFILE_NAME_REQUIRED");
    assert.equal(caught?.message, PROFILE_GATE_PRE_SEND_MESSAGE);
    assert.equal(mediaSends, 0, "pre-send block must send 0 media prompts");
    assert.equal(await tab.js("window.__continueClicks"), 0);

    // 2) Turn setting ON -> same roundIndex=1 can still execute because pre-send block did NOT consume the round!
    plugin.configValues.autoSubmitRandomName = true;
    currentPhase = "pre-send-late-on";
    const origWaitMedia = MusePage.prototype.waitMedia;
    const waitMediaSpy = t.mock.method(MusePage.prototype, "waitMedia", async () => ({
      bytes: Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489", "hex"),
      mime: "image/png",
      width: 1024,
      height: 1024,
      threadUrl: postSendUrl,
      messageId: "u-life-1",
      turn: 1,
      outputs: [{
        bytes: Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489", "hex"),
        mime: "image/png",
        width: 1024,
        height: 1024,
        previewOnly: false,
      }],
    }));
    await mountMusePage("https://muse.ai/thread/new", '<main><textarea id="composer"></textarea></main>');
    const okRes = await drawImage.execute({ prompt: "draw a cat", account: "acc-01", roundIndex: 1 }, execCtx);
    profileSubmits += await tab.js("window.__continueClicks");
    assert.equal(profileSubmits, 1, "auto-on must submit profile modal once");
    assert.equal(mediaSends, 1, "pre-send auto-resolved must send media at most once");
    assert.equal(plugin.tasks().get(okRes.taskId).state, TASK_STATE.DELIVERED);
    waitMediaSpy.mock.restore();

    // 3) Post-send modal on video (toggle OFF) -> stays UNKNOWN, exact post-send prompt, 0 extra sends!
    plugin.configValues.autoSubmitRandomName = false;
    currentPhase = "post-send-video";
    await mountMusePage(
      postSendUrl,
      `<main><textarea id="composer"></textarea>
        <div data-message-item data-message-role="user" data-message-id="u-life-1">make a clip</div>
        <div data-message-item data-message-role="assistant" data-message-id="a-life-1">Working</div>
      </main>`,
    );
    const waitMediaPost = t.mock.method(MusePage.prototype, "waitMedia", async function (baseline, opts) {
      await mountMusePage(postSendUrl, modalHtml());
      return origWaitMedia.call(this, baseline, { ...opts, deadline: Date.now() + 2_000 });
    });
    caught = undefined;
    try {
      await drawVideo.execute({ prompt: "make a clip", account: "acc-02" });
    } catch (e) {
      caught = e;
    }
    waitMediaPost.mock.restore();
    assert.equal(caught?.code, "PROFILE_NAME_REQUIRED");
    assert.equal(caught?.message, PROFILE_GATE_POST_SEND_MESSAGE);
    assert.equal(mediaSends, 2, "must not resend after post-send profile block");
    const unknownVid = plugin.tasks().list().find((row) => row.kind === "video" && row.id !== "t-closed-vid");
    assert.equal(unknownVid.state, TASK_STATE.UNKNOWN);
    assert.equal(unknownVid.note, PROFILE_GATE_POST_SEND_MESSAGE);

    // 4) Post-send modal on image when 498px preview already exists (toggle OFF) -> preserves preview + task & guides 补取本轮图片!
    await mountMusePage(postSendUrl, '<main><textarea id="composer"></textarea></main>');
    const waitMediaPrev = t.mock.method(MusePage.prototype, "waitMedia", async function (baseline, opts) {
      await mountMusePage(
        postSendUrl,
        `<main>
          <div data-message-item data-message-role="user" data-message-id="u-life-1">draw a dog</div>
          <div data-message-item data-message-role="assistant" data-message-id="a-life-1">
            <div data-testid="hatch-chat-attachment-presentation-image"><button data-pel-click="chat_media_click"><img id="prev-img"></button></div>
          </div>
        </main>` + modalHtml(),
      );
      await tab.js(makeCanvasPosterScript("#prev-img", 498));
      return origWaitMedia.call(this, baseline, { ...opts, deadline: Date.now() + 4_000 });
    });
    const prevRes = await drawImage.execute({ prompt: "draw a dog", account: "acc-02" });
    waitMediaPrev.mock.restore();
    assert.equal(mediaSends, 3, "no resend on preview-blocked image");
    assert.match(prevRes.attachmentWarning || "", /补取本轮图片/);
    const savedPrevTask = plugin.tasks().get(prevRes.taskId);
    assert.equal(savedPrevTask.state, TASK_STATE.DELIVERED);
    assert.equal(savedPrevTask.previewOnly, true);
    assert.ok(existsSync(savedPrevTask.media), "existing preview file must be preserved on disk");
    assert.match(savedPrevTask.note, /补取本轮图片/);

    // 5) Rescan on that preview task while modal is blocked -> ZERO sends, preserves existing preview, exact rescan prompt!
    t.mock.method(MusePage.prototype, "openThread", async () => {});
    const sendsBeforeRescan = mediaSends;
    const rescanRes = await plugin.action({ action: "rescan-images", taskId: prevRes.taskId });
    assert.equal(rescanRes.body.ok, false);
    assert.equal(rescanRes.body.error, PROFILE_GATE_RESCAN_MESSAGE);
    assert.equal(mediaSends, sendsBeforeRescan, "rescan must never send a generation request");
    assert.ok(existsSync(plugin.tasks().get(prevRes.taskId).media), "existing preview must remain untouched after blocked rescan");

    // 6) Closed task is NEVER resurrected by recover-task
    const closedRes = await plugin.action({ action: "recover-task", taskId: "t-closed-vid" });
    assert.equal(closedRes.body.ok, false);
    assert.match(closedRes.body.error, /已处理/);
    assert.equal(plugin.tasks().get("t-closed-vid").state, TASK_STATE.CLOSED);
    assert.equal(mediaSends, sendsBeforeRescan);
  } finally {
    plugin.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  }
});

test("06E UI copy & first-connect verifyAccount profile-gate handling", async (t) => {
  // 1) Verify exact ZH/EN toggle title, description, and docs disclosure
  const clientSrc = readFileSync("client.js", "utf8");
  assert.ok(clientSrc.includes("自动填写并提交随机姓名"), "client.js must contain exact ZH setting title");
  assert.ok(
    clientSrc.includes("当 Muse 要求补全空白姓和名时，插件会在本机随机生成姓名并直接提交到当前 Muse 账号。关闭后由你手动填写，已提交的姓名不会撤销。"),
    "client.js must contain exact ZH setting description",
  );
  assert.ok(clientSrc.includes("Auto-fill and submit random name"), "client.js must contain EN setting title");
  assert.ok(clientSrc.includes('toggle("autoSubmitRandomName"'), "client.js must render autoSubmitRandomName switch");

  const patchYml = readFileSync("cordis.patch.yml", "utf8");
  assert.match(patchYml, /autoSubmitRandomName:\s*true/);
  for (const doc of ["README.md", "README.en.md", "CHANGELOG.md"]) {
    assert.ok(readFileSync(doc, "utf8").includes("autoSubmitRandomName"), `${doc} must document autoSubmitRandomName`);
  }

  // 2) First-connect verifyAccount handles profile modal (off -> blocked with exact prompt; on -> auto-resolved)
  if (!tab) return;
  const home = mkdtempSync(join(tmpdir(), "muse-06e-verify-"));
  const plugin = mountPlugin(
    home,
    { headlessAfterLogin: true, autoSubmitRandomName: false },
    [{ id: "acc-01", label: "首次连接", status: "new" }],
  );
  try {
    t.mock.method(MuseBrowser.prototype, "isRunning", () => true);
    t.mock.method(MuseBrowser.prototype, "withPage", async (_id, _opts, fn) => fn(tab, undefined));
    t.mock.method(MusePage.prototype, "waitReady", async () => "ready");
    t.mock.method(MusePage.prototype, "checkSession", async () => ({ verdict: "signed-in", identity: { email: "fixture@example.test", source: "session" } }));

    await mountMusePage("https://muse.ai/", modalHtml());
    const verifyBlocked = await plugin.action({ action: "verify", accountId: "acc-01" });
    assert.equal(verifyBlocked.body.ok, false);
    assert.equal(verifyBlocked.body.verdict, "profile-gate");
    assert.equal(verifyBlocked.body.reason, PROFILE_GATE_PRE_SEND_MESSAGE);
    assert.equal(await tab.js("window.__continueClicks"), 0);

    // Enable autoSubmitRandomName -> verify succeeds automatically once
    plugin.configValues.autoSubmitRandomName = true;
    const verifyOk = await plugin.action({ action: "verify", accountId: "acc-01" });
    assert.equal(verifyOk.body.ok, true);
    assert.equal(verifyOk.body.verdict, "signed-in");
    assert.equal(await tab.js("window.__continueClicks"), 1);
  } finally {
    plugin.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  }
});

// 06F. All requests, including the non-Muse URL, are fulfilled by the local fixture.
test("06F: turning off during either live check never consumes a submission", async t => {
  if (!tab) return t.skip("no Chrome on this machine");
  const home = mkdtempSync(join(tmpdir(), "muse-06f-off-"));
  try {
    for (const target of [1, 2]) {
      await mountMusePage("https://muse.ai/thread/new", modalHtml());
      const ledger = new ProfileGateLedger(home);
      const accountId = "toggle-" + target;
      let checks = 0, enabled = true, generated = 0;
      await tab.js('window.fills = 0; document.addEventListener("input", () => fills++)');
      const result = await handleProfileGate({
        page: new MusePage(tab), accountId, ledger,
        isEnabled: () => enabled,
        nameGenerator: () => { generated++; return { firstName: "Test", lastName: "Fixture" }; },
        checkIdentity: async () => {
          if (++checks === target) {
            enabled = false;
            await new Promise(resolve => setTimeout(resolve, 20));
          }
          return { ok: true, identityFingerprint: accountId };
        },
      });
      assert.equal(checks, target);
      assert.equal(result.status, "disabled");
      assert.equal(generated, target - 1);
      assert.deepEqual(await tab.js("[fills, __continueClicks]"), [2 * (target - 1), 0]);
      assert.equal(ledger.get(accountId, accountId), undefined);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("06F: navigation, competing dialogs, a replaced form or a new consent field stop the write", async t => {
  if (!tab) return t.skip("no Chrome on this machine");
  const home = mkdtempSync(join(tmpdir(), "muse-06f-modal-"));
  try {
    for (const mode of ["foreign", "other", "navigate", "clone", "consent", "typed"]) {
      const url = mode === "foreign" ? "https://example.invalid/thread/test" : "https://muse.ai/thread/new";
      await mountMusePage(url, modalHtml() + (mode === "other" ? '<div role="dialog">Other</div>' : ""));
      await tab.js('window.fills = 0; document.addEventListener("input", () => fills++)');
      const ledger = new ProfileGateLedger(home);
      let checks = 0;
      const result = await handleProfileGate({
        page: new MusePage(tab), accountId: mode, ledger, isEnabled: () => true,
        checkIdentity: async () => {
          checks++;
          if (checks === 1 && mode === "navigate") await tab.js('history.replaceState({}, "", "/thread/other")');
          if (checks === 2 && mode === "clone") await tab.js('const old = document.querySelector("#profile-modal"); const copy = old.cloneNode(true); copy.addEventListener("click", () => __continueClicks++); old.replaceWith(copy)');
          if (checks === 2 && mode === "consent") await tab.js('const c = document.createElement("input"); c.type = "checkbox"; document.querySelector("#profile-modal").append(c)');
          if (checks === 2 && mode === "typed") await tab.js('document.querySelector("#first").value = "UserInput"');
          return { ok: true, identityFingerprint: mode };
        },
      });
      assert.equal(result.submitted, false, mode);
      assert.equal(checks, ["foreign", "other"].includes(mode) ? 0 : mode === "navigate" ? 1 : 2, mode);
      assert.deepEqual(await tab.js("[fills, __continueClicks]"), [checks === 2 ? 2 : 0, 0], mode);
      assert.equal(ledger.get(mode, mode), undefined, mode);
      if (mode === "typed") assert.equal(await tab.js('document.querySelector("#first").value'), "UserInput");
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("06F verify route: cached identity, login alone, unknown session and mismatched identity cannot authorize writes", async t => {
  if (!tab) return t.skip("no Chrome on this machine");
  const home = mkdtempSync(join(tmpdir(), "muse-06f-verify-"));
  const identity = { email: "original@example.test", confirmed: true, source: "session" };
  const plugin = mountPlugin(home, {}, [
    { id: "acc-01", status: "new", label: "New" },
    { id: "acc-02", status: "ready", label: "Known", identity },
  ]);
  try {
    t.mock.method(MuseBrowser.prototype, "isRunning", () => true);
    t.mock.method(MuseBrowser.prototype, "withPage", async (_id, _opts, fn) => fn(tab, undefined));
    t.mock.method(MusePage.prototype, "waitReady", async () => "ready");
    let response, calls;
    t.mock.method(MusePage.prototype, "checkSession", async () => ++calls === 1 ? { verdict: "signed-in" } : response);
    for (const [accountId, live] of [
      ["acc-01", { verdict: "signed-in" }],
      ["acc-02", { verdict: "signed-in" }],
      ["acc-02", { verdict: "unknown", identity }],
      ["acc-02", { verdict: "signed-in", identity: { ...identity, email: "other@example.test" } }],
    ]) {
      calls = 0;
      response = live;
      await mountMusePage("https://muse.ai/", modalHtml());
      const res = await plugin.action({ action: "verify", accountId });
      assert.equal(calls, 2);
      assert.equal(res.body.verdict, "profile-gate");
      assert.deepEqual(await tab.js('[__continueClicks, ...Array.from(document.querySelectorAll("input"), el => el.value)]'), [0, "", ""]);
    }
  } finally {
    plugin.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  }
});

test("06F video: attachment changes, unnumbered card clones and reused dialog ids invalidate downloaded bytes", async t => {
  if (!tab) return t.skip("no Chrome on this machine");
  const url = "https://muse.ai/thread/replace";
  for (const mode of ["attachment", "card", "dialog"]) {
    const page = new MusePage(tab);
    await mountMusePage(url, '<main><div data-message-item data-message-role="user" data-message-id="u">Video</div>' +
      '<div data-message-item data-message-role="assistant" data-message-id="a"><div id="pres" data-testid="hatch-chat-attachment-presentation-video">' +
      '<div id="card" role="button" data-hatch-video-wrapper data-hatch-thread-media><img></div></div></div></main>');
    await tab.js(makeCanvasPosterScript("main img", 498));
    if (mode === "attachment") await tab.js('document.querySelector("#pres").dataset.attachmentId = "first"');
    await tab.js('window.clicks = 0; window.closes = 0; document.querySelector("#card").onclick = () => {' +
      'clicks++; const d = document.createElement("div"); d.id = "viewer"; d.role = "dialog"; d.dataset.state = "open"; d.dataset.hatchMediaLightbox = "true";' +
      'd.innerHTML = \x27<button data-pel-click="media_close" onclick="closes++; this.parentElement.remove()">Close</button><div data-hatch-video-wrapper><video></video></div>\x27;' +
      'd.querySelector("video").src = URL.createObjectURL(new Blob([Uint8Array.from(atob("' + SAMPLE_WEBM.toString("base64") + '"), c => c.charCodeAt(0))], { type: "video/webm" })); document.body.append(d) }');
    const fetch = page.fetchMedia.bind(page);
    let reads = 0;
    t.mock.method(page, "fetchMedia", async (...args) => {
      const media = await fetch(...args);
      if (media?.bytes?.equals(SAMPLE_WEBM)) reads++;
      if (mode === "attachment") await tab.js('document.querySelector("#pres").dataset.attachmentId = "second"');
      else await tab.js(mode === "card" ? 'card.replaceWith(card.cloneNode(true))' : 'viewer.replaceWith(viewer.cloneNode(true))');
      return media;
    });
    await assert.rejects(page.waitMedia({ users: [], agents: [], attachments: [] }, {
      kind: "video", savedRound: { messageId: "u", threadUrl: url, turn: 1 }, deadline: Date.now() + 4500,
    }), error => error.code === "MEDIA_TIMEOUT" && error.mediaDiagnostic.stage === "attribution-mismatch");
    assert.equal(reads, 1, mode);
    assert.deepEqual(await tab.js('[clicks, closes, !!document.getElementById("viewer")]'), [1, 0, true], mode);
  }
});

test("06F recovery: a different historical owner blocks profile writes without resending", async t => {
  if (!tab) return t.skip("no Chrome on this machine");
  const home = mkdtempSync(join(tmpdir(), "muse-06f-history-"));
  const threadUrl = "https://muse.ai/thread/history-owner";
  const plugin = mountPlugin(home, {}, [{ id: "acc-01", label: "Fixture", status: "ready" }], [{
    id: "t-owner", accountId: "acc-01", accountLabel: "Fixture", accountIdentityKey: "0123456789abcdef",
    state: TASK_STATE.UNKNOWN, prompt: "Fixture", kind: "video", createdAt: Date.now() - 60_000,
    threadUrl, messageId: "u1", turn: 1,
  }]);
  try {
    await mountMusePage(threadUrl, modalHtml());
    const sends = t.mock.method(MusePage.prototype, "sendOnce", async () => assert.fail("unexpected generation"));
    t.mock.method(MuseBrowser.prototype, "withPage", async (_id, _opts, fn) => fn(tab, undefined));
    t.mock.method(MusePage.prototype, "openThread", async () => {});
    const session = t.mock.method(MusePage.prototype, "checkSession", async () =>
      ({ verdict: "signed-in", identity: { email: "different@example.test", source: "session" } }));
    const result = await plugin.action({ action: "recover-task", taskId: "t-owner" });
    assert.equal(result.body.ok, false);
    assert.equal(session.mock.callCount(), 2);
    assert.deepEqual(await tab.js('[__continueClicks, ...Array.from(document.querySelectorAll("input"), el => el.value)]'), [0, "", ""]);
    assert.equal(sends.mock.callCount(), 0);
    assert.equal(plugin.tasks().get("t-owner").state, TASK_STATE.UNKNOWN);
  } finally {
    plugin.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  }
});

test("06F: a legacy pending write or the same identity in another slot survives restart", () => {
  const home = mkdtempSync(join(tmpdir(), "muse-06f-ledger-"));
  try {
    const ledger = new ProfileGateLedger(home);
    ledger.record("old", undefined, "pending");
    ledger.record("known", "fingerprint-a", "unknown");
    const reopened = new ProfileGateLedger(home);
    assert.equal(reopened.get("old", "fingerprint-b")?.state, "pending");
    assert.equal(reopened.get("other", "fingerprint-a")?.state, "unknown");
    assert.equal(reopened.get("other", "fingerprint-b"), undefined);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
