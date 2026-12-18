import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { Readable } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { setImmediate as nextTurn } from "node:timers/promises";
import { apply } from "../index.js";
import { MuseBrowser } from "../lib/browser.js";
import { MusePage } from "../lib/muse.js";
import { AccountStore, TaskStore } from "../lib/store.js";
import { DatabaseSync } from "node:sqlite";
import { legacyThreadUrl } from "../lib/recovery.js";
import { MuseFailure } from "../lib/pool.js";

// Exercise the registered tools and the on-disk journal, replacing just the host
// services and browser I/O. Each test owns its data directory and page state.
function fixture(t, config = {}, accounts = [{ id: "acc-01", label: "Studio", status: "ready" }], tasks = []) {
  const home = mkdtempSync(join(tmpdir(), "muse-task-"));
  const root = join(home, "muse-media");
  mkdirSync(root);
  writeFileSync(join(root, "tasks.json"), JSON.stringify({ version: 1, tasks }));
  writeFileSync(join(root, "state.json"), JSON.stringify({
    selectedId: "acc-01", accounts,
  }));
  const state = { sends: 0, usedPct: 10, reply: "", readings: [] };
  const snapshot = () => ({
    agents: state.sends && state.reply ? [{ index: 1, text: state.reply }] : [],
    attachments: [], tail: "", users: state.sends ? [{ index: 0, id: "submitted", text: state.prompt }] : [],
  });
  // Stacking prototype mocks can leave the earlier mock installed after
  // teardown. Replace the implementation of one mock per method instead.
  const methods = new Map();
  const page = (name, fn) => {
    if (methods.has(name)) methods.get(name).mock.mockImplementation(fn);
    else methods.set(name, t.mock.method(MusePage.prototype, name, fn));
    return methods.get(name);
  };
  t.mock.method(MuseBrowser.prototype, "withPage", async (_account, _options, fn) => fn({ closed: false }));
  t.mock.method(MuseBrowser.prototype, "isRunning", () => true);
  page("snapshot", snapshot);
  page("waitReady", async () => "ready");
  page("checkSession", async () => ({ verdict: "signed-in" }));
  page("clearComposer", async () => {});
  page("setPrompt", async () => ({ length: 4 }));
  page("sendOnce", async ({ expectedPrompt }) => { state.prompt = expectedPrompt; state.sends++; return { fired: true }; });
  page("waitDelivery", async () => ({ evidence: "server-confirmed" }));
  page("roundUserAttachments", async () => ({ count: 0 }));
  page("readQuota", async () => {
    state.readings.push(state.usedPct);
    return { usedPct: state.usedPct };
  });
  const registry = new Map();
  const cleanups = [];
  const routes = new Map();
  const settingsEntry = { options: { name: "dsh-muse-media" } };
  const configValues = { homeDir: home, autoRefreshQuotaSeconds: 0, ...config };
  const services = {
    configEditor: { entries: () => [settingsEntry], edit(_entry, cb) { Object.assign(configValues, cb(configValues)); } },
    connection: { requestRejection: () => undefined },
    webServer: { register(def) { routes.set(def.path, def.handler); } },
    tools: { register(def) { registry.set(def.name, def); } },
    attachments: { imageLimits: { mediaTypes: ["image/png"] }, saveImage: async () => ({ attachmentId: "fixture" }) },
  };
  /**
   * `attachments` must be installed before `apply` reads it, but a test that replaces
   * `f.attachments.readImage` is writing to the object the runtime already captured.
   *
   * Leaving that replacement in place leaked into the next test in the same file: a mock built
   * around one test's `expected` array was still installed when a later test ran, so its assertion
   * fired on an unrelated call. It stayed hidden because the leaked mock happened to be overwritten
   * before the failing line — the order Node 24 uses. Node 22 ordered it the other way and the
   * failure surfaced in CI only.
   *
   * Restore the readImage a fixture was created with, so no test can reach another's mock.
   */
  const initialReadImage = services.attachments.readImage;
  const ctx = {
    get: (name) => services[name], inject(names, bind) { if (names.every(name => services[name])) bind(ctx); },
    effect(fn) { const cleanup = fn(); if (typeof cleanup === "function") cleanups.push(cleanup); },
  };
  apply(ctx, configValues);
  t.after(async () => {
    await nextTurn();
    for (const cleanup of cleanups.reverse()) await cleanup();
    // A no-op when the test never touched it; otherwise undo the leak.
    services.attachments.readImage = initialReadImage;
    rmSync(home, { recursive: true, force: true });
  });
  return {
    state, root, page, registry, attachments: services.attachments,
    async accounts() {
      const url = "/plugins/dsh-muse-media/accounts";
      let result;
      const req = { method: "GET", url, headers: { host: "localhost" },
        socket: { localAddress: "127.0.0.1", remoteAddress: "127.0.0.1" } };
      await routes.get(url)(req, { setHeader() {}, end(data) { result = JSON.parse(data); } });
      return result;
    },
    async restart() {
      await nextTurn();
      for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
      registry.clear();
      routes.clear();
      apply(ctx, configValues);
    },
    async attach(id, bytes) {
      const path = "/plugins/dsh-muse-media/task-file";
      const req = Readable.from([bytes]);
      Object.assign(req, { method: "POST", url: path + "?taskId=" + encodeURIComponent(id),
        headers: { host: "localhost", "content-type": "application/octet-stream" },
        socket: { localAddress: "127.0.0.1", remoteAddress: "127.0.0.1" } });
      let response;
      await routes.get(path)(req, { setHeader() {}, end(data) { response = JSON.parse(data); } });
      return response;
    },
    async picker(sessionId, action, more = {}) {
      const req = Readable.from([Buffer.from(JSON.stringify({ action, sessionId, ...more }))]);
      Object.assign(req, { method: "POST", headers: { host: "localhost" },
        socket: { localAddress: "127.0.0.1", remoteAddress: "127.0.0.1" } });
      let response;
      await routes.get("/plugins/dsh-muse-media/accounts/action")(req, { setHeader() {}, end(data) { response = JSON.parse(data); } });
      return response;
    },
    draw: (prompt = "test") => registry.get("muse_draw_image").execute({ prompt }),
    video: () => registry.get("muse_draw_video").execute({ prompt: "test" }),
    quota: () => registry.get("muse_quota").execute({}),
    tasks: () => new TaskStore(join(root, "tasks.json")).load().list(),
  };
}

const image = { bytes: Buffer.from("offline result"), mime: "image/png", kind: "image" };

// DSH can append the first tool result before executing its siblings. All
// image calls still belong to the same assistant message in the transcript.
function batchCall(roundIndex, { branch = "main", user = "order-1", callId = branch + roundIndex, count = 1 } = {}) {
  const args = { prompt: "轮次 " + roundIndex + "：A 猫、B 兔、C 熊、D 鹿", expectedCount: 4, roundIndex };
  const messages = [
    { id: user, role: "user", source: { kind: "user" }, content: [
      { type: "text", text: "连续执行以下三轮生成，每轮 4 张独立图片。三轮均执行，每轮最多一次正式生成调用。" },
    ] },
    { role: "assistant", content: Array.from({ length: count }, (_, i) => ({
      type: "tool-call", name: "muse_draw_image", id: i ? callId + i : callId,
    })) },
  ];
  const exec = { callId, rootCallId: callId, agent: { session: { id: branch, deriveMessages: () => messages } } };
  return [args, exec];
}

for (const counts of [[4, 4, 4], [1, 4, 4]]) {
  test("006-C three rounds submit only three prompts and deliver " + counts.join("/") + " in order", async t => {
    const f = fixture(t);
    const tool = f.registry.get("muse_draw_image");
    const ref = join(f.root, "ref.png");
    writeFileSync(ref, "reference");
    f.page("attachFiles", async files => {
      assert.deepEqual(files.map(p => readFileSync(p, "utf8")), ["reference"]);
      return { attached: 1 };
    });
    f.page("roundUserAttachments", async () => ({ count: 1 }));
    f.page("waitMedia", async (_, opts) => {
      assert.equal(opts.expectedCount, 4);
      assert.match(opts.expectedPrompt, /A 猫、B 兔、C 熊、D 鹿.*一次生成 4 张独立图片/s);
      const outputs = [..."ABCD"].slice(0, counts[f.state.sends - 1]).map(letter =>
        ({ ...image, bytes: Buffer.from(f.state.sends + letter) }));
      return { ...outputs[0], outputs, messageId: "u" + f.state.sends, turn: 1,
        threadUrl: "https://muse.ai/thread/" + f.state.sends, replyIds: ["r" + f.state.sends] };
    });
    f.attachments.saveImage = async ({ data }) => ({ attachmentId: data.toString() });
    for (const [i, count] of counts.entries()) {
      const [args, exec] = batchCall(i + 1);
      const result = await tool.execute({ ...args, image: ref }, exec);
      const blocks = tool.output.render({}, result);
      assert.deepEqual([result.outputCount, result.originalCount, result.attachmentPreviewCount,
        result.attachmentCount, result.expectedCount, result.roundIndex, result.incomplete],
        [count, count, count, 1, 4, i + 1, count !== 4]);
      assert.ok(blocks[0].text.includes(count + "/4"));
      const expected = [..."ABCD"].slice(0, count).map(letter => (i + 1) + letter);
      assert.deepEqual(blocks.filter(b => b.type === "image").map(b => b.attachment.attachmentId), expected);
      assert.deepEqual(result.outputs.map(o => readFileSync(o.path, "utf8")), expected);
      const row = f.tasks().find(task => task.id === result.taskId);
      assert.deepEqual([row.references, row.expectedCount, row.roundIndex, row.replyIds, !!row.incomplete],
        [["ref.png"], 4, i + 1, ["r" + (i + 1)], count !== 4]);
    }
    await assert.rejects(tool.execute(...batchCall(4)), { code: "INVALID_ARGS" });
    assert.equal(f.state.sends, 3);
    assert.equal(f.tasks().length, 3);
  });
}

test("006-C split calls stop before task creation; a fork, concurrency and restart cannot re-spend a round", async t => {
  const f = fixture(t);
  const draw = (...args) => f.registry.get("muse_draw_image").execute(...args);
  const duplicate = { code: "DUPLICATE_IMAGE_REQUEST" };
  for (let i = 1; i <= 3; i++) {
    await assert.rejects(draw(...batchCall(i, { count: 4 })), { code: "INVALID_ARGS" });
  }
  assert.equal(f.state.sends, 0);
  assert.equal(f.tasks().length, 0);
  f.page("waitMedia", async () => image);
  const first = draw(...batchCall(1));
  await assert.rejects(draw(...batchCall(1, { branch: "fork" })), duplicate);
  await first;
  await assert.rejects(draw(...batchCall(1, { callId: "new-attempt" })), duplicate);
  await f.restart();
  await assert.rejects(draw(...batchCall(1, { branch: "new-fork" })), duplicate);
  assert.equal(f.tasks().length, 1);
  // A receipt still protects a round after the bounded journal has rolled it out.
  writeFileSync(join(f.root, "tasks.json"), JSON.stringify({ version: 1, tasks: [] }));
  await f.restart();
  await assert.rejects(draw(...batchCall(1, { branch: "late-fork" })), duplicate);
  assert.equal(f.state.sends, 1);
  await draw(...batchCall(1, { user: "second-order" }));
  assert.equal(f.state.sends, 2);
});

for (const stage of ["click", "transport", "malformed", "delivery", "media"]) {
  test("006-C a lost " + stage + " response survives restart as unknown without another send", async t => {
    const f = fixture(t);
    const draw = (...args) => f.registry.get("muse_draw_image").execute(...args);
    if (["click", "transport", "malformed"].includes(stage)) f.page("sendOnce", async () => {
      f.state.sends++;
      if (stage === "transport") throw new Error("transport closed after dispatch");
      if (stage === "malformed") return {};
      return { fired: true, unconfirmed: true };
    });
    if (stage === "delivery") f.page("waitDelivery", async () => { throw new Error("delivery interrupted"); });
    f.page("waitMedia", async () => { throw new Error("timeout"); });
    await assert.rejects(draw(...batchCall(1)), { code: "OUTCOME_UNKNOWN" });
    await f.restart();
    await assert.rejects(draw(...batchCall(1, { branch: "fork" })), { code: "DUPLICATE_IMAGE_REQUEST" });
    assert.deepEqual(f.tasks().map(task => task.state), ["unknown"]);
    assert.equal(f.state.sends, 1);
  });
}

test("006-C input rejection or a confirmed non-click does not consume the round", async t => {
  const f = fixture(t);
  const draw = (...args) => f.registry.get("muse_draw_image").execute(...args);
  const [args, exec] = batchCall(1);
  await assert.rejects(draw({ ...args, image: join(f.root, "missing.png") }, exec));
  f.page("sendOnce", async () => ({ fired: false, reason: "prompt-mismatch" }));
  await assert.rejects(draw(args, exec), { code: "SEND_NOT_FIRED" });
  assert.equal(f.tasks()[0].sendAttemptedAt, undefined);
  await f.restart();
  f.page("sendOnce", async () => { f.state.sends++; return { fired: true }; });
  f.page("waitMedia", async () => image);
  await draw(args, exec);
  assert.equal(f.state.sends, 1);
});

test("006-C read-images preserves old paths across restart and never resubmits, even if the remote is unavailable", async t => {
  const f = fixture(t);
  const anchor = { threadUrl: "https://muse.ai/thread/history", messageId: "user", turn: 1, replyIds: ["reply"] };
  const outputs = [..."ABCD"].map(letter => ({ ...image, bytes: Buffer.from(letter) }));
  f.page("waitMedia", async (_, opts) => {
    assert.equal(opts.expectedCount, 4);
    if (opts.savedRound) assert.deepEqual(opts.savedRound, anchor);
    return { ...outputs[0], ...anchor, outputs: opts.savedRound ? outputs :
      [outputs[0], { error: "B missing" }, outputs[2], outputs[3]] };
  });
  f.page("openThread", async ({ url }) => assert.equal(url, anchor.threadUrl));
  const first = await f.registry.get("muse_draw_image").execute(...batchCall(1));
  assert.equal(first.outputCount, 3);
  const read = taskId => f.registry.get("muse_read_images").execute({ taskId });
  await f.restart();
  const restored = await read(first.taskId);
  assert.deepEqual([restored.added, restored.outputCount, restored.attachmentPreviewCount, restored.incomplete], [1, 4, 4, false]);
  assert.deepEqual(restored.outputs.map(row => readFileSync(row.path, "utf8")), [..."ABCD"]);
  for (const i of [0, 2, 3]) assert.equal(restored.outputs[i].path, first.outputs[i].path);
  assert.equal((await read(first.taskId)).added, 0);
  f.page("openThread", async () => { throw new Error("offline"); });
  const local = await read(first.taskId);
  assert.deepEqual(local.outputs, restored.outputs);
  assert.ok(local.warning);
  await assert.rejects(read("missing"), { code: "INVALID_ARGS" });
  assert.equal(readdirSync(join(f.root, "media")).length, 4);
  assert.equal(f.state.sends, 1);
});

test("four pictures from a single Muse turn yield four ordered chat attachments and four durable paths", async t => {
  const f = fixture(t);
  const tool = f.registry.get("muse_draw_image");
  const threadUrl = "https://muse.ai/thread/four";
  const user = { id: "user", index: 0, text: "four" };
  const attachments = [..."ABCD"].map(image => ({
    image, video: "", testId: "image", width: 800, height: 900, userIndex: 0,
  }));
  f.page("snapshot", async () => f.state.sends
    ? { href: threadUrl, users: [user], agents: [], attachments, stop: false }
    : { href: "https://muse.ai/thread/new", users: [], agents: [], attachments: [], stop: false });
  f.page("fetchMedia", async src => ({ mime: "image/png", bytes: Buffer.from(src) }));
  f.attachments.saveImage = async ({ data }) => ({ attachmentId: data.toString() });
  const result = await f.draw("four");
  const blocks = tool.output.render({}, result);
  assert.deepEqual(blocks.filter(b => b.type === "image").map(b => b.attachment.attachmentId), [..."ABCD"]);
  assert.equal(result.outputCount, 4);
  assert.equal(result.originalCount, 4);
  assert.equal(result.path, result.outputs[0].path);
  const [record] = f.tasks();
  assert.equal(record.messageId, "user");
  assert.equal(record.threadUrl, threadUrl);
  assert.deepEqual(record.outputs.map(item => readFileSync(item.path, "utf8")), [..."ABCD"]);
  assert.equal(f.state.sends, 1);
});

test("one send delivers an ordered gallery, even if a download and a chat preview fail", async t => {
  const f = fixture(t);
  const anchor = { threadUrl: "https://muse.ai/thread/gallery", messageId: "user", turn: 1 };
  const parts = [1, 2, 3, 4].map(n => ({ ...image, ...anchor, bytes: Buffer.from([n]), width: n * 800, height: 900 }));
  f.page("waitMedia", async (_, opts) => ({
    ...parts[0], outputs: opts.savedRound ? parts : [parts[0], { error: "missing B" }, { ...parts[2], previewOnly: true }, parts[3]],
  }));
  f.page("openThread", async ({ url }) => assert.equal(url, anchor.threadUrl));
  f.attachments.saveImage = async ({ data }) => {
    if (data[0] === 3) throw new Error("DSH preview unavailable");
    return { attachmentId: "image-" + data[0] };
  };
  const result = await f.draw();
  assert.equal(result.outputCount, 3);
  assert.equal(result.originalCount, 2);
  assert.equal(result.attachmentCount, 0);
  assert.equal(result.path, result.outputs[0].path);
  const blocks = f.registry.get("muse_draw_image").output.render({}, result);
  assert.deepEqual(blocks.filter(b => b.type === "image").map(b => b.attachment.attachmentId), ["image-1", "image-4"]);
  assert.match(blocks.map(b => b.text).join(" "), /missing B.*仅预览.*DSH preview unavailable/s);
  const [record] = f.tasks();
  assert.deepEqual(record.outputs.map(row => row.width), [800, undefined, 2400, 3200]);
  const history = async () => (await f.picker("", "close-task", { taskId: record.id })).snapshot.history[0];
  assert.equal((await history()).partial, true);
  const rescan = () => f.picker("", "rescan-images", { taskId: record.id });
  assert.equal((await rescan()).added, 1);
  assert.equal((await rescan()).added, 0);
  assert.deepEqual(f.tasks()[0].outputs.map(row => readFileSync(row.path)[0]), [1, 2, 3, 4]);
  const saved = await history();
  assert.equal(saved.partial, false);
  assert.equal(saved.outputs.length, 4);
  rmSync(saved.outputs[2].filePath);
  assert.equal((await history()).partial, true);
  assert.equal((await rescan()).added, 1);
  assert.equal(f.state.sends, 1);
});

test("rescanning a legacy delivery matches the fourth file by hash without any send or overwrite", async t => {
  const anchor = { threadUrl: "https://muse.ai/thread/legacy", messageId: "original", turn: 1 };
  const task = { ...anchor, id: "old", kind: "image", state: "delivered", accountId: "acc-01", media: "01.webp" };
  const f = fixture(t, {}, undefined, [task]);
  const dir = join(f.root, "media");
  mkdirSync(dir, { recursive: true });
  const old = join(dir, task.media);
  writeFileSync(old, "D");
  const parts = [..."ABCD"].map(letter => ({ ...image, ...anchor, bytes: Buffer.from(letter) }));
  f.page("openThread", async ({ url }) => assert.equal(url, anchor.threadUrl));
  f.page("waitMedia", async (_, opts) => {
    assert.deepEqual(opts.savedRound, anchor);
    return { ...parts[0], outputs: parts };
  });
  const rescan = () => f.picker("", "rescan-images", { taskId: task.id });
  assert.equal((await rescan()).added, 3);
  assert.equal((await rescan()).added, 0);
  const [saved] = f.tasks();
  assert.equal(saved.outputs[3].path, old);
  assert.deepEqual(saved.outputs.map(row => readFileSync(row.path, "utf8")), [..."ABCD"]);
  parts.pop();
  assert.equal((await rescan()).ok, false);
  assert.deepEqual(f.tasks()[0].outputs, saved.outputs);
  assert.equal(readdirSync(dir).length, 4);
  assert.equal(f.state.sends, 0);
});

test("empty reference lists stop both tools before creating a task", async t => {
  const f = fixture(t);
  for (const name of ["muse_draw_image", "muse_draw_video"]) {
    const tool = f.registry.get(name);
    assert.equal(tool.parameters.properties.image.minItems, 1);
    for (const image of [[], "[]", " [ ] "]) {
      await assert.rejects(tool.execute({ prompt: "test", image }), { code: "INVALID_ARGS" });
    }
  }
  assert.deepEqual(f.tasks(), []);
  assert.equal(f.state.sends, 0);
});

test("invalid second reference preserves all 40 journal entries and removes partial uploads", async t => {
  const history = Array.from({ length: 40 }, (_, i) => ({
    id: "prior-" + i, kind: "image", state: "delivered", createdAt: i + 1, updatedAt: i + 1,
  }));
  const f = fixture(t, {}, undefined, history);
  const journal = join(f.root, "tasks.json");
  const before = readFileSync(journal);
  for (const kind of ["image", "video"]) {
    await assert.rejects(f.registry.get("muse_draw_" + kind).execute({ prompt: "test",
      image: ["data:image/png;base64,YQ==", join(f.root, "absent.png")] }), /本次未发送/);
    await assert.rejects(f.registry.get("muse_draw_" + kind).execute({ prompt: "test",
      image: f.root }), /本次未发送.*不是普通文件/);
    assert.deepEqual(readFileSync(journal), before);
  }
  assert.deepEqual(readdirSync(join(f.root, "media")), []);
  assert.equal(f.state.sends, 0);
});

test("accounts polls never clean references, even while a stale directory is locked (#6)", { timeout: 10_000 }, async t => {
  const f = fixture(t);
  const dir = join(f.root, "media", "refs-locked");
  mkdirSync(dir, { recursive: true });
  const old = new Date(Date.now() - 3600_000);
  utimesSync(dir, old, old);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const rm = fs.rm;
  let attempts = 0;
  t.mock.method(fs, "rm", async (path, options) => {
    if (path !== dir) return rm(path, options);
    attempts++;
    started.resolve();
    await release.promise;
    throw Object.assign(new Error("locked"), { code: "EPERM" });
  });
  await f.restart();
  await started.promise;
  try {
    assert.equal((await f.accounts()).accounts.length, 1);
    assert.ok(existsSync(dir));
  } finally {
    release.resolve();
  }
  await nextTurn();
  for (let i = 0; i < 3; i++) await f.accounts();
  assert.equal(attempts, 1);
  assert.ok(existsSync(dir));
  const manual = await f.picker("", "clear-media");
  assert.equal(manual.failed, 1);
  assert.match(manual.error, /locked/);
});

test("startup sweeps only stale reference copies, and manual clear handles fresh read-only copies", { timeout: 10_000 }, async t => {
  const f = fixture(t);
  const media = join(f.root, "media");
  const stale = join(media, "refs-old");
  const fresh = join(media, "refs-fresh");
  const other = join(media, "unrelated");
  const old = new Date(Date.now() - 3600_000);
  for (const dir of [stale, fresh, other]) {
    mkdirSync(join(dir, "local-1"), { recursive: true });
    const copy = join(dir, "local-1", "copy.jpg");
    writeFileSync(copy, "data");
    if (dir !== other) chmodSync(copy, 0o444);
    if (dir !== fresh) utimesSync(dir, old, old);
  }
  await f.restart();
  for (let i = 0; i < 200 && existsSync(stale); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(!existsSync(stale));
  assert.ok(existsSync(fresh));
  assert.ok(existsSync(other));
  const result = await f.picker("", "clear-media");
  assert.equal(result.removed, 1);
  assert.equal(result.failed, 0);
  assert.ok(!existsSync(fresh));
  assert.ok(existsSync(other));
});

test("read-only source stays read-only and task cleanup removes only its copy", async t => {
  const f = fixture(t);
  const source = join(f.root, "original.jpg");
  writeFileSync(source, "original");
  chmodSync(source, 0o444);
  let copy;
  try {
    f.page("attachFiles", async ([path]) => {
      copy = path;
      if (process.platform === "win32") assert.ok(statSync(path).mode & 0o200);
      return { attached: 1 };
    });
    f.page("waitMedia", async () => image);
    await f.registry.get("muse_draw_image").execute({ prompt: "test", image: source });
    assert.ok(copy && !existsSync(copy));
    assert.equal(statSync(source).mode & 0o200, 0);
    assert.equal(readFileSync(source, "utf8"), "original");
  } finally {
    chmodSync(source, 0o600);
  }
});

test("a busy page still rejects invalid input promptly and keeps valid queued references available", { timeout: 5000 }, async t => {
  const f = fixture(t);
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  f.page("waitMedia", async () => {
    if (f.state.sends === 1) {
      started.resolve();
      await finish.promise;
    }
    return image;
  });
  f.page("attachFiles", async files => {
    assert.deepEqual(files.map(file => readFileSync(file, "utf8")), ["a", "original", "original"]);
    return { attached: files.length };
  });
  const first = f.draw("first");
  await started.promise;
  const tool = f.registry.get("muse_draw_image");
  const local = join(f.root, "my reference.png");
  writeFileSync(local, "original");
  const queued = tool.execute({ prompt: "queued", image: ["data:image/png;base64,YQ==", local, pathToFileURL(local).href] });
  try {
    await assert.rejects(tool.execute({ prompt: "invalid", image: join(f.root, "missing.png") }), /本次未发送/);
    await nextTurn();
    assert.deepEqual(f.tasks().map(task => task.prompt).sort(), ["first", "queued"]);
    assert.equal(f.tasks().find(task => task.prompt === "queued").state, "queued");
    writeFileSync(local, "changed while queued");
    assert.equal(f.state.sends, 1);
    assert.equal((await f.picker("", "clear-media")).removed, 0);
  } finally {
    finish.resolve();
    await Promise.all([first, queued]);
  }
  assert.equal(f.state.sends, 2);
  assert.ok(f.tasks().every(task => task.state === "delivered"));
  assert.ok(readdirSync(join(f.root, "media")).every(name => !name.startsWith("refs-")));
});

test("late edits to the parent cannot confirm a revision; its own echo can start media polling", async t => {
  const href = "https://muse.ai/thread/lemon";
  const parent = { id: "parent", index: 0, text: "lemon" };
  const baseline = { href, users: [parent], agents: [{ text: "old" }], attachments: [], stop: false,
    composer: { text: "", attachments: 0 } };
  let snapshot = { ...baseline, agents: [{ text: "late change" }] };
  const page = new MusePage({ closed: false });
  t.mock.method(page, "snapshot", async () => snapshot);
  const options = { revision: { threadUrl: href, turn: 1, messageId: parent.id },
    expectedPrompt: "Make the lemon green.", unknownMs: 0 };
  assert.equal((await page.waitDelivery(baseline, options)).unknown, true);
  snapshot = { ...baseline, users: [parent, { id: "new", index: 2, text: options.expectedPrompt }] };
  assert.equal((await page.waitDelivery(baseline, { ...options, unknownMs: 500 })).evidence, "user-bubble");
});

test("a clipped revision requires a unique adjacent parent and fresh child with the full prompt", async t => {
  const href = "https://muse.ai/thread/clipped";
  const first = { id: "first", text: "original" };
  const parent = { id: "parent", text: "earlier edit" };
  const child = { id: "child", text: "this edit" };
  const baseline = { href, users: [first, parent], agents: [], attachments: [], stop: false,
    composer: { text: "", attachments: 0 } };
  const revision = { threadUrl: href, turn: 2, messageId: parent.id };
  let snapshot;
  const page = new MusePage({ closed: false });
  t.mock.method(page, "snapshot", async () => snapshot);
  const check = (users, url = href, parentRevision = revision) => {
    snapshot = { ...baseline, href: url, users };
    return page.waitDelivery(baseline, { revision: parentRevision, expectedPrompt: child.text, unknownMs: 0 });
  };
  assert.deepEqual((await check([parent, child])).round, { threadUrl: href, messageId: child.id, turn: 3 });
  for (const users of [[first, child], [parent, { ...child, text: "this" }], [parent, { ...child, id: first.id }],
    [parent, { text: child.text }], [parent, parent, child], [child, parent, child], [parent, child, first]]) {
    assert.equal((await check(users)).unknown, true);
  }
  assert.equal((await check([parent, child], "https://muse.ai/thread/other")).unknown, true);
  assert.equal((await check([parent, child], href, { ...revision, messageId: undefined })).unknown, true);
});

test("images forward an explicit square ratio but leave an unspecified brief untouched", async t => {
  const f = fixture(t);
  f.page("waitMedia", async () => image);
  const tool = f.registry.get("muse_draw_image");
  await tool.execute({ prompt: "portrait", size: "1:1" });
  assert.equal(f.state.prompt, "portrait\n\n(Preferred aspect ratio: 1:1)");
  await tool.execute({ prompt: "portrait" });
  assert.equal(f.state.prompt, "portrait");
});

test("a missing delivered file can be retrieved or reattached without another send", async t => {
  const f = fixture(t);
  const anchor = { threadUrl: "https://muse.ai/thread/missing", messageId: "original", turn: 1 };
  f.page("waitMedia", async (_, options) => {
    if (options.savedRound) assert.equal(options.savedRound.messageId, anchor.messageId);
    return { ...image, ...anchor };
  });
  f.page("openThread", async ({ url }) => assert.equal(url, anchor.threadUrl));
  const first = await f.draw();
  rmSync(first.path);
  const act = name => f.picker("", name, { taskId: first.taskId });
  const [missing] = (await act("close-task")).snapshot.history;
  assert.equal(missing.state, "delivered");
  assert.equal(missing.missingFile, true);
  assert.equal(missing.recoverable, true);
  assert.equal(missing.media, undefined);
  assert.equal((await act("recover-task")).ok, true);
  const [saved] = f.tasks();
  assert.deepEqual(readFileSync(saved.media), image.bytes);
  assert.equal((await act("recover-task")).ok, false);
  rmSync(saved.media);
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQAAAABJRU5ErkJggg==", "base64");
  assert.equal((await f.attach(saved.id, png)).ok, true);
  assert.deepEqual(readFileSync(f.tasks()[0].media), png);
  assert.equal(f.tasks()[0].resolvedBy, "local");
  assert.equal((await f.attach(saved.id, png)).ok, false);
  assert.equal(f.state.sends, 1);
});

test("a failed account usage write preserves the delivered video", async t => {
  const f = fixture(t);
  f.page("waitMedia", async () => ({ ...image, kind: "video", mime: "video/mp4" }));
  const update = AccountStore.prototype.update;
  let rejectedWrites = 0;
  t.mock.method(AccountStore.prototype, "update", function (id, patch) {
    if (patch.lastUsedAt !== undefined) {
      rejectedWrites++;
      throw new Error("account store unavailable");
    }
    return update.call(this, id, patch);
  });
  const result = await f.video();
  assert.equal(rejectedWrites, 1);
  assert.equal(f.state.sends, 1);
  const [task] = f.tasks();
  assert.equal(task.id, result.taskId);
  assert.equal(task.state, "delivered");
  assert.equal(task.media, result.path);
  assert.deepEqual(readFileSync(result.path), image.bytes);
});

test("account selection explains the same local reset instant as the quota receipt", async t => {
  const resetAt = Date.UTC(new Date().getUTCFullYear() + 1, 11, 19, 16, 5, 59);
  const quota = { usedPct: 2, reset: "12月19日", resetAt, at: Date.now() };
  const f = fixture(t, {}, [{ id: "acc-01", label: "Studio", status: "ready", quota }]);
  f.page("readQuota", async () => ({ ...quota }));
  f.page("waitMedia", async () => image);
  const expected = new Intl.DateTimeFormat("zh-CN", {
    year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(resetAt);
  const receipt = await f.quota();
  const result = await f.draw();
  assert.equal(receipt.reset, quota.reset);
  assert.ok(receipt.summary.includes(expected), receipt.summary);
  assert.ok(result.accountReason.includes(expected), result.accountReason);
});

test("a failed chat attachment returns a text receipt for the saved image", async t => {
  const f = fixture(t);
  f.page("waitMedia", async () => image);
  f.attachments.saveImage = async () => { throw new Error("attachment store unavailable"); };
  const result = await f.draw();
  assert.equal(f.state.sends, 1);
  const [task] = f.tasks();
  assert.equal(task.id, result.taskId);
  assert.equal(task.state, "delivered");
  assert.equal(task.media, result.path);
  assert.deepEqual(readFileSync(result.path), image.bytes);
  assert.equal(result.attachment, undefined);
  assert.match(result.attachmentWarning, /聊天预览/);
  const blocks = f.registry.get("muse_draw_image").output.render({}, result);
  assert.deepEqual(blocks.map(block => block.type), ["text"]);
  for (const value of [result.path, result.taskId, result.attachmentWarning]) assert.ok(blocks[0].text.includes(value));
});

test("video prompts carry only requested ratios and receipts describe the returned file", async t => {
  const f = fixture(t);
  const tool = f.registry.get("muse_draw_video");
  let specs = { width: 960, height: 960, durationSeconds: 5.04 };
  f.page("waitMedia", async () => ({ ...image, kind: "video", mime: "video/mp4", ...specs }));
  const result = await tool.execute({ prompt: "watch", size: "16:9", seconds: 8 });
  assert.equal(f.state.prompt, "watch\n\n(Preferred aspect ratio: 16:9; Target duration: 8 seconds)");
  assert.equal(result.aspectRatio, "1:1");
  const render = raw => tool.output.render({}, raw)[0].text;
  const receipt = render({ ...result, seconds: 63.3 });
  assert.match(receipt, /960 × 960（1:1） · 时长 5\.04 秒/);
  assert.match(receipt, /生成耗时 63 秒/);
  assert.doesNotMatch(receipt, /16:9|8 秒/);
  specs = { width: 832, height: 1104, durationSeconds: 5 };
  const portrait = await tool.execute({ prompt: "portrait" });
  assert.equal(portrait.aspectRatio, "52:69");
  assert.match(render(portrait), /832 × 1104/);
  assert.doesNotMatch(render(portrait), /52:69|3:4/);
  specs = {};
  const unknown = await tool.execute({ prompt: "watch" });
  assert.equal(f.state.prompt, "watch");
  assert.doesNotMatch(render(unknown), /成片规格|时长|16:9/);
});

for (const enabled of [false, true]) {
  test(`the full image brief reaches the send boundary with independent generation ${enabled}`, async (t) => {
    const f = fixture(t, { independentGeneration: enabled });
    const brief = "为频道 @audio88 生成头像。4096 × 4096，PNG，sRGB。\n\n烟紫卡带。保留完整方图。";
    let written, expected;
    f.page("setPrompt", async (text) => { written = text; return { length: text.length }; });
    f.page("sendOnce", async (options) => { expected = options?.expectedPrompt; return { fired: true }; });
    f.page("waitMedia", async () => image);
    await f.draw(brief);
    assert.equal(f.tasks()[0].prompt, brief);
    assert.equal(written, brief);
    assert.equal(expected, written);
  });
}

for (const kind of ["image", "video"]) {
  test(kind + " revisions follow the selected work through two edits and leave new work independent", async (t) => {
    const f = fixture(t);
    const tool = f.registry.get("muse_draw_" + kind);
    const opens = [], resets = [], sends = [];
    let thread = 0, turn = 0;
    f.page("openRevision", async (revision, prompts) => {
      opens.push(revision);
      assert.ok(prompts.includes(sends[turn - 1]));
    });
    f.page("clearComposer", async ({ fresh }) => {
      resets.push(fresh);
      if (fresh) { thread++; turn = 0; }
    });
    f.page("sendOnce", async ({ expectedPrompt }) => {
      sends.push(expectedPrompt);
      return { fired: true };
    });
    f.page("waitMedia", async () => ({
      ...image, mime: kind === "video" ? "video/mp4" : image.mime, kind,
      threadUrl: "https://muse.ai/thread/work-" + thread, turn: ++turn, messageId: "msg-" + turn,
    }));
    const first = await tool.execute({ prompt: "画一枚卡带" });
    const edit = await tool.execute({ prompt: "背景改蓝", continueFromTaskId: first.taskId });
    const final = await tool.execute({ prompt: "再暗一点", continueFromTaskId: edit.taskId });
    await tool.execute({ prompt: "全新的项目" });
    assert.deepEqual(resets, [true, false, false, true]);
    assert.deepEqual(opens, [1, 2].map(turn => ({ threadUrl: "https://muse.ai/thread/work-1", turn, messageId: "msg-" + turn })));
    assert.equal(sends[0], "画一枚卡带");
    assert.deepEqual(sends.slice(1, 3), ["背景改蓝", "再暗一点"]);
    assert.equal(sends[3], "全新的项目");
    const saved = f.tasks().find(row => row.id === final.taskId);
    assert.equal(saved.parentTaskId, edit.taskId);
    assert.equal(saved.threadUrl, opens[0].threadUrl);
    assert.equal(saved.turn, 3);
    assert.equal(saved.messageId, "msg-3");
  });
}

test("a clipped delivery persists the absolute revision before waiting for media", async t => {
  const threadUrl = "https://muse.ai/thread/clipped";
  const parent = { id: "parent", state: "delivered", kind: "image", accountId: "acc-01", threadUrl,
    prompt: "parent", messageId: "second", turn: 2 };
  const round = { threadUrl, messageId: "third", turn: 3 };
  const f = fixture(t, {}, undefined, [parent]);
  f.page("openRevision", async () => {});
  f.page("waitDelivery", async () => ({ evidence: "user-bubble", round, snapshot: { href: threadUrl,
    users: [{ id: "second" }, { id: "third", text: "edit" }] } }));
  f.page("waitMedia", async (_, { savedRound }) => {
    assert.deepEqual(savedRound, round);
    const task = f.tasks().find(row => row.parentTaskId === parent.id);
    assert.deepEqual([task.threadUrl, task.messageId, task.turn], [threadUrl, "third", 3]);
    return { ...image, ...round };
  });
  await f.registry.get("muse_draw_image").execute({ prompt: "edit", continueFromTaskId: parent.id });
  assert.equal(f.state.sends, 1);
});

test("a different intervening work does not become the target of an edit", async (t) => {
  const f = fixture(t);
  let threadUrl, serial = 0;
  f.page("clearComposer", async ({ fresh }) => {
    if (fresh) threadUrl = "https://muse.ai/thread/work-" + ++serial;
  });
  f.page("waitMedia", async (_baseline, { revision }) =>
    ({ ...image, threadUrl, turn: (revision?.turn ?? 0) + 1 }));
  const original = await f.draw("卡带");
  await f.draw("海边");
  assert.equal(threadUrl, "https://muse.ai/thread/work-2");
  f.page("openRevision", async revision => { threadUrl = revision.threadUrl; });
  const edit = await f.registry.get("muse_draw_image").execute({ prompt: "卡带改蓝", continueFromTaskId: original.taskId });
  assert.equal(f.tasks().find(row => row.id === edit.taskId).threadUrl, "https://muse.ai/thread/work-1");
});

test("an unknown or legacy task cannot accidentally start a new chat", async (t) => {
  const f = fixture(t);
  f.page("waitMedia", async () => image);
  const legacy = await f.draw();
  for (const id of ["missing", "", legacy.taskId]) {
    await assert.rejects(f.registry.get("muse_draw_image").execute({ prompt: "改蓝", continueFromTaskId: id }),
      { code: "REVISION_UNAVAILABLE" });
  }
  assert.equal(f.tasks().length, 1);
  assert.equal(f.state.sends, 1);
});

test("two consecutive tasks: a wedged first page is recycled and the second task succeeds", async (t) => {
  // The 2026-12-04 shape (#1): the shell loads with no composer and never
  // recovers, CDP stays healthy, and every later attempt reuses the same page
  // because a page already on the muse.ai origin is not re-navigated. The
  // browser that served the wedged page must not survive the first task.
  const f = fixture(t);
  const closed = [];
  t.mock.method(MuseBrowser.prototype, "close", async (id, options) => {
    closed.push([id, options?.reason]);
    return true;
  });
  let readyState = "no-composer";
  // A wait that proved the full stuck sequence (sustained, reloaded, still
  // missing) — the only shape allowed to mark the diagnostic pageStuck.
  f.page("waitReady", async function () {
    if (readyState === "no-composer") {
      this.lastReadyDiagnostic = { path: "/thread/new", state: readyState, waitedMs: 45_000, reloaded: true, pageStuck: true };
    }
    return readyState;
  });
  f.page("waitMedia", async () => ({ ...image, threadUrl: "https://muse.ai/thread/recovered", turn: 1 }));

  await assert.rejects(f.draw(), { code: "PAGE_NOT_READY" });
  assert.deepEqual(closed, [["acc-01", "页面卡死，回收浏览器"]]);
  assert.equal(f.state.sends, 0, "the wedged task never reached the send boundary");

  // The next task reopens the browser (the fixture's withPage stands in for
  // that reopen) and completes, with exactly one send across both tasks.
  readyState = "ready";
  const second = await f.draw();
  assert.ok(second.taskId);
  assert.equal(f.state.sends, 1);
  assert.equal(closed.length, 1, "a successful task does not recycle anything");
  assert.deepEqual(f.tasks().map((row) => row.state).sort(), ["delivered", "failed"]);
});

test("a wedged page during quota reading is recycled too", async (t) => {
  const f = fixture(t);
  const closed = [];
  t.mock.method(MuseBrowser.prototype, "close", async (id, options) => {
    closed.push([id, options?.reason]);
    return true;
  });
  f.page("waitReady", async function () {
    this.lastReadyDiagnostic = { path: "/thread/new", state: "no-composer", waitedMs: 40_000, reloaded: true, pageStuck: true };
    return "no-composer";
  });
  // The quota tool still answers (with whatever it held before); the wedged
  // browser behind it must not be left for the next generation.
  await f.quota();
  assert.deepEqual(closed, [["acc-01", "额度读取时页面卡死，回收浏览器"]]);
});

test("a PAGE_SCRIPT error and a lone missing upload input do not recycle the browser", async (t) => {
  // Neither says the shell is wedged: one is an ordinary page exception, the
  // other can be a markup change on an otherwise rendered page. Recycling on
  // either would churn browsers for failures a fresh page may not fix.
  {
    const f = fixture(t);
    const closed = [];
    t.mock.method(MuseBrowser.prototype, "close", async (id, options) => {
      closed.push([id, options?.reason]);
      return true;
    });
    f.page("checkSession", async () => {
      throw new MuseFailure("页面脚本出错：boom", { code: "PAGE_SCRIPT" });
    });
    await assert.rejects(f.draw(), { code: "PAGE_SCRIPT" });
    assert.deepEqual(closed, []);
    assert.equal(f.state.sends, 0);
  }
  {
    const f = fixture(t);
    const closed = [];
    t.mock.method(MuseBrowser.prototype, "close", async (id, options) => {
      closed.push([id, options?.reason]);
      return true;
    });
    f.page("attachFiles", async () => {
      throw new MuseFailure("找不到上传控件，已停止（不会在没有参考图的情况下提交）。", {
        code: "NO_UPLOAD_INPUT",
        kind: "attachment-incomplete",
        stage: "attach",
      });
    });
    const pixel = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=";
    await assert.rejects(
      f.registry.get("muse_draw_image").execute({ prompt: "test", image: pixel }),
      { code: "NO_UPLOAD_INPUT" },
    );
    assert.deepEqual(closed, []);
    assert.equal(f.state.sends, 0);
  }
});

test("a no-composer that was never proven stuck keeps the browser", async (t) => {
  // Review boundary: a page still loading for most of the wait that only
  // samples no-composer at the end has pageStuck=false. The task reports the
  // timeout; recycling waits for sustained + reloaded + still missing.
  const f = fixture(t);
  const closed = [];
  t.mock.method(MuseBrowser.prototype, "close", async (id, options) => {
    closed.push([id, options?.reason]);
    return true;
  });
  f.page("waitReady", async function () {
    this.lastReadyDiagnostic = { path: "/thread/new", state: "no-composer", waitedMs: 45_000, reloaded: false, pageStuck: false };
    return "no-composer";
  });
  await assert.rejects(f.draw(), { code: "PAGE_NOT_READY" });
  assert.deepEqual(closed, []);
  assert.equal(f.state.sends, 0);
});

test("a revision on a signed-out account never tries the second account", async (t) => {
  const f = fixture(t, {}, ["acc-01", "acc-02"].map(id => ({ id, label: id, status: "ready" })));
  f.page("waitMedia", async () => ({ ...image, threadUrl: "https://muse.ai/thread/test", turn: 1 }));
  const first = await f.draw();
  const accounts = [];
  t.mock.method(MuseBrowser.prototype, "withPage", async (id, _options, fn) => {
    accounts.push(id);
    return fn({ closed: false });
  });
  f.page("waitReady", async () => "signed-out");
  await assert.rejects(f.registry.get("muse_draw_image").execute({ prompt: "改蓝", continueFromTaskId: first.taskId }));
  assert.ok(accounts.length > 0 && accounts.every(id => id === first.account));
  assert.equal(f.state.sends, 1);
});

for (const kind of ["image", "video"]) {
  test(kind + " stops on sign-out when an account was requested", async t => {
    const accounts = ["acc-01", "acc-02"].map(id => ({ id, label: id, status: "ready" }));
    const f = fixture(t, {}, accounts);
    const opened = [];
    t.mock.method(MuseBrowser.prototype, "withPage", async (id, _options, fn) => {
      opened.push(id);
      return fn({ closed: false });
    });
    f.page("waitReady", async () => opened.at(-1) === "acc-01" ? "signed-out" : "ready");
    f.page("waitMedia", async () => ({ ...image, kind, mime: kind === "video" ? "video/mp4" : image.mime }));
    const tool = f.registry.get("muse_draw_" + kind);
    await assert.rejects(tool.execute({ account: "acc-01", prompt: "new work" }), { code: "SIGNED_OUT" });
    assert.ok(opened.length > 0 && opened.every(id => id === "acc-01"));
    assert.equal(f.state.sends, 0);
    const automatic = await tool.execute({ prompt: "new work" });
    assert.equal(automatic.account, "acc-02");
  });

  test(kind + " validates the account for task revisions and pinned chats before sending", async t => {
    const f = fixture(t, {}, [
      { id: "acc-01", label: "Main", status: "ready" },
      { id: "acc-02", label: "Studio", status: "ready" },
    ]);
    const url = "https://muse.ai/thread/account-check";
    const tool = f.registry.get("muse_draw_" + kind);
    f.page("openSelectedThread", async () => 1);
    f.page("openRevision", async () => {});
    f.page("waitMedia", async () => ({ ...image, kind, mime: kind === "video" ? "video/mp4" : image.mime, threadUrl: url, turn: 1 }));
    const first = await tool.execute({ account: "Studio", prompt: "original" });
    assert.equal(f.tasks().find(row => row.id === first.taskId).accountId, "acc-02");
    await f.picker("pinned", "import-thread", { accountId: "acc-02", url });
    for (const pinned of [false, true]) {
      const ctx = pinned ? { agent: { session: { id: "pinned" } } } : undefined;
      const args = pinned ? { prompt: "edit" } : { prompt: "edit", continueFromTaskId: first.taskId };
      const sends = f.state.sends;
      await assert.rejects(tool.execute({ ...args, account: "acc-01" }, ctx), { code: "REVISION_ACCOUNT_MISMATCH" });
      await assert.rejects(tool.execute({ ...args, account: "unknown" }, ctx), { code: "UNKNOWN_ACCOUNT" });
      assert.equal(f.state.sends, sends);
      await tool.execute({ ...args, account: "studio" }, ctx);
      assert.equal(f.state.sends, sends + 1);
    }
  });
}

test("duplicate labels require an account ID on all three tools", async t => {
  const accounts = ["acc-01", "acc-02"].map(id => ({ id, label: "Studio", status: "ready" }));
  const f = fixture(t, {}, accounts);
  for (const name of ["muse_draw_image", "muse_draw_video", "muse_quota"]) {
    const tool = f.registry.get(name);
    const args = name === "muse_quota" ? {} : { prompt: "new work" };
    await assert.rejects(tool.execute({ ...args, account: "Studio" }), { code: "AMBIGUOUS_ACCOUNT" });
  }
  assert.equal(f.state.sends, 0);
  assert.equal(f.state.readings.length, 0);
  f.page("waitMedia", async () => image);
  const first = await f.registry.get("muse_draw_image").execute({ prompt: "new work", account: "acc-02" });
  assert.equal(f.tasks().find(row => row.id === first.taskId).accountId, "acc-02");
});

test("pinned web threads apply to both media tools in just their DSH session", async (t) => {
  const f = fixture(t);
  const url = "https://muse.ai/thread/manual-history";
  const ctx = id => ({ agent: { session: { id } } });
  const opens = [], sends = [];
  f.page("openSelectedThread", async url => { opens.push(url); return 7; });
  f.page("sendOnce", async opts => { sends.push(opts); return { fired: true }; });
  f.page("waitMedia", async (_baseline, { kind, revision }) => ({
    ...image, kind, mime: kind === "video" ? "video/mp4" : image.mime,
    threadUrl: revision?.threadUrl ?? "https://muse.ai/thread/fresh", turn: revision ? 8 : 1,
  }));
  const bad = await f.picker("A", "import-thread", { accountId: "acc-01", url: "https://example.org/thread/id" });
  assert.equal(bad.ok, false);
  const pin = await f.picker("A", "import-thread", { accountId: "acc-01", title: "卡带", url });
  assert.equal(pin.threads[0].title, "卡带");
  assert.equal((await f.picker("B", "list-threads")).selected, null);
  for (const kind of ["image", "video"]) await f.registry.get("muse_draw_" + kind).execute({ prompt: "续改" }, ctx("A"));
  await f.registry.get("muse_draw_image").execute({ prompt: "新任务" }, ctx("B"));
  assert.equal((await f.picker("A", "select-thread", { key: null })).selected, null);
  await f.registry.get("muse_draw_image").execute({ prompt: "新任务" }, ctx("A"));
  assert.deepEqual(opens, [url, url]);
  assert.deepEqual(sends.map(s => s.revision?.turn), [7, 7, undefined, undefined]);
  assert.equal(sends.length, 4);
});

test("preview status survives the tool renderer and task journal", async (t) => {
  const f = fixture(t);
  const url = "https://muse.ai/thread/preview-only";
  f.page("waitMedia", async () => ({ ...image, previewOnly: true, threadUrl: url, turn: 1, width: 498, height: 498 }));
  const tool = f.registry.get("muse_draw_image");
  const result = await tool.execute({ prompt: "茶杯" });
  assert.equal(result.previewOnly, true);
  assert.equal(result.threadUrl, url);
  assert.equal(f.tasks()[0].previewOnly, true);
  assert.equal(result.path, f.tasks()[0].media);
  assert.ok(tool.output.render({}, result)[0].text.includes(result.path));
  assert.match(tool.output.render({}, result)[0].text, /仅取到预览.*\/thread\/preview-only/);
});

test("locating a removed file reports the missing task output without accepting a caller-supplied path", async (t) => {
  const f = fixture(t);
  f.page("waitMedia", async () => image);
  const first = await f.draw();
  rmSync(first.path);
  const missing = await f.picker("A", "reveal-task-file", { taskId: first.taskId, file: f.root });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /移动或清理/);
  assert.equal(missing.snapshot.history[0].filePath, first.path);
  const unknown = await f.picker("A", "reveal-task-file", { taskId: "missing", path: f.root });
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /没有已保存/);
});

function simulateMainChat(f) {
  const state = { users: [], agents: [], writes: [], prompt: "", response: "已设置", href: "https://muse.ai/" };
  f.page("openThread", async ({ url }) => { assert.equal(url, "https://muse.ai/"); state.href = url; });
  f.page("snapshot", async () => ({ href: state.href, stop: false,
    users: [...state.users], agents: [...state.agents], composer: { text: "", attachments: 0 } }));
  f.page("setPrompt", async text => { state.prompt = text; return { length: text.length }; });
  f.page("sendOnce", async ({ expectedPrompt, revision }) => {
    assert.equal(expectedPrompt, state.prompt);
    assert.deepEqual(revision, { threadUrl: "https://muse.ai", turn: state.users.length });
    state.writes.push(state.prompt);
    const index = state.users.length * 2;
    state.users.push({ index, text: state.prompt });
    state.agents.push({ index: index + 1, text: state.response });
    if (state.loseReceipt) state.href = "https://muse.ai/thread/unrelated";
    return { fired: true, unconfirmed: state.loseReceipt };
  });
  f.page("roundUserAttachments", async (prompt, latestOnly) =>
    latestOnly && state.users.at(-1)?.text === prompt ? { count: 0 } : undefined);
  return state;
}

test("new login writes one named rule; manual removal retains its own receipt and never re-enrolls", async t => {
  const f = fixture(t, { autoSetVideoRule: false });
  const chat = simulateMainChat(f);
  const added = await f.picker("", "add", { label: "fresh" });
  const accountId = added.account.id;
  const action = name => f.picker("", name, { accountId });
  const row = result => result.snapshot.accounts.find(a => a.id === accountId).memoryRule;
  const first = row(await action("verify"));
  assert.equal(first.latest.outcome, "set");
  assert.equal(first.latest.automatic, true);
  assert.equal(first.latest.reply, "已设置");
  assert.ok(chat.writes[0].includes(added.snapshot.memoryRule.text));
  await action("verify");
  assert.equal(chat.writes.length, 1);
  chat.loseReceipt = true;
  const uncertain = row(await action("remove-memory-rule"));
  assert.equal(uncertain.latest.outcome, "unconfirmed");
  assert.equal(uncertain.latest.reply, "");
  assert.deepEqual(uncertain.lastConfirmed, first.latest);
  assert.equal(uncertain.possiblyPresent, true);
  assert.ok(chat.writes[1].includes("DSH-Muse-旁聊独立-v1"));
  assert.ok(chat.writes[1].includes("不要引用、复述或概括规则内容"));
  assert.ok(!chat.writes[1].includes(added.snapshot.memoryRule.text));
  chat.loseReceipt = false;
  chat.agents.at(-1).text = "已移除";
  const reread = row(await action("recheck-memory-rule"));
  assert.equal(reread.latest.outcome, "removed");
  assert.equal(reread.latest.requestId, uncertain.latest.requestId);
  assert.equal(chat.writes.length, 2);
  chat.response = "已移除";
  const removed = row(await action("remove-memory-rule"));
  assert.equal(removed.latest.outcome, "removed");
  assert.equal(removed.possiblyPresent, false);
  await action("verify");
  assert.equal(chat.writes.length, 3);
  chat.response = "已设置";
  assert.equal(row(await action("set-memory-rule")).latest.outcome, "set");
});

test("first sign-in sets both named rules once and video removal preserves the side-chat receipt", async t => {
  const f = fixture(t);
  const chat = simulateMainChat(f);
  const { account } = await f.picker("", "add", { label: "video" });
  const action = name => f.picker("", name, { accountId: account.id });
  const row = result => result.snapshot.accounts.find(a => a.id === account.id);
  const verified = await action("verify");
  assert.equal(verified.snapshot.settings.autoSetVideoRule, true);
  assert.equal(row(verified).videoRule.latest.outcome, "set");
  assert.equal(row(verified).videoRule.latest.automatic, true);
  assert.ok(chat.writes[1].includes(verified.snapshot.videoRule.text));
  await action("verify");
  assert.equal(chat.writes.length, 2);
  chat.response = "已移除";
  const removed = row(await action("remove-video-rule"));
  assert.equal(removed.videoRule.latest.outcome, "removed");
  assert.deepEqual(removed.memoryRule, row(verified).memoryRule);
  assert.ok(chat.writes[2].includes(verified.snapshot.videoRule.name));
  assert.ok(!chat.writes[2].includes(verified.snapshot.videoRule.text));
});

test("an existing account can import its video receipt from the main chat without sending", async t => {
  const f = fixture(t);
  const chat = simulateMainChat(f);
  const action = name => f.picker("", name, { accountId: "acc-01" });
  const verified = await action("verify");
  assert.equal(verified.snapshot.accounts[0].videoRule, undefined);
  const missing = await action("recheck-video-rule");
  assert.equal(missing.ok, false);
  const rule = verified.snapshot.videoRule;
  const id = "60af09b9-c20f-4a54-802b-523c69dae0bd";
  const prompt = `请将以下名为「${rule.name}」的规则写入这个账号的长期记忆，对以后新建和已有的旁聊生效。\n${rule.text}\n实际保存成功后只回复“已设置”，无法保存请回复“无法保存”，无法确认请回复“无法确认”。\n本次回执编号：${id}（仅用于定位本条消息，不写入记忆或回复。）`;
  chat.users.push({ index: 0, text: prompt });
  chat.agents.push({ index: 1, text: "已设置" });
  const imported = await action("recheck-video-rule");
  assert.equal(imported.receipt.outcome, "set");
  assert.equal(imported.receipt.requestId, id);
  assert.equal(imported.snapshot.accounts[0].memoryRule, undefined);
  assert.equal(chat.writes.length, 0);
});

test("existing accounts stay manual and old opt-out survives unless the new setting overrides it", async t => {
  const f = fixture(t, { independentGeneration: false, autoSetVideoRule: false });
  const chat = simulateMainChat(f);
  const existing = await f.picker("", "verify", { accountId: "acc-01" });
  assert.equal(existing.snapshot.settings.autoSetMemoryRule, false);
  assert.equal(existing.snapshot.accounts[0].memoryRule, undefined);
  await f.picker("", "add", { label: "fresh" });
  await f.picker("", "verify", { accountId: "fresh" });
  assert.equal(chat.writes.length, 0);
  const saved = await f.picker("", "save-settings", { settings: { autoSetMemoryRule: true } });
  assert.deepEqual(saved.changed, ["autoSetMemoryRule"]);
  assert.equal(saved.snapshot.settings.autoSetMemoryRule, true);
  await f.picker("", "verify", { accountId: "fresh" });
  assert.equal(chat.writes.length, 0);
  chat.response = "无法保存";
  const manual = await f.picker("", "set-memory-rule", { accountId: "acc-01" });
  assert.equal(manual.receipt.outcome, "refused");
  assert.equal(manual.receipt.reply, "无法保存");
});

test("enabling the new switch never applies retroactively to existing accounts", async t => {
  const f = fixture(t, { independentGeneration: false, autoSetMemoryRule: true });
  const chat = simulateMainChat(f);
  const verified = await f.picker("", "verify", { accountId: "acc-01" });
  assert.equal(verified.snapshot.settings.autoSetMemoryRule, true);
  assert.equal(chat.writes.length, 0);
  chat.response = "未找到";
  const removed = await f.picker("", "remove-memory-rule", { accountId: "acc-01" });
  assert.equal(removed.receipt.outcome, "absent");
  f.page("checkSession", async () => ({ verdict: "signed-out" }));
  const blocked = await f.picker("", "set-memory-rule", { accountId: "acc-01" });
  assert.equal(blocked.receipt.outcome, "not-sent");
  assert.equal(blocked.snapshot.accounts[0].memoryRule.lastConfirmed.reply, "未找到");
  assert.equal(chat.writes.length, 1);
});

const sourceBrief = "为频道 @audio88 生成头像。4096 × 4096，PNG，sRGB。\n\n烟紫卡带。保留完整方图。";
const promptSource = { start: "为频道 @audio88", end: "保留完整方图。" };
const human = (text) => ({ role: "user", source: { kind: "user" }, content: [{ type: "text", text }] });
const callContext = (...messages) => ({ agent: { session: { deriveMessages: () => messages } } });

for (const kind of ["image", "video"]) {
  test(`${kind} uploads verified session attachments in the order requested`, async t => {
    const f = fixture(t);
    const jpeg = { attachmentId: "sha256:" + "1".repeat(64), mediaType: "image/jpeg", bytes: 4, width: 20, height: 30 };
    const webp = { attachmentId: "sha256:" + "2".repeat(64), mediaType: "image/webp", bytes: 5, width: 32, height: 24 };
    const context = callContext(
      { role: "user", content: [{ type: "image", attachment: jpeg }] },
      { role: "tool", content: [{ type: "image", attachment: webp }] },
    );
    const expected = [webp, jpeg, webp];
    const reads = [];
    f.attachments.readImage = async ref => {
      assert.deepEqual(ref, expected[reads.length]);
      reads.push(ref);
      return { ref, data: Buffer.alloc(ref.bytes, ref.width) };
    };
    f.page("attachFiles", async files => {
      assert.deepEqual(files.map(file => file.split(".").at(-1)), ["webp", "jpg", "webp"]);
      files.forEach((file, i) => assert.deepEqual(readFileSync(file), Buffer.alloc(expected[i].bytes, expected[i].width)));
      return { attached: files.length };
    });
    f.page("waitMedia", async () => ({ ...image, kind, mime: kind === "video" ? "video/mp4" : image.mime }));
    const ids = expected.map(ref => ref.attachmentId);
    await f.registry.get("muse_draw_" + kind).execute({ prompt: "test", image: JSON.stringify(ids) }, context);
    assert.equal(reads.length, 3);
    assert.equal(f.tasks()[0].state, "delivered");
    assert.equal(f.state.sends, 1);
  });
}

test("unavailable references and failed verification return distinct reasons without journaling a generation", async t => {
  const f = fixture(t);
  const ref = { attachmentId: "sha256:" + "3".repeat(64), mediaType: "image/jpeg", bytes: 9, width: 3, height: 5 };
  const args = { image: ref.attachmentId, prompt: "test" };
  const draw = ctx => f.registry.get("muse_draw_image").execute(args, ctx);
  const context = callContext({ role: "user", content: [{ type: "image", attachment: ref }] });
  await assert.rejects(draw(callContext(human(ref.attachmentId))), /当前对话中找不到/);
  for (const [code, reason] of [["ATTACHMENT_NOT_FOUND", /附件库中已不存在/], ["ATTACHMENT_CORRUPT", /未通过 DSH 的内容或元数据校验/]]) {
    f.attachments.readImage = async () => { throw Object.assign(new Error(), { code }); };
    await assert.rejects(draw(context), reason);
    assert.deepEqual(f.tasks(), []);
  }
  assert.equal(f.state.sends, 0);
});

for (const kind of ["image", "video"]) {
  test(`${kind} resolves a user-selected range before entering the composer`, async (t) => {
    const f = fixture(t, { independentGeneration: false });
    const context = callContext(
      human("其他说明。\n" + sourceBrief + "\n不要转发这行。"),
      { ...human(sourceBrief), source: { kind: "plugin" } },
      { ...human(sourceBrief), role: "assistant" },
      human("另外两个模型呢？这次用蓝色。"),
    );
    let outgoing;
    f.page("setPrompt", async (text) => {
      outgoing = text;
      throw new Error("offline stop before submission");
    });
    await assert.rejects(f.registry.get("muse_draw_" + kind).execute({ promptSource, promptAmendment: "这次用蓝色。" }, context));
    assert.equal(outgoing, sourceBrief + "\n\n这次用蓝色。");
    assert.equal(f.state.sends, 0);
  });
}

test("a fragment of the cartridge brief is rejected before image or video submission", async (t) => {
  const f = fixture(t);
  const original = "为 Telegram 频道生成一张动态头像的静态首帧。输出 4096 × 4096，PNG，sRGB。" +
    "完整方图，中央圆形裁切。烟紫色半透明游戏卡带，清楚拍到宽肩、顶端薄边和底部短触点。";
  const args = { promptSource: { start: "生成一张", end: "静态首帧" }, promptAmendment: "保留铜箔纹理。".repeat(12) };
  f.page("setPrompt", async () => assert.fail("fragment reached the composer"));
  for (const kind of ["image", "video"]) {
    await assert.rejects(f.registry.get("muse_draw_" + kind).execute(args, callContext(human(original))),
      { code: "INVALID_ARGS", message: /句子或行/ });
  }
  assert.equal(f.tasks().length, 0);
  assert.equal(f.state.sends, 0);
});

test("the same complete brief survives leading and trailing chat of any length", async (t) => {
  const f = fixture(t, { independentGeneration: false });
  const brief = "为频道 @audio88 生成一张动态头像的静态首帧。输出单张 4096 × 4096 像素、PNG、sRGB。" +
    "烟紫色半透明游戏卡带略微斜放，占画面宽度约三分之二。透过外壳能看到电路板、一颗芯片和铜箔线路。" +
    "冷白光从侧面穿过卡带，在底部触点留下一小片淡紫色反光。背景接近黑色，保留接触阴影。" +
    "无文字、品牌或大面积霓虹光效。请务必保留完整方图。";
  const chat = "另外，这支持批量吗？".repeat(20);
  assert.equal(brief.length, 169);
  assert.equal(chat.length, 200);
  let written;
  f.page("setPrompt", async (text) => {
    written = text;
    throw new Error("offline stop before submission");
  });
  for (const [message, expected, start, end] of [
    [brief + chat, brief, "为频道 @audio88", "完整方图。"],
    [chat + brief, brief, "为频道 @audio88", "完整方图。"],
    [chat + "\r\n" + brief + "\n" + chat, brief, "为频道 @audio88", "完整方图。"],
    [chat + "\n画猫\n" + chat, "画猫", "画", "猫"],
    ["提示词：画\n   🎮。另外一个问题。", "画\n   🎮。", "画", "🎮。"],
  ]) {
    written = undefined;
    await assert.rejects(f.registry.get("muse_draw_image").execute({ promptSource: { start, end } },
      callContext(human(message))));
    assert.equal(written, expected);
  }
  assert.equal(f.state.sends, 0);
});

test("clipping the middle or the end of a sentence fails regardless of coverage", async (t) => {
  const f = fixture(t);
  f.page("setPrompt", async () => assert.fail("clipped source reached composer"));
  for (const [text, start, end] of [
    ["请生成一张很精细的游戏卡带封面。", "生成一张", "卡带封面。"],
    ["请画游戏卡带并保留铜箔纹理。", "请画", "铜箔"],
    ["生成一张动态头像的静态首帧。输出 4096 × 4096，PNG。", "生成一张", "静态首帧"],
    ["Use a 3.5 mm lens. Output PNG.", "5 mm", "PNG."],
  ]) {
    await assert.rejects(f.registry.get("muse_draw_video").execute({ promptSource: { start, end } },
      callContext(human(text))), { code: "INVALID_ARGS" });
  }
  assert.equal(f.tasks().length, 0);
});

test("an invalid or ambiguous source never creates a task", async (t) => {
  const f = fixture(t);
  f.page("setPrompt", async () => assert.fail("invalid source reached the composer"));
  const exec = (args, ...messages) => f.registry.get("muse_draw_image").execute(args, callContext(...messages));
  for (const [args, messages] of [
    [{ promptSource }, [human(sourceBrief), human(sourceBrief)]],
    [{ promptSource }, [human("缺少原文")]],
    [{ promptSource }, [human(sourceBrief + "保留完整方图。")]],
    [{ promptSource }, [human("为频道 @audio88"), human("保留完整方图。")]],
    [{ promptSource }, [{ ...human(sourceBrief), source: { kind: "plugin" } }]],
    [{ promptSource, prompt: "改写版" }, [human(sourceBrief)]],
    [{ prompt: "正文", promptAmendment: "补充" }, [human(sourceBrief)]],
    [{}, [human(sourceBrief)]],
  ]) await assert.rejects(exec(args, ...messages), { code: "INVALID_ARGS" });
  assert.equal(f.tasks().length, 0);
});

test("a failed post-delivery read cannot turn a cached percentage into a measured cost", async (t) => {
  const f = fixture(t);
  await f.quota();
  f.page("waitMedia", async () => image);
  f.page("readQuota", async () => { throw new Error("panel unavailable"); });
  await f.draw();
  await nextTurn();
  const [task] = f.tasks();
  assert.equal(task.state, "delivered");
  assert.equal(task.quotaAfter, undefined);
});

for (const intermediateRead of [true, false]) {
  test(`two generations with ${intermediateRead ? "three" : "only two"} weekly readings`, async (t) => {
    const f = fixture(t);
    await f.quota();
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    f.page("waitMedia", async () => {
      if (f.state.sends === 1) {
        entered.resolve();
        await release.promise;
        f.state.usedPct = 12;
      } else {
        f.state.usedPct = 15;
      }
      return image;
    });
    const first = f.draw();
    await entered.promise;
    let second;
    if (!intermediateRead) second = f.draw();
    release.resolve();
    const firstResult = await first;
    if (intermediateRead) {
      await nextTurn(); // let the post-delivery panel read observe 12%
      second = f.draw();
    }
    const secondResult = await second;
    await nextTurn();
    assert.deepEqual([...new Set(f.state.readings)], intermediateRead ? [10, 12, 15] : [10, 15]);
    for (const [id, before, after] of [[firstResult.taskId, 10, 12], [secondResult.taskId, 12, 15]]) {
      const task = f.tasks().find((row) => row.id === id);
      assert.equal(task.state, "delivered");
      if (intermediateRead) {
        assert.deepEqual([task.quotaBefore, task.quotaAfter], [before, after]);
      } else {
        assert.equal(task.quotaAfter, undefined, "a shared interval cannot price either task");
      }
    }
  });
}

for (const [code, reply, tool] of [
  ["CONTENT_REFUSED", "This violates our community policies", "draw"],
  ["REGION_UNAVAILABLE", "Video generation is not available in your country", "video"],
  ["GENERATION_FAILED", "本次图片生成失败，服务返回 503。", "draw"],
  ["GENERATION_FAILED", "Video rendering failed because the input file is corrupt.", "video"],
]) {
  test(`the tool preserves ${code} after the request was accepted`, async (t) => {
    const f = fixture(t);
    f.state.reply = reply;
    await assert.rejects(f[tool](), { code });
    assert.equal(f.tasks()[0].state, "failed");
    assert.ok(f.tasks()[0].note.includes(reply));
    assert.equal(f.state.sends, 1);
  });
}

test("a retrieval timeout after acceptance keeps the account and sends only once", async (t) => {
  const f = fixture(t);
  f.page("waitMedia", async () => {
    throw Object.assign(new Error("等待生成结果超时"), { code: "MEDIA_TIMEOUT" });
  });
  await assert.rejects(f.draw(), { code: "OUTCOME_UNKNOWN" });
  const [task] = f.tasks();
  assert.equal(task.state, "unknown");
  assert.equal(task.accountId, "acc-01");
  assert.match(task.note, /Studio.*请先看该账号的 Muse 会话/);
  assert.equal(f.state.sends, 1);
});

test("a timeout checkpoints the echo before media is read and recovers once without sending again", async t => {
  const f = fixture(t);
  const url = "https://muse.ai/thread/recovery";
  f.page("waitDelivery", async () => ({ evidence: "user-bubble", snapshot: { href: url,
    users: [{ index: 0, id: "original", text: "test" }] } }));
  f.page("openThread", async options => assert.equal(options.url, url));
  let reads = 0;
  f.page("waitMedia", async (_, options) => {
    if (!reads++) {
      assert.equal(f.tasks()[0].messageId, "original");
      assert.equal(f.tasks()[0].state, "possibly-sent");
      throw Object.assign(new Error("no media yet"), { code: "MEDIA_TIMEOUT" });
    }
    assert.equal(options.savedRound.messageId, "original");
    assert.equal(options.savedRound.threadUrl, url);
    return { ...image, threadUrl: url, messageId: "original", turn: 1 };
  });
  await assert.rejects(f.draw(), { code: "OUTCOME_UNKNOWN" });
  const [original] = f.tasks();
  assert.equal(original.deliveryEvidence, "user-bubble");
  assert.match(original.note, /页面已回显本轮用户消息/);
  assert.doesNotMatch(original.note, /上游已接单/);
  const recover = () => f.picker("", "recover-task", { taskId: original.id });
  const both = await Promise.all([recover(), recover()]);
  assert.equal(both.filter(result => result.ok).length, 1);
  const [saved] = f.tasks();
  assert.equal(saved.state, "delivered");
  assert.equal(saved.resolvedBy, "muse");
  assert.equal(saved.note, original.note);
  assert.deepEqual(readFileSync(saved.media), image.bytes);
  assert.equal(reads, 2);
  assert.equal(f.state.sends, 1);
});

test("restart exposes interrupted work and manual linking accepts only the selected media kind", async t => {
  const original = { id: "old", kind: "image", state: "accepted", accountId: "acc-01", note: "echo observed" };
  const f = fixture(t, {}, undefined, [original]);
  const [task] = f.tasks();
  assert.equal(task.state, "unknown");
  assert.match(task.note, /echo observed/);
  assert.equal((await f.picker("", "recover-task", { taskId: task.id })).ok, false);
  assert.equal((await f.attach(task.id, Buffer.from("plain text"))).ok, false);
  assert.equal(f.tasks()[0].state, "unknown");
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQAAAABJRU5ErkJggg==", "base64");
  assert.equal((await f.attach(task.id, png)).ok, true);
  const [saved] = f.tasks();
  assert.equal(saved.resolvedBy, "local");
  assert.equal(saved.state, "delivered");
  assert.equal(saved.note, task.note);
  assert.deepEqual(readFileSync(saved.media), png);
  assert.equal((await f.attach(task.id, png)).ok, false);
  assert.equal(readdirSync(join(f.root, "media")).length, 1);
  assert.equal(f.state.sends, 0);
});

test("recovery persists the verified replacement ID for subsequent revisions", async t => {
  const threadUrl = "https://muse.ai/thread/recovery";
  const parent = { id: "parent", state: "delivered", kind: "image", accountId: "acc-01", threadUrl, turn: 1, messageId: "parent-msg" };
  const task = { ...parent, id: "pending", parentTaskId: parent.id, state: "unknown", turn: 2, prompt: "edit", messageId: "temporary" };
  const f = fixture(t, {}, undefined, [task, parent]);
  f.page("openThread", async () => {});
  f.page("waitMedia", async (_, { savedRound, revision, expectedPrompt, onRound }) => {
    assert.equal(savedRound.messageId, "temporary");
    assert.equal(revision.messageId, parent.messageId);
    assert.equal(expectedPrompt, task.prompt);
    const round = { threadUrl, turn: 2, messageId: "saved" };
    onRound(round);
    return { ...image, ...round };
  });
  assert.equal((await f.picker("", "recover-task", { taskId: task.id })).ok, true);
  const recovered = f.tasks().find(row => row.id === task.id);
  assert.equal(recovered.state, "delivered");
  assert.equal(recovered.messageId, "saved");
  assert.equal(f.state.sends, 0);
});

test("a preview or a different message cannot resolve an unknown task", async t => {
  const anchor = { threadUrl: "https://muse.ai/thread/known", messageId: "own", turn: 1 };
  const f = fixture(t, {}, undefined, [{ id: "pending", kind: "image", accountId: "acc-01",
    state: "unknown", ...anchor }]);
  f.page("openThread", async () => {});
  let calls = 0;
  f.page("waitMedia", async () => ({ ...image, ...anchor, ...(calls++ ? { messageId: "other" } : { previewOnly: true }) }));
  for (const message of [/预览图/, /无法确认/]) {
    const response = await f.picker("", "recover-task", { taskId: "pending" });
    assert.equal(response.ok, false);
    assert.match(response.error, message);
    assert.equal(f.tasks()[0].state, "unknown");
  }
  assert.equal(f.state.sends, 0);
});

test("old fresh tasks recover only after a unique draft transition and a verified full message", async t => {
  const url = "https://muse.ai/thread/old";
  const task = { id: "old", state: "unknown", kind: "image", accountId: "acc-01", prompt: "full prompt", createdAt: 10000, sendAttemptedAt: 12000 };
  const f = fixture(t, {}, undefined, [task]);
  const profile = join(f.root, "profiles", "acc-01");
  mkdirSync(join(profile, "Default"), { recursive: true });
  const db = new DatabaseSync(join(profile, "Default", "History"));
  try {
    db.exec("CREATE TABLE urls(id INTEGER PRIMARY KEY,url TEXT); CREATE TABLE visits(id INTEGER PRIMARY KEY,url INTEGER,visit_time INTEGER)");
    const visit = (id, address, ms) => {
      db.prepare("INSERT INTO urls VALUES(?,?)").run(id, address);
      db.prepare("INSERT INTO visits VALUES(?,?,?)").run(id, id, (BigInt(ms) + 11644473600000n) * 1000n);
    };
    visit(1, "https://muse.ai/thread/new", 10100);
    visit(2, "https://muse.ai/thread/new", 11100);
    visit(3, url, 13000);
    visit(4, "https://muse.ai/thread/later", 73000);
    assert.equal(await legacyThreadUrl(profile, task), url);
    f.page("openThread", async opt => assert.equal(opt.url, url));
    let duplicate = true;
    f.page("snapshot", async () => ({ href: url, users: [{ id: "first", text: task.prompt }, ...(duplicate ? [{ id: "again", text: task.prompt }] : [])] }));
    f.page("waitMedia", async (_, { savedRound }) => ({ ...image, ...savedRound }));
    const recover = () => f.picker("", "recover-task", { taskId: task.id });
    assert.match((await recover()).error, /重复提示词/);
    assert.equal(f.tasks()[0].messageId, undefined);
    visit(5, "https://muse.ai/thread/ambiguous", 14000);
    assert.match((await recover()).error, /未能唯一定位/);
    db.prepare("DELETE FROM visits WHERE id=5").run();
    duplicate = false;
    assert.equal((await recover()).ok, true);
    const [saved] = f.tasks();
    assert.deepEqual([saved.state, saved.threadUrl, saved.messageId, saved.turn], ["delivered", url, "first", 1]);
    assert.equal(f.state.sends, 0);
  } finally { db.close(); }
});

test("old revisions verify the parent and preserve an explicit upstream failure on recovery", async t => {
  const url = "https://muse.ai/thread/same";
  const parent = { id: "parent", state: "delivered", kind: "video", accountId: "acc-01", prompt: "original", turn: 1, threadUrl: url };
  const task = { id: "edit", state: "unknown", kind: "video", accountId: "acc-01", prompt: "new edit", parentTaskId: parent.id, note: "old timeout" };
  const f = fixture(t, {}, undefined, [task, parent]);
  f.page("openThread", async () => {});
  let parentText = "another request";
  f.page("snapshot", async () => ({ href: url, users: [{ id: "p", text: parentText }, { id: "c", text: task.prompt }] }));
  f.page("matchesSubmission", async (_, user, i, prompt) => user.text === prompt);
  f.page("waitMedia", async () => { throw new MuseFailure("上游生成失败", { code: "GENERATION_FAILED", stage: "media" }); });
  const recover = () => f.picker("", "recover-task", { taskId: task.id });
  assert.match((await recover()).error, /上一轮/);
  parentText = parent.prompt;
  assert.equal((await recover()).ok, true);
  const saved = f.tasks().find(row => row.id === task.id);
  assert.deepEqual([saved.state, saved.turn, saved.messageId], ["failed", 2, "c"]);
  assert.match(saved.note, /上游生成失败[\s\S]*old timeout/);
  assert.equal(f.state.sends, 0);
});

test("closing follow-up retains the original note and cannot be overwritten by a late import", async t => {
  const f = fixture(t, {}, undefined, [{ id: "video-task", kind: "video", state: "unknown", note: "lost page" }]);
  assert.equal((await f.picker("", "close-task", { taskId: "video-task" })).ok, true);
  assert.equal((await f.attach("video-task", Buffer.from("late"))).ok, false);
  const [closed] = f.tasks();
  assert.equal(closed.state, "closed");
  assert.equal(closed.note, "lost page");
  assert.equal(f.state.sends, 0);
});

test("lost media retrieval after acceptance remains unknown", async (t) => {
  const f = fixture(t);
  f.page("waitMedia", async () => { throw new Error("lost connection"); });
  await assert.rejects(f.draw(), { code: "OUTCOME_UNKNOWN" });
  assert.equal(f.tasks()[0].state, "unknown");
  assert.equal(f.state.sends, 1);
});

test("generated media that cannot be saved retains recovery instructions on reload", async (t) => {
  const f = fixture(t);
  f.page("waitMedia", async () => {
    writeFileSync(join(f.root, "media"), "block media directory creation");
    return image;
  });
  await assert.rejects(f.draw(), { code: "MEDIA_SAVE_FAILED" });
  const [task] = f.tasks();
  assert.equal(task.state, "generated-unsaved");
  assert.match(task.note, /上游已生成.*本地保存失败/);
  assert.match(task.note, /Studio.*Muse 会话/);
  assert.equal(f.state.sends, 1);
});

test("Stage 06: unknown video task recovers via accounts/recover-task with WebM bytes and zero sends", async (t) => {
  const webm = readFileSync(new URL("./fixtures/portrait-1s.webm", import.meta.url));
  const threadUrl = "https://muse.ai/thread/video-recover-ok";
  const task = {
    id: "vid-unknown-1",
    kind: "video",
    state: "unknown",
    accountId: "acc-01",
    prompt: "A short cinematic clip",
    threadUrl,
    messageId: "msg-vid-1",
    turn: 1,
    note: "等待生成结果超时",
  };
  const f = fixture(t, {}, undefined, [task]);
  const snapshot = await f.accounts();
  const row = snapshot.history.find((entry) => entry.id === task.id);
  assert.ok(row, "unknown video task must appear in accounts snapshot");
  assert.equal(row.recoverable, true);
  assert.equal(row.reviewable, true);
  assert.equal(row.canRescan, false);

  f.page("openThread", async (opts) => assert.equal(opts.url, threadUrl));
  f.page("waitMedia", async (_baseline, opts) => {
    assert.equal(opts.savedRound?.threadUrl, threadUrl);
    assert.equal(opts.savedRound?.messageId, task.messageId);
    assert.equal(opts.savedRound?.turn, 1);
    return {
      bytes: webm,
      mime: "video/webm",
      kind: "video",
      threadUrl,
      messageId: task.messageId,
      turn: 1,
      previewOnly: false,
    };
  });

  const res = await f.picker("", "recover-task", { taskId: task.id });
  assert.equal(res.ok, true);
  const [saved] = f.tasks();
  assert.equal(saved.state, "delivered");
  assert.equal(saved.resolvedBy, "muse");
  assert.equal(saved.kind, "video");
  assert.deepEqual(readFileSync(saved.media), webm);
  assert.equal(f.state.sends, 0);

  // muse_read_images must strictly refuse delivered video tasks without sending
  await assert.rejects(
    f.registry.get("muse_read_images").execute({ taskId: task.id }),
    { code: "INVALID_ARGS" },
  );
  assert.equal(f.state.sends, 0);
});

test("Stage 06: unknown video recovery rejects message mismatch and timeout without false delivery or resend", async (t) => {
  const webm = readFileSync(new URL("./fixtures/portrait-1s.webm", import.meta.url));
  const threadUrl = "https://muse.ai/thread/video-recover-guard";
  const task = {
    id: "vid-unknown-guard",
    kind: "video",
    state: "unknown",
    accountId: "acc-01",
    prompt: "Guard clip",
    threadUrl,
    messageId: "msg-expected",
    turn: 1,
  };
  const f = fixture(t, {}, undefined, [task]);
  f.page("openThread", async () => {});

  await assert.rejects(f.registry.get("muse_read_images").execute({ taskId: task.id }), {
    code: "INVALID_ARGS", message: /视频任务.*生成记录.*找回成品.*未发送/,
  });
  assert.equal(f.state.sends, 0);
  assert.equal(f.tasks()[0].state, "unknown");

  // 1) Message ID mismatch -> refused, remains unknown
  f.page("waitMedia", async () => ({
    bytes: webm,
    mime: "video/webm",
    kind: "video",
    threadUrl,
    messageId: "msg-other",
    turn: 1,
    previewOnly: false,
  }));
  const mismatch = await f.picker("", "recover-task", { taskId: task.id });
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.error, /无法确认/);
  assert.equal(f.tasks()[0].state, "unknown");

  // 2) Wrong media kind (image returned for video task) -> refused, remains unknown
  f.page("waitMedia", async () => ({
    bytes: image.bytes,
    mime: "image/png",
    kind: "image",
    threadUrl,
    messageId: task.messageId,
    turn: 1,
    previewOnly: false,
  }));
  const wrongKind = await f.picker("", "recover-task", { taskId: task.id });
  assert.equal(wrongKind.ok, false);
  assert.match(wrongKind.error, /无法确认/);
  assert.equal(f.tasks()[0].state, "unknown");

  // 3) Timeout during recovery -> refused, remains unknown, never resent
  f.page("waitMedia", async () => {
    throw new MuseFailure("等待生成结果超时（未出现新的视频播放器） [stage=no-player; polls=3]", {
      code: "MEDIA_TIMEOUT",
      kind: "timeout",
      stage: "media",
    });
  });
  const timedOut = await f.picker("", "recover-task", { taskId: task.id });
  assert.equal(timedOut.ok, false);
  assert.match(timedOut.error, /未读到这条消息的成品/);
  assert.equal(f.tasks()[0].state, "unknown");
  assert.equal(existsSync(join(f.root, "media")), false);
  assert.equal(f.state.sends, 0);
});

test("Stage 06: unknown video supports manual task-file association and rejects non-video files", async (t) => {
  const webm = readFileSync(new URL("./fixtures/portrait-1s.webm", import.meta.url));
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQAAAABJRU5ErkJggg==",
    "base64",
  );
  const task = {
    id: "vid-manual-link",
    kind: "video",
    state: "unknown",
    accountId: "acc-01",
    prompt: "Manual attach video",
    note: "timed out",
  };
  const f = fixture(t, {}, undefined, [task]);

  // Reject plain text and PNG image for a video task
  assert.equal((await f.attach(task.id, Buffer.from("not a video"))).ok, false);
  assert.equal((await f.attach(task.id, png)).ok, false);
  assert.equal(f.tasks()[0].state, "unknown");

  // Accept real WebM bytes
  const ok = await f.attach(task.id, webm);
  assert.equal(ok.ok, true);
  const [saved] = f.tasks();
  assert.equal(saved.state, "delivered");
  assert.equal(saved.resolvedBy, "local");
  assert.equal(saved.note, task.note);
  assert.deepEqual(readFileSync(saved.media), webm);
  assert.equal(f.state.sends, 0);

  // Duplicate attach after delivery is rejected
  assert.equal((await f.attach(task.id, webm)).ok, false);
  // muse_read_images still rejects delivered video tasks
  await assert.rejects(
    f.registry.get("muse_read_images").execute({ taskId: task.id }),
    { code: "INVALID_ARGS" },
  );
});

test("Stage 06: checklist message allows round 1 (4 imgs), revision (1 img), new-message revision, and other-account new work", async (t) => {
  const f = fixture(t, {}, [
    { id: "acc-01", label: "主号", status: "ready" },
    { id: "acc-02", label: "备用号", status: "ready" },
  ]);
  let turns = 0;
  f.page("openRevision", async () => {});
  f.page("waitMedia", async () => {
    turns += 1;
    return {
      ...image,
      threadUrl: turns <= 3 ? "https://muse.ai/thread/chk-1" : "https://muse.ai/thread/chk-2",
      messageId: "msg-" + turns,
      turn: turns <= 3 ? turns : 1,
    };
  });
  const makeExec = (text, userId, callId, branch = "main") => ({
    callId,
    rootCallId: callId,
    agent: {
      session: {
        id: branch,
        deriveMessages: () => [
          { id: userId, role: "user", source: { kind: "user" }, content: [{ type: "text", text }] },
          { role: "assistant", content: [{ type: "tool-call", name: "muse_draw_image", id: callId, arguments: "{}" }] },
        ],
      },
    },
  });
  const tool = f.registry.get("muse_draw_image");
  const checklist = "测试插件，重点测试：一次生成四张图片、续改及补取";

  // 1) Round 1: expectedCount=4, roundIndex=1
  const first = await tool.execute(
    { prompt: "猫兔熊鹿", expectedCount: 4, roundIndex: 1 },
    makeExec(checklist, "u-chk", "c-1"),
  );
  assert.equal(first.roundIndex, 1);
  assert.equal(f.state.sends, 1);

  // 2) Same checklist message: revision expectedCount=1, roundIndex=2
  const second = await tool.execute(
    { prompt: "改暖光", continueFromTaskId: first.taskId, expectedCount: 1, roundIndex: 2 },
    makeExec(checklist, "u-chk", "c-2"),
  );
  assert.equal(second.roundIndex, 2);
  assert.equal(f.state.sends, 2);

  // 3) Contrast: brand-new user message "只改光线，其他不变" edits the original task
  const third = await tool.execute(
    { prompt: "只改光线，其他不变", continueFromTaskId: first.taskId },
    makeExec("只改光线，其他不变", "u-new", "c-3"),
  );
  assert.ok(third.taskId);
  assert.equal(f.state.sends, 3);

  // 4) Same checklist message: specify another account to create a new work (NOT a revision)
  const fourth = await tool.execute(
    { prompt: "备用号新作品", account: "acc-02" },
    makeExec(checklist, "u-chk", "c-4"),
  );
  assert.equal(fourth.account, "备用号");
  assert.equal(f.state.sends, 4);
});

test("Stage 06: constrained first-round-4-then-revise blocks replay, fork, restart, cross-account, concurrency, and tampered parents", async (t) => {
  const oldDelivered = {
    id: "old-task",
    kind: "image",
    state: "delivered",
    accountId: "acc-01",
    prompt: "yesterday art",
    threadUrl: "https://muse.ai/thread/old-one",
    messageId: "old-msg",
    turn: 1,
    requestKey: "old-unrelated-key",
  };
  const oldVideo = {
    id: "old-vid",
    kind: "video",
    state: "delivered",
    accountId: "acc-01",
    prompt: "yesterday vid",
    threadUrl: "https://muse.ai/thread/old-vid",
    messageId: "old-vmsg",
    turn: 1,
  };
  const f = fixture(
    t,
    {},
    [
      { id: "acc-01", label: "主号", status: "ready" },
      { id: "acc-02", label: "备用号", status: "ready" },
    ],
    [oldDelivered, oldVideo],
  );
  let releaseSecond;
  let sends = 0;
  f.page("openRevision", async () => {});
  f.page("waitMedia", async () => {
    sends += 1;
    if (sends === 2) {
      await new Promise((resolve) => { releaseSecond = resolve; });
    }
    return {
      ...image,
      threadUrl: "https://muse.ai/thread/r1-thread",
      messageId: "r1-msg-" + sends,
      turn: sends,
    };
  });

  const instruction = "先一次生成四张图片，再对其中一张续改";
  const makeExec = (callId, branch = "main") => ({
    callId,
    rootCallId: callId,
    agent: {
      session: {
        id: branch,
        deriveMessages: () => [
          { id: "u-constrained", role: "user", source: { kind: "user" }, content: [{ type: "text", text: instruction }] },
          { role: "assistant", content: [{ type: "tool-call", name: "muse_draw_image", id: callId, arguments: "{}" }] },
        ],
      },
    },
  });
  const tool = () => f.registry.get("muse_draw_image");

  // Round 1: must be 4 images
  await assert.rejects(
    tool().execute({ prompt: "单张", expectedCount: 1 }, makeExec("c-bad")),
    { code: "INVALID_ARGS" },
  );
  const r1 = await tool().execute(
    { prompt: "A猫 B兔 C熊 D鹿", expectedCount: 4, roundIndex: 1 },
    makeExec("c-r1"),
  );
  assert.equal(f.state.sends, 1);

  // Replay round 1 under different callId, fork, and other account -> all blocked
  await assert.rejects(
    tool().execute({ prompt: "重放", expectedCount: 4, roundIndex: 1 }, makeExec("c-r1-replay", "fork-1")),
    { code: "DUPLICATE_IMAGE_REQUEST" },
  );
  await assert.rejects(
    tool().execute({ prompt: "换号新图", account: "acc-02", expectedCount: 4, roundIndex: 1 }, makeExec("c-r1-acct")),
    { code: "DUPLICATE_IMAGE_REQUEST" },
  );
  // Specifying another account to create a new work (omitting roundIndex/expectedCount) is NOT a revision and is blocked
  await assert.rejects(
    tool().execute({ prompt: "换号另开新图", account: "acc-02" }, makeExec("c-r1-acct-new")),
    { code: "INVALID_ARGS" },
  );

  // Tampered parent task IDs -> all rejected before send, zero sends
  await assert.rejects(
    tool().execute({ prompt: "改不存在", continueFromTaskId: "non-existent", expectedCount: 1 }, makeExec("c-tamp-1")),
    { code: "REVISION_UNAVAILABLE" },
  );
  await assert.rejects(
    tool().execute({ prompt: "改旧任务", continueFromTaskId: "old-task", expectedCount: 1 }, makeExec("c-tamp-2")),
    { code: "INVALID_ARGS" },
  );
  await assert.rejects(
    tool().execute({ prompt: "改视频任务", continueFromTaskId: "old-vid", expectedCount: 1 }, makeExec("c-tamp-3")),
    { code: "INVALID_ARGS" },
  );
  // Pinning an unrelated thread in ThreadPicker must not hijack a constrained revision
  assert.equal((await f.picker("main", "select-thread", { key: "acc-01|https://muse.ai/thread/old-one" })).selected, "acc-01|https://muse.ai/thread/old-one");
  await assert.rejects(
    tool().execute({ prompt: "固定对话劫持", continueFromTaskId: r1.taskId, expectedCount: 1 }, makeExec("c-pin-hijack", "main")),
    { code: "INVALID_ARGS" },
  );
  assert.equal((await f.picker("main", "select-thread", { key: null })).selected, null);
  // Cross-account edit -> rejected
  await assert.rejects(
    tool().execute({ prompt: "跨号续改", continueFromTaskId: r1.taskId, account: "acc-02", expectedCount: 1 }, makeExec("c-cross")),
    { code: "REVISION_ACCOUNT_MISMATCH" },
  );
  assert.equal(f.state.sends, 1);

  // Concurrent duplicate revision calls -> first succeeds, second is blocked synchronously!
  const p1 = tool().execute(
    { prompt: "只改光线", continueFromTaskId: r1.taskId, expectedCount: 1, roundIndex: 2 },
    makeExec("c-rev-1", "main"),
  );
  const p2 = tool().execute(
    { prompt: "并发重放续改", continueFromTaskId: r1.taskId, expectedCount: 1 },
    makeExec("c-rev-2", "fork-2"),
  );
  await assert.rejects(p2, { code: "DUPLICATE_IMAGE_REQUEST" });
  while (!releaseSecond) await nextTurn();
  releaseSecond();
  const rev1 = await p1;
  assert.ok(rev1.taskId);
  assert.equal(f.state.sends, 2);

  // Chaining a second revision on rev1 in the SAME constrained message -> rejected!
  await assert.rejects(
    tool().execute({ prompt: "再改一次", continueFromTaskId: rev1.taskId, expectedCount: 1 }, makeExec("c-chain")),
    { code: "INVALID_ARGS" },
  );

  // After restart: replaying round 1 OR replaying the revision (with different callId & prompt) -> BOTH blocked via disk receipts!
  await f.restart();
  await assert.rejects(
    tool().execute({ prompt: "重启重放首轮", expectedCount: 4, roundIndex: 1 }, makeExec("c-post-r1", "fork-3")),
    { code: "DUPLICATE_IMAGE_REQUEST" },
  );
  await assert.rejects(
    tool().execute({ prompt: "重启重放续改", continueFromTaskId: r1.taskId }, makeExec("c-post-rev", "fork-4")),
    { code: "DUPLICATE_IMAGE_REQUEST" },
  );
  assert.equal(f.state.sends, 2);
});

test("Stage 06B: test-intro sequential plan blocks duplicate first batch and negated edit blocks follow-up send", async (t) => {
  const f = fixture(t);
  f.page("openRevision", async () => {});
  f.page("waitMedia", async () => ({
    ...image,
    threadUrl: "https://muse.ai/thread/s06b-seq",
    messageId: "m-" + f.state.sends,
    turn: f.state.sends,
  }));
  const makeExec = (text, userId, callId, branch = "main") => ({
    callId,
    rootCallId: callId,
    agent: {
      session: {
        id: branch,
        deriveMessages: () => [
          { id: userId, role: "user", source: { kind: "user" }, content: [{ type: "text", text }] },
          { role: "assistant", content: [{ type: "tool-call", name: "muse_draw_image", id: callId, arguments: "{}" }] },
        ],
      },
    },
  });
  const tool = f.registry.get("muse_draw_image");

  // 1) "测试插件。请先一次生成四张图片，然后续改第一张。"
  const seqText = "测试插件。请先一次生成四张图片，然后续改第一张。";
  await assert.rejects(
    tool.execute({ prompt: "降为一张", expectedCount: 1 }, makeExec(seqText, "u-seq", "c-1")),
    { code: "INVALID_ARGS" },
  );
  const first = await tool.execute({ prompt: "四张图", expectedCount: 4 }, makeExec(seqText, "u-seq", "c-2"));
  assert.equal(f.state.sends, 1);
  await assert.rejects(
    tool.execute({ prompt: "重复首批", expectedCount: 4 }, makeExec(seqText, "u-seq", "c-3")),
    { code: "DUPLICATE_IMAGE_REQUEST" },
  );
  await assert.rejects(
    tool.execute({ prompt: "显式1重复首批", expectedCount: 4, roundIndex: 1 }, makeExec(seqText, "u-seq", "c-4")),
    { code: "DUPLICATE_IMAGE_REQUEST" },
  );
  assert.equal(f.state.sends, 1);

  // Explicit follow-up edit of first batch succeeds once
  const edit = await tool.execute(
    { prompt: "续改第一张", continueFromTaskId: first.taskId, expectedCount: 1, roundIndex: 2 },
    makeExec(seqText, "u-seq", "c-5"),
  );
  assert.ok(edit.taskId);
  assert.equal(f.state.sends, 2);

  // 2) Negated follow-up edit: "一次生成四张图片，不要再续改。"
  const negText = "一次生成四张图片，不要再续改。";
  const negFirst = await tool.execute(
    { prompt: "四张图", expectedCount: 4, roundIndex: 1 },
    makeExec(negText, "u-neg", "c-6"),
  );
  assert.equal(f.state.sends, 3);
  await assert.rejects(
    tool.execute(
      { prompt: "违规续改", continueFromTaskId: negFirst.taskId, expectedCount: 1, roundIndex: 2 },
      makeExec(negText, "u-neg", "c-7"),
    ),
    { code: "INVALID_ARGS" },
  );
  assert.equal(f.state.sends, 3);
});

test("Stage 06B: fresh single-edit message allows one send, preserves slot on local failure, and blocks all replays", async (t) => {
  const otherImg = {
    id: "other-img",
    kind: "image",
    state: "delivered",
    accountId: "acc-01",
    prompt: "another image",
    threadUrl: "https://muse.ai/thread/other-img",
    messageId: "m-other",
    turn: 1,
  };
  const oldVid = {
    id: "old-vid",
    kind: "video",
    state: "delivered",
    accountId: "acc-01",
    prompt: "video",
    threadUrl: "https://muse.ai/thread/old-vid",
    messageId: "m-vid",
    turn: 1,
  };
  const f = fixture(
    t,
    {},
    [
      { id: "acc-01", label: "主号", status: "ready" },
      { id: "acc-02", label: "备用号", status: "ready" },
    ],
    [otherImg, oldVid],
  );
  let releaseEdit;
  f.page("openRevision", async () => {});
  f.page("waitMedia", async () => {
    if (f.state.sends === 2) {
      await new Promise((resolve) => { releaseEdit = resolve; });
    }
    return {
      ...image,
      threadUrl: "https://muse.ai/thread/cup-thread",
      messageId: "m-" + f.state.sends,
      turn: f.state.sends,
    };
  });
  const makeExec = (text, userId, callId, branch = "main") => ({
    callId,
    rootCallId: callId,
    agent: {
      session: {
        id: branch,
        deriveMessages: () => [
          { id: userId, role: "user", source: { kind: "user" }, content: [{ type: "text", text }] },
          { role: "assistant", content: [{ type: "tool-call", name: "muse_draw_image", id: callId, arguments: "{}" }] },
        ],
      },
    },
  });
  const tool = () => f.registry.get("muse_draw_image");

  // 1) Draw original white cup
  const cup = await tool().execute({ prompt: "画一张白杯", expectedCount: 1 }, makeExec("画一张白杯", "u-cup", "c-cup"));
  assert.equal(f.state.sends, 1);

  // 2) New user message asking to edit once
  const editMsg = "请把上一张的背景改成蓝色，只生成一次。";
  // Local validation failures BEFORE send must NOT consume the single slot or write durable receipts
  await assert.rejects(
    tool().execute({ prompt: "改蓝", continueFromTaskId: "missing-id", expectedCount: 1 }, makeExec(editMsg, "u-edit", "c-e0")),
    { code: "REVISION_UNAVAILABLE" },
  );
  await assert.rejects(
    tool().execute({ prompt: "改蓝", continueFromTaskId: "old-vid", expectedCount: 1 }, makeExec(editMsg, "u-edit", "c-e1")),
    { code: "INVALID_ARGS" },
  );
  await assert.rejects(
    tool().execute({ prompt: "改蓝", continueFromTaskId: cup.taskId, account: "acc-02", expectedCount: 1 }, makeExec(editMsg, "u-edit", "c-e2")),
    { code: "REVISION_ACCOUNT_MISMATCH" },
  );
  assert.equal((await f.picker("main", "select-thread", { key: "acc-01|https://muse.ai/thread/other-img" })).selected, "acc-01|https://muse.ai/thread/other-img");
  await assert.rejects(
    tool().execute({ prompt: "改蓝", continueFromTaskId: cup.taskId, expectedCount: 1 }, makeExec(editMsg, "u-edit", "c-e3", "main")),
    { code: "INVALID_ARGS" },
  );
  assert.equal((await f.picker("main", "select-thread", { key: null })).selected, null);
  assert.equal(f.state.sends, 1);

  // Valid single edit + concurrent replay -> first succeeds, concurrent replay rejected
  const p1 = tool().execute({ prompt: "背景改蓝", continueFromTaskId: cup.taskId, expectedCount: 1 }, makeExec(editMsg, "u-edit", "c-e4", "main"));
  const p2 = tool().execute({ prompt: "并发重放", continueFromTaskId: cup.taskId, expectedCount: 1 }, makeExec(editMsg, "u-edit", "c-e5", "fork-1"));
  await assert.rejects(p2, { code: "DUPLICATE_IMAGE_REQUEST" });
  while (!releaseEdit) await nextTurn();
  releaseEdit();
  const edited = await p1;
  assert.ok(edited.taskId);
  assert.equal(f.state.sends, 2);

  // Replay with different callId/prompt, different parent, switching to new work, fork, and restart -> ALL blocked!
  await assert.rejects(
    tool().execute({ prompt: "换提示词重放", continueFromTaskId: cup.taskId, expectedCount: 1 }, makeExec(editMsg, "u-edit", "c-e6", "fork-2")),
    { code: "DUPLICATE_IMAGE_REQUEST" },
  );
  await assert.rejects(
    tool().execute({ prompt: "换父任务", continueFromTaskId: "other-img", expectedCount: 1 }, makeExec(editMsg, "u-edit", "c-e7", "fork-3")),
    { code: "DUPLICATE_IMAGE_REQUEST" },
  );
  await assert.rejects(
    tool().execute({ prompt: "改新建", expectedCount: 1 }, makeExec(editMsg, "u-edit", "c-e8", "fork-4")),
    { code: "DUPLICATE_IMAGE_REQUEST" },
  );
  await f.restart();
  await assert.rejects(
    tool().execute({ prompt: "重启后重放", continueFromTaskId: cup.taskId, expectedCount: 1 }, makeExec(editMsg, "u-edit", "c-e9", "fork-5")),
    { code: "DUPLICATE_IMAGE_REQUEST" },
  );
  assert.equal(f.state.sends, 2);
});

test("Stage 06B: video recovery timeout exposes allowlisted stage and counts while filtering unknown stages and sensitive text", async (t) => {
  const task = {
    id: "vid-s06b-diag",
    kind: "video",
    state: "unknown",
    accountId: "acc-01",
    prompt: "clip",
    threadUrl: "https://muse.ai/thread/secret-thread-id",
    messageId: "msg-secret-1",
    turn: 1,
  };
  const f = fixture(t, {}, undefined, [task]);
  f.page("openThread", async () => {});

  // 1) Allowlisted stage + integer counts are surfaced; sensitive message/URL/extra keys are stripped
  f.page("waitMedia", async () => {
    throw Object.assign(
      new Error("alice@example.test https://muse.ai/thread/secret-thread-id?token=tok123 msg-secret-1"),
      {
        code: "MEDIA_TIMEOUT",
        diagnosticTail: "sensitive tail body",
        mediaDiagnostic: {
          stage: "player-no-source",
          polls: 2,
          turn: 1,
          foreign: -5,
          tries: 1.5,
          failed: "99",
          fetch: "http://evil.test",
          url: "https://secret.example/video.mp4",
        },
      },
    );
  });
  const withDiag = await f.picker("", "recover-task", { taskId: task.id });
  assert.equal(withDiag.ok, false);
  assert.equal(f.tasks()[0].state, "unknown");
  assert.equal(f.state.sends, 0);
  assert.match(withDiag.error, /本次未读到这条消息的成品/);
  assert.match(withDiag.error, /\[stage=player-no-source; polls=2; turn=1\]/);
  assert.doesNotMatch(withDiag.error, /alice@example\.test|secret-thread-id|tok123|msg-secret-1|sensitive tail|evil\.test|foreign|tries|failed|video\.mp4/);

  // 2) Unknown/injected stage value -> falls back cleanly to plain message
  f.page("waitMedia", async () => {
    throw Object.assign(new Error("raw secret error"), {
      code: "MEDIA_TIMEOUT",
      mediaDiagnostic: { stage: "injected-https://leak.test/tok", polls: 3 },
    });
  });
  const badStage = await f.picker("", "recover-task", { taskId: task.id });
  assert.equal(badStage.ok, false);
  assert.equal(badStage.error, "本次未读到这条消息的成品。可稍后再找，或到 Muse 核对。");

  // 3) Missing mediaDiagnostic -> falls back cleanly to plain message
  f.page("waitMedia", async () => {
    throw Object.assign(new Error("raw secret error 2"), { code: "MEDIA_TIMEOUT" });
  });
  const noDiag = await f.picker("", "recover-task", { taskId: task.id });
  assert.equal(noDiag.ok, false);
  assert.equal(noDiag.error, "本次未读到这条消息的成品。可稍后再找，或到 Muse 核对。");
  assert.equal(f.tasks()[0].state, "unknown");
  assert.equal(f.state.sends, 0);
});

test("Stage 06C: test-colon with negation blocks restart retry and follow-up edit", async (t) => {
  const f = fixture(t);
  f.page("openRevision", async () => {});
  f.page("waitMedia", async () => ({
    ...image,
    threadUrl: "https://muse.ai/thread/s06c-neg-" + f.state.sends,
    messageId: "m-" + f.state.sends,
    turn: 1,
  }));
  const makeExec = (text, userId, callId, branch = "main") => ({
    callId,
    rootCallId: callId,
    agent: {
      session: {
        id: branch,
        deriveMessages: () => [
          { id: userId, role: "user", source: { kind: "user" }, content: [{ type: "text", text }] },
          { role: "assistant", content: [{ type: "tool-call", name: "muse_draw_image", id: callId, arguments: "{}" }] },
        ],
      },
    },
  });
  const tool = () => f.registry.get("muse_draw_image");

  const text = "测试插件：请一次生成四张图片，不要再续改。";
  const first = await tool().execute({ prompt: "四图", expectedCount: 4 }, makeExec(text, "u-neg-colon", "c-1"));
  assert.equal(f.state.sends, 1);
  await f.restart();
  await assert.rejects(
    tool().execute({ prompt: "四图重发", expectedCount: 4 }, makeExec(text, "u-neg-colon", "c-2")),
    { code: "DUPLICATE_IMAGE_REQUEST" },
  );
  await assert.rejects(
    tool().execute(
      { prompt: "违规续改", continueFromTaskId: first.taskId, expectedCount: 1, roundIndex: 2 },
      makeExec(text, "u-neg-colon", "c-3"),
    ),
    { code: "INVALID_ARGS" },
  );
  assert.equal(f.state.sends, 1);
});

test("Stage 06C: two-round plus single revision deduplicates across different parents, restart, omitted roundIndex, and concurrent competition", async (t) => {
  const f = fixture(t);
  let releaseEdit;
  f.page("openRevision", async () => {});
  f.page("waitMedia", async (_baseline, { revision }) => {
    if (revision) {
      await new Promise((resolve) => { releaseEdit = resolve; });
    }
    return {
      ...image,
      threadUrl: revision?.threadUrl || "https://muse.ai/thread/s06c-r-" + f.state.sends,
      messageId: "m-" + f.state.sends,
      turn: (revision?.turn ?? 0) + 1,
    };
  });
  const makeExec = (text, userId, callId, branch = "main") => ({
    callId,
    rootCallId: callId,
    agent: {
      session: {
        id: branch,
        deriveMessages: () => [
          { id: userId, role: "user", source: { kind: "user" }, content: [{ type: "text", text }] },
          { role: "assistant", content: [{ type: "tool-call", name: "muse_draw_image", id: callId, arguments: "{}" }] },
        ],
      },
    },
  });
  const tool = () => f.registry.get("muse_draw_image");

  // With per-round cap "每轮最多一次调用": 2 rounds + 1 revision allowed
  const text = "共2轮，每轮4张，每轮最多一次调用。最后从这两轮中选一张，只续改一次。";
  const r1 = await tool().execute({ prompt: "轮1", expectedCount: 4, roundIndex: 1 }, makeExec(text, "u-2r", "c-r1"));
  const r2 = await tool().execute({ prompt: "轮2", expectedCount: 4, roundIndex: 2 }, makeExec(text, "u-2r", "c-r2"));
  assert.equal(f.state.sends, 2);

  // Local validation failure before send (missing parent) must NOT consume the revision slot
  await assert.rejects(
    tool().execute({ prompt: "假父任务", continueFromTaskId: "non-existent", expectedCount: 1, roundIndex: 3 }, makeExec(text, "u-2r", "c-bad")),
    { code: "REVISION_UNAVAILABLE" },
  );
  assert.equal(f.state.sends, 2);

  // Concurrent competition between TWO DIFFERENT eligible parents (r1 vs r2; one explicit roundIndex=3, one omitted):
  // First reserves the single logical revision lock; second is rejected synchronously!
  const pA = tool().execute(
    { prompt: "续改轮1", continueFromTaskId: r1.taskId, expectedCount: 1, roundIndex: 3 },
    makeExec(text, "u-2r", "c-rev-a", "main"),
  );
  const pB = tool().execute(
    { prompt: "同时续改轮2", continueFromTaskId: r2.taskId, expectedCount: 1 },
    makeExec(text, "u-2r", "c-rev-b", "fork-1"),
  );
  await assert.rejects(pB, { code: "DUPLICATE_IMAGE_REQUEST" });
  while (!releaseEdit) await nextTurn();
  releaseEdit();
  const edited = await pA;
  assert.ok(edited.taskId);
  assert.equal(f.state.sends, 3);

  // After restart: switching to the other parent r2 with explicit roundIndex=3 or omitted roundIndex -> still blocked!
  await f.restart();
  await assert.rejects(
    tool().execute(
      { prompt: "重启后换父任务续改", continueFromTaskId: r2.taskId, expectedCount: 1, roundIndex: 3 },
      makeExec(text, "u-2r", "c-rev-c", "fork-2"),
    ),
    { code: "DUPLICATE_IMAGE_REQUEST" },
  );
  await assert.rejects(
    tool().execute(
      { prompt: "重启后省轮次换父任务", continueFromTaskId: r2.taskId, expectedCount: 1 },
      makeExec(text, "u-2r", "c-rev-d", "fork-3"),
    ),
    { code: "DUPLICATE_IMAGE_REQUEST" },
  );
  assert.equal(f.state.sends, 3);
});

test("Stage 06D: saved four-preview task upgrades all four originals via rescan-images with unchanged preview URLs and zero sends", async (t) => {
  const webp = (width) => {
    const b = Buffer.alloc(40);
    b.write("RIFF", 0, "ascii");
    b.write("WEBP", 8, "ascii");
    b.write("VP8 ", 12, "ascii");
    b.writeUInt16LE(width, 26);
    b.writeUInt16LE(width, 28);
    return b;
  };
  const threadUrl = "https://muse.ai/thread/s06d-rescan";
  const f = fixture(t);
  const mediaDir = join(f.root, "media");
  mkdirSync(mediaDir, { recursive: true });
  const previewOutputs = Array.from({ length: 4 }, (_, i) => {
    const file = join(mediaDir, `preview-${i}.webp`);
    writeFileSync(file, webp(498));
    return { path: file, width: 498, height: 498, previewOnly: true };
  });
  const tasksPath = join(f.root, "tasks.json");
  const savedTask = {
    id: "img-4-previews",
    kind: "image",
    state: "delivered",
    accountId: "acc-01",
    prompt: "four previews",
    expectedCount: 4,
    threadUrl,
    messageId: "msg-4p",
    turn: 1,
    media: previewOutputs[0].path,
    previewOnly: true,
    incomplete: true,
    outputs: previewOutputs,
    replyIds: ["r0", "r1", "r2", "r3"],
  };
  writeFileSync(tasksPath, JSON.stringify({ version: 1, tasks: [savedTask] }));
  await f.restart();

  let reloads = 0;
  let viewerAttempts = 0;
  t.mock.method(MuseBrowser.prototype, "withPage", async (_acc, _opts, fn) =>
    fn({
      closed: false,
      async js(expr) {
        if (expr.includes("function pageViewerSource(")) {
          viewerAttempts += 1;
          if (reloads < 1) return null;
          const args = JSON.parse(expr.slice(expr.lastIndexOf(")(...") + 5, -1));
          const i = Number(args[2].split("-").at(-1));
          return { id: "dlg-" + i, source: "blob:orig-" + i, width: 1600 + i };
        }
        if (expr.includes("function pageCloseViewer(")) return;
        throw new Error("unexpected js call: " + expr.slice(0, 80));
      },
    }),
  );
  f.page("openThread", async (opts) => {
    if (opts?.url === threadUrl && viewerAttempts > 0) reloads += 1;
  });
  f.page("snapshot", async () => ({
    href: threadUrl,
    users: [{ index: 0, id: "msg-4p" }],
    agents: [],
    stop: false,
    tail: "",
    attachments: Array.from({ length: 4 }, (_, i) => ({
      testId: "image",
      inUser: false,
      replyId: "r" + i,
      userIndex: 0,
      width: 498,
      height: 498,
      image: "blob:same-thumb-" + i,
      attachmentId: "att-" + i,
    })),
  }));
  f.page("fetchMedia", async (src) => {
    const i = Number(src.split("-").at(-1));
    return { bytes: webp(src.startsWith("blob:orig-") ? 1600 + i : 498), mime: "image/webp" };
  });

  const res = await f.picker("", "rescan-images", { taskId: savedTask.id });
  assert.equal(res.ok, true);
  assert.equal(f.state.sends, 0, "rescan-images must never submit a new generation");
  assert.equal(reloads, 1);
  assert.equal(viewerAttempts, 8);
  const [updated] = f.tasks();
  assert.equal(updated.state, "delivered");
  assert.notEqual(updated.previewOnly, true);
  assert.notEqual(updated.incomplete, true);
  assert.deepEqual(updated.outputs.map((o) => o.width), [1600, 1601, 1602, 1603]);
  assert.equal(new Set(updated.outputs.map((o) => o.path)).size, 4, "each slot must have its own distinct original file");
});
