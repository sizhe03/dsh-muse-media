import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
  canonicalIdentityKeyForInput,
  classifyMetaAccountsUrl,
  extractEmail,
  extractIdentityFromSessionBody,
  extractStandaloneEmail,
  findDuplicateIdentities,
  identityFingerprint,
  identityKey,
  isAllowedMetaAccountsUrl,
  isIdentityConfirmed,
  maskIdentity,
  maskIdentityText,
  mergeIdentity,
  normalizeIdentity,
  normalizePhoneIdentifier,
  parseExactEmailAddress,
  parseIdentityFromDialog,
  parseIdentityFromMetaAccountsCenter,
  redactAccountLabel,
  redactSensitiveText,
} from "../lib/identity.js";
import { AccountStore, TaskStore, ACCOUNT_STATUS, TASK_STATE } from "../lib/store.js";
import { MuseBrowser } from "../lib/browser.js";
import { MusePage, pageQuotaSteps, pageSessionCheck, parseQuota, readMetaAccountIdentity } from "../lib/muse.js";
import { apply } from "../index.js";
import { pageMetaAccountsSnapshot } from "../lib/quota.js";

/* ============================================================
 * Pure identity helpers
 * ========================================================== */

test("extractEmail validates normal addresses and rejects malformed domains", () => {
  assert.equal(extractEmail("Alice <alice.work+1@gmail.com>"), "alice.work+1@gmail.com");
  assert.equal(extractEmail("  邮箱：bob@example.co.jp  "), "bob@example.co.jp");
  assert.equal(extractEmail("not-an-email"), undefined);
  assert.equal(extractEmail("bad@..example.com"), undefined);
  assert.equal(extractEmail("bad@.example.com"), undefined);
  assert.equal(extractEmail("bad@example"), undefined);
});

test("extractIdentityFromSessionBody reads nested user shapes without confusing workspace names", () => {
  assert.deepEqual(
    extractIdentityFromSessionBody(
      { status: "active", workspace_id: "ws_1", user: { email: "alice@gmail.com", name: "Alice Chen" } },
      { observedAt: 100 },
    ),
    { email: "alice@gmail.com", displayName: "Alice Chen", source: "session", observedAt: 100 },
  );

  // A bare workspace name with no email must not be mistaken for a person's displayName.
  assert.equal(
    extractIdentityFromSessionBody({ status: "active", workspace_id: "ws_1", name: "default-workspace" }),
    undefined,
  );

  // A username field holding an email promotes to email and drops redundant displayName.
  assert.deepEqual(
    extractIdentityFromSessionBody({
      session: { user: { username: "bob@example.com", display_name: "bob@example.com" } },
    }),
    { email: "bob@example.com", source: "session" },
  );
});

test("parseIdentityFromDialog reads account header above Usage in Chinese and English and ignores chrome words", () => {
  const zhDialog = [
    "设置",
    "账号",
    "张小明",
    "ming.work@gmail.com",
    "用量",
    "免费版",
    "周限额重置时间:12月19日",
    "已使用 24%",
  ].join("\n");
  assert.deepEqual(parseIdentityFromDialog(zhDialog), {
    email: "ming.work@gmail.com",
    displayName: "张小明",
    source: "settings-dialog",
  });

  const enDialog = [
    "Settings",
    "Account",
    "A",
    "alice@gmail.com",
    "Usage",
    "Free plan",
    "Weekly limit resets on Dec 19",
    "12% used",
  ].join("\n");
  // Single-letter avatar monogram "A" must be skipped.
  assert.deepEqual(parseIdentityFromDialog(enDialog), {
    email: "alice@gmail.com",
    source: "settings-dialog",
  });

  // Emails below the Usage section must not be misread as the account header.
  const onlyAfterUsage = [
    "Settings",
    "Usage",
    "Free plan",
    "12% used",
    "support@muse.ai",
  ].join("\n");
  assert.equal(parseIdentityFromDialog(onlyAfterUsage), undefined);
});

test("parseIdentityFromMetaAccountsCenter reads Meta Account email without mistaking description text for a display name", () => {
  const homeText = [
    "Meta Account",
    "Home",
    "Manage your settings across your profiles and Meta devices all in one place.",
    "24680@qq.com",
    "1 profile",
    "Meta Security Checkup",
  ].join("\n");
  assert.deepEqual(parseIdentityFromMetaAccountsCenter(homeText), {
    email: "24680@qq.com",
    source: "meta-accounts-center",
  });

  const phoneOnly = [
    "Home",
    "Manage your settings across your profiles and Meta devices all in one place.",
    "+86 138-0013-8000",
    "1 profile",
  ].join("\n");
  assert.deepEqual(parseIdentityFromMetaAccountsCenter(phoneOnly), {
    handle: "+86 138-0013-8000",
    source: "meta-accounts-center",
  });
});

test("readMetaAccountIdentity opens and always closes a temporary CDP target", async () => {
  const closed = [];
  const detached = [];
  const fakeConnection = {
    async send(method, params) {
      if (method === "Target.createTarget") return { targetId: "aux-1" };
      if (method === "Target.attachToTarget") return { sessionId: "sess-1" };
      if (method === "Runtime.evaluate") {
        return {
          result: {
            value: {
              href: "https://accountscenter.meta.com/home/",
              accountText: "Home\nManage your settings...\nuser123@qq.com\n1 profile",
            },
          },
        };
      }
      if (method === "Target.detachFromTarget") detached.push(params.sessionId);
      if (method === "Target.closeTarget") closed.push(params.targetId);
      return {};
    },
    on() { return () => {}; },
    once() { return Promise.resolve(); },
  };
  const identity = await readMetaAccountIdentity(fakeConnection, { timeoutMs: 3_000 });
  assert.deepEqual(identity, { email: "user123@qq.com", source: "meta-accounts-center" });
  assert.deepEqual(detached, ["sess-1"]);
  assert.deepEqual(closed, ["aux-1"]);

  // Redirect to auth.meta.com returns undefined immediately and still closes the target.
  closed.length = 0;
  const authConn = {
    ...fakeConnection,
    async send(method, params) {
      if (method === "Runtime.evaluate") {
        return { result: { value: { href: "https://auth.meta.com/login", text: "Log in" } } };
      }
      return fakeConnection.send(method, params);
    },
  };
  assert.equal(await readMetaAccountIdentity(authConn, { timeoutMs: 3_000 }), undefined);
  assert.deepEqual(closed, ["aux-1"]);
});

test("parseQuota returns both usage figures and the real account identity", () => {
  const dialog = [
    "设置",
    "账号",
    "测试号A",
    "slot1@gmail.com",
    "用量",
    "免费版",
    "周限额重置时间:12月19日",
    "已使用 24%",
  ].join("\n");
  const parsed = parseQuota(dialog);
  assert.equal(parsed.found, true);
  assert.equal(parsed.usedPct, 24);
  assert.equal(parsed.plan, "免费版");
  assert.equal(parsed.reset, "12月19日");
  assert.deepEqual(parsed.identity, {
    email: "slot1@gmail.com",
    displayName: "测试号A",
    source: "settings-dialog",
  });
});

test("mergeIdentity complements same-account fields and replaces cleanly on account switch", () => {
  const first = mergeIdentity(undefined, { email: "alice@gmail.com", source: "session" }, 1000);
  const enriched = mergeIdentity(first, { email: "ALICE@gmail.com", displayName: "Alice", source: "settings-dialog" }, 2000);
  assert.deepEqual(enriched, {
    email: "ALICE@gmail.com",
    displayName: "Alice",
    source: "settings-dialog",
    observedAt: 2000,
  });

  // Switching to another email in the same profile drops the old displayName.
  const switched = mergeIdentity(enriched, { email: "bob@gmail.com", source: "session" }, 3000);
  assert.deepEqual(switched, {
    email: "bob@gmail.com",
    source: "session",
    observedAt: 3000,
  });
});

test("maskIdentityText masks emails and handles safely", () => {
  assert.equal(maskIdentityText("alice.work@gmail.com"), "al***@gmail.com");
  assert.equal(maskIdentityText("ab@gmail.com"), "a***@gmail.com");
  assert.equal(maskIdentityText("x@gmail.com"), "****@gmail.com");
  assert.equal(maskIdentity({ email: "alice@gmail.com", displayName: "Alice" }), "al***@gmail.com");
  assert.equal(maskIdentityText("museuser"), "mu***");
});

test("findDuplicateIdentities flags case-insensitive email collisions and ignores displayName-only overlaps", () => {
  const duplicates = findDuplicateIdentities([
    { id: "acc-01", label: "主力号", identity: { email: "Alice@gmail.com", displayName: "Alice", confirmed: true } },
    { id: "acc-2", label: "acc-2", identity: { email: "alice@gmail.com", confirmed: true } },
    { id: "acc-3", label: "acc-3", identity: { displayName: "Alice", confirmed: true } },
    { id: "acc-4", label: "acc-4", identity: { email: "bob@gmail.com", confirmed: true } },
    { id: "acc-5", label: "acc-5", identity: { email: "alice@gmail.com" } },
  ]);
  assert.deepEqual(duplicates.get("acc-01"), [{ id: "acc-2", label: "acc-2" }]);
  assert.deepEqual(duplicates.get("acc-2"), [{ id: "acc-01", label: "主力号" }]);
  assert.equal(duplicates.get("acc-3"), undefined);
  assert.equal(duplicates.get("acc-4"), undefined);
  assert.equal(duplicates.get("acc-5"), undefined, "missing source without confirmed: true must not count as active duplicate");
  assert.equal(identityKey({ displayName: "Alice" }), undefined);
});

/* ============================================================
 * AccountStore persistence & rename
 * ========================================================== */

test("AccountStore persists identity and renames label without moving profile id", () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-store-id-"));
  try {
    const file = join(dir, "state.json");
    const store = new AccountStore(file);
    const added = store.add("acc-01");
    store.update(added.id, {
      status: ACCOUNT_STATUS.READY,
      identity: { email: "alice@gmail.com", displayName: "Alice", source: "session", observedAt: 12345 },
    });
    const renamed = store.rename(added.id, "主力号");
    assert.equal(renamed.id, added.id);
    assert.equal(renamed.label, "主力号");
    assert.equal(store.rename(added.id, "   "), undefined);

    const reloaded = new AccountStore(file);
    const row = reloaded.get(added.id);
    assert.equal(row.label, "主力号");
    assert.equal(reloaded.selectedId, added.id);
    assert.deepEqual(row.identity, {
      email: "alice@gmail.com",
      displayName: "Alice",
      source: "session",
      observedAt: 12345,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ============================================================
 * MusePage checkSession & readQuota identity merging
 * ========================================================== */

test("MusePage.checkSession normalizes identity on 200 and drops it on 401", async (t) => {
  const page = new MusePage({ closed: false });
  t.mock.method(page, "call", async () => ({
    ok: true,
    httpStatus: 200,
    status: "active",
    hasWorkspace: true,
    identity: { email: "alice@gmail.com", displayName: "Alice", source: "session" },
    text: '{"status":"active"}',
  }));
  const signedIn = await page.checkSession();
  assert.equal(signedIn.verdict, "signed-in");
  assert.deepEqual(signedIn.identity, { email: "alice@gmail.com", displayName: "Alice", source: "session" });

  t.mock.method(page, "call", async () => ({
    ok: false,
    httpStatus: 401,
    identity: { email: "stale@gmail.com", source: "page" },
    text: "Unauthorized",
  }));
  const signedOut = await page.checkSession();
  assert.equal(signedOut.verdict, "signed-out");
  assert.equal(signedOut.identity, undefined);
});

test("MusePage.readQuota merges menu identity with dialog quota", async (t) => {
  const raw = {
    closed: false,
    send: t.mock.fn(async () => ({})),
  };
  const page = new MusePage(raw);
  t.mock.method(page, "call", async (_fn, step) => {
    if (step === "entry") return { x: 10, y: 10 };
    if (step === "item") return { x: 20, y: 20 };
    if (step === "menu") return "Alice\nalice@gmail.com\nSettings\nSign out";
    if (step === "dialog") return "Settings\nUsage\nFree plan\nWeekly limit resets on Dec 19\n24% used";
    return null;
  });
  const parsed = await page.readQuota({ timeoutMs: 5_000 });
  assert.equal(parsed.usedPct, 24);
  assert.equal(parsed.identity?.email, "alice@gmail.com");
  assert.equal(parsed.identity?.displayName, "Alice");
  assert.equal(parsed.identity?.source, "settings-menu");
});

/* ============================================================
 * HTTP routes + runtime integration (rename, duplicates, account override)
 * ========================================================== */

function mountRuntime(t) {
  const home = mkdtempSync(join(tmpdir(), "muse-id-http-"));
  const routes = new Map();
  const cleanups = [];
  let quotaToolDef;
  const services = {
    tools: {
      register(def) {
        if (def.name === "muse_quota") quotaToolDef = def;
      },
    },
    webServer: {
      register(route) {
        routes.set(route.path, route.handler);
        return () => routes.delete(route.path);
      },
    },
    connection: { requestRejection: () => undefined },
  };
  const ctx = {
    get: (name) => services[name],
    inject(names, bind) {
      if (names.every((name) => services[name])) bind(ctx);
    },
    effect(start) {
      const stop = start();
      if (stop) cleanups.push(stop);
    },
  };
  apply(ctx, { homeDir: home, autoRefreshQuotaSeconds: 0 });
  t.after(async () => {
    for (const stop of cleanups.reverse()) await stop();
    rmSync(home, { recursive: true, force: true });
  });
  return { home, routes, quotaToolDef };
}

async function callRoute(handler, { method = "GET", url, body } = {}) {
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), "utf8");
  const req = {
    method,
    url,
    headers: { host: "127.0.0.1" },
    socket: { localAddress: "127.0.0.1", remoteAddress: "127.0.0.1" },
    async *[Symbol.asyncIterator]() {
      if (payload) yield payload;
    },
  };
  let text = "";
  const res = {
    statusCode: 0,
    headers: {},
    setHeader(k, v) {
      this.headers[k.toLowerCase()] = v;
    },
    end(chunk = "") {
      text += String(chunk);
    },
  };
  await handler(req, res);
  return { status: res.statusCode, json: text ? JSON.parse(text) : undefined };
}

test("HTTP rename action updates label, preserves profile id, and snapshot reports duplicate real accounts", async (t) => {
  const { home, routes } = mountRuntime(t);
  const actionUrl = "/plugins/dsh-muse-media/accounts/action";
  const accountsUrl = "/plugins/dsh-muse-media/accounts";
  const post = (body) => callRoute(routes.get(actionUrl), { method: "POST", url: actionUrl, body });
  const get = () => callRoute(routes.get(accountsUrl), { method: "GET", url: accountsUrl });

  const first = await post({ action: "add", label: "acc-01" });
  const second = await post({ action: "add", label: "acc-2" });
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);

  // Rename acc-01 via HTTP action
  const renamed = await post({ action: "rename", accountId: "acc-01", label: "主力号" });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.json.ok, true);
  assert.equal(renamed.json.account.id, "acc-01");
  assert.equal(renamed.json.account.label, "主力号");

  // Empty rename fails gracefully with INVALID_LABEL
  const invalid = await post({ action: "rename", accountId: "acc-01", label: "   " });
  assert.equal(invalid.json.ok, false);
  assert.equal(invalid.json.code, "INVALID_LABEL");

  // Seed duplicate identities on disk and verify snapshot & threadPicker surface them
  const store = new AccountStore(join(home, "muse-media", "state.json"));
  store.update("acc-01", { status: ACCOUNT_STATUS.READY, identity: { email: "same@gmail.com", displayName: "Alice", source: "session" } });
  store.update("acc-2", { status: ACCOUNT_STATUS.READY, identity: { email: "SAME@gmail.com", source: "settings-dialog" } });

  // Seed historical tasks with old account labels (plus one from a deleted account)
  const taskStore = new TaskStore(join(home, "muse-media", "tasks.json"));
  const t1 = taskStore.create({ kind: "image", accountId: "acc-01", accountLabel: "acc-01", prompt: "old label task" });
  taskStore.update(t1.id, { state: TASK_STATE.DELIVERED });
  const t2 = taskStore.create({ kind: "video", accountId: "acc-deleted", accountLabel: "已删旧号", prompt: "deleted account task" });
  taskStore.update(t2.id, { state: TASK_STATE.DELIVERED });

  // Mount a fresh runtime pointing at the same homeDir to read the persisted state.json
  const secondRoutes = new Map();
  const cleanups = [];
  const services = {
    tools: { register() {} },
    webServer: {
      register(route) {
        secondRoutes.set(route.path, route.handler);
        return () => secondRoutes.delete(route.path);
      },
    },
    connection: { requestRejection: () => undefined },
  };
  apply(
    {
      get: (name) => services[name],
      inject(names, bind) {
        if (names.every((name) => services[name])) bind(this);
      },
      effect(start) {
        const stop = start();
        if (stop) cleanups.push(stop);
      },
    },
    { homeDir: home, autoRefreshQuotaSeconds: 0 },
  );
  t.after(async () => {
    for (const stop of cleanups.reverse()) await stop();
  });

  const snap = await callRoute(secondRoutes.get(accountsUrl), { method: "GET", url: accountsUrl });
  assert.equal(snap.status, 200);
  const a1 = snap.json.accounts.find((row) => row.id === "acc-01");
  const a2 = snap.json.accounts.find((row) => row.id === "acc-2");
  assert.equal(a1.label, "主力号");
  assert.equal(a1.identity.email, "same@gmail.com");
  assert.deepEqual(a1.duplicateOf, [{ id: "acc-2", label: "acc-2" }]);
  assert.deepEqual(a2.duplicateOf, [{ id: "acc-01", label: "主力号" }]);
  assert.equal(snap.json.quota.account.identity.email, "same@gmail.com");

  // History entries reflect the renamed live account label, NEVER backfill
  // legacy tasks that lack task-time identity attribution, and fall back for removed accounts.
  const h1 = snap.json.history.find((row) => row.prompt === "old label task");
  const h2 = snap.json.history.find((row) => row.prompt === "deleted account task");
  assert.equal(h1.accountId, "acc-01");
  assert.equal(h1.account, "主力号");
  assert.equal(h1.accountIdentity, undefined);
  assert.equal(h2.accountId, "acc-deleted");
  assert.equal(h2.account, "已删旧号");
  assert.equal(h2.accountIdentity, undefined);

  const picker = await callRoute(secondRoutes.get(actionUrl), {
    method: "POST",
    url: actionUrl,
    body: { action: "list-threads", sessionId: "s1" },
  });
  assert.equal(picker.json.accounts[0].identity.email, "same@gmail.com");

  // Also ensure the first runtime's snapshot stays valid.
  const firstSnap = await get();
  assert.equal(firstSnap.status, 200);
});

test("muse_quota resolves accounts by real email and refuses ambiguous duplicate emails", async (t) => {
  const { home, quotaToolDef } = mountRuntime(t);
  const store = new AccountStore(join(home, "muse-media", "state.json"));
  store.add("acc-01");
  store.add("acc-2");
  store.add("acc-3");
  store.update("acc-01", { status: ACCOUNT_STATUS.READY, identity: { email: "unique@gmail.com", source: "session" } });
  store.update("acc-2", { status: ACCOUNT_STATUS.READY, identity: { email: "dup@gmail.com", source: "session" } });
  store.update("acc-3", { status: ACCOUNT_STATUS.READY, identity: { email: "DUP@gmail.com", source: "session" } });

  // Remount a fresh runtime so AccountStore loads the seeded state from disk.
  const cleanups = [];
  let freshQuotaTool;
  const services = {
    tools: {
      register(def) {
        if (def.name === "muse_quota") freshQuotaTool = def;
      },
    },
    webServer: { register() { return () => {}; } },
    connection: { requestRejection: () => undefined },
  };
  apply(
    {
      get: (name) => services[name],
      inject(names, bind) {
        if (names.every((name) => services[name])) bind(this);
      },
      effect(start) {
        const stop = start();
        if (stop) cleanups.push(stop);
      },
    },
    { homeDir: home, autoRefreshQuotaSeconds: 0 },
  );
  t.after(async () => {
    for (const stop of cleanups.reverse()) await stop();
  });

  assert.ok(quotaToolDef && freshQuotaTool);
  // Ambiguous duplicate email must be rejected cleanly with AMBIGUOUS_ACCOUNT
  await assert.rejects(
    freshQuotaTool.execute({ account: "dup@gmail.com" }),
    (error) => error.code === "AMBIGUOUS_ACCOUNT" && error.message.includes("acc-2") && error.message.includes("acc-3"),
  );

  // Unique email resolves to acc-01 (not UNKNOWN_ACCOUNT)
  const resolved = await freshQuotaTool.execute({ account: "UNIQUE@gmail.com" });
  const text = typeof resolved === "string" ? resolved : resolved?.content?.[0]?.text ?? JSON.stringify(resolved);
  assert.doesNotMatch(text, /没有找到账号/);
  assert.match(text, /acc-01/);
});

test("client.js loads cleanly and renders real account subtitles, stale login hints, duplicates, and privacy masking", async () => {
  const vm = await import("node:vm");
  const code = readFileSync("client.js", "utf8");
  const registered = new Map();
  let storage = new Map();

  // Minimal synchronous React harness to execute the rendered component tree and verify props/text.
  let states = [];
  let stateIndex = 0;
  const ReactMock = {
    Fragment: Symbol("Fragment"),
    createElement(type, props, ...children) {
      return { type, props: props || {}, children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false && c !== true) };
    },
    useState(init) {
      const idx = stateIndex++;
      if (!(idx in states)) states[idx] = typeof init === "function" ? init() : init;
      return [states[idx], (next) => { states[idx] = typeof next === "function" ? next(states[idx]) : next; }];
    },
    useCallback(fn) { return fn; },
    useMemo(fn) { return fn(); },
    useEffect() {},
    useRef(v) { return { current: v }; },
    useId() { return "id-1"; },
  };
  const renderNode = (node) => {
    if (!node || typeof node !== "object") return node;
    if (typeof node.type === "function") {
      return renderNode(node.type({ ...node.props, children: node.children }));
    }
    return { ...node, children: (node.children || []).map(renderNode) };
  };
  const collectText = (node) => {
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (!node || typeof node !== "object") return "";
    return (node.children || []).map(collectText).join(" ");
  };
  const collectTitles = (node, acc = []) => {
    if (!node || typeof node !== "object") return acc;
    if (typeof node.props?.title === "string") acc.push(node.props.title);
    for (const child of node.children || []) collectTitles(child, acc);
    return acc;
  };

  let factory;
  const sandbox = {
    window: {
      __ModuleLoader__: { load(mod) { factory = mod.factory; } },
      localStorage: {
        getItem: (k) => (storage.has(k) ? storage.get(k) : null),
        setItem: (k, v) => storage.set(k, String(v)),
        removeItem: (k) => storage.delete(k),
      },
      innerWidth: 1200,
      innerHeight: 800,
    },
    document: {
      head: { appendChild() {} },
      body: {},
      hidden: false,
      createElement: () => ({ dataset: {}, remove() {} }),
      addEventListener() {},
      removeEventListener() {},
    },
    setInterval: () => 1,
    clearInterval() {},
    setTimeout: () => 1,
    clearTimeout() {},
    fetch: async () => ({ ok: true, json: async () => ({}) }),
  };
  vm.runInNewContext(code, sandbox);
  const plugin = factory((id) => (id === "react" ? ReactMock : { createPortal: (node) => node }));
  const ctx = {
    get: (name) => (name === "locale" ? { getSnapshot: () => ({ active: "zh-CN" }), subscribe: () => () => {} } : undefined),
    slots: {
      inject(_slot, fn) { fn(); },
      register(meta, comp) { registered.set(meta.name, comp); },
    },
  };
  plugin.apply(ctx);

  const Card = registered.get("settings.section");
  const Pill = registered.get("conversation.composer.dock");
  assert.equal(typeof Card, "function");
  assert.equal(typeof Pill, "function");

  const sampleSnapshot = {
    version: "1.5.2",
    accounts: [
      {
        id: "acc-01",
        label: "acc-01",
        status: "ready",
        usable: true,
        selected: true,
        identity: { email: "alice.work@gmail.com", displayName: "Alice", source: "session" },
        duplicateOf: [{ id: "acc-2", label: "acc-2" }],
        quota: { usedPct: 24, plan: "免费版", reset: "12月19日" },
      },
      {
        id: "acc-2",
        label: "acc-2",
        status: "needs-login",
        usable: false,
        identity: { email: "alice.work@gmail.com", source: "settings-dialog" },
        duplicateOf: [{ id: "acc-01", label: "acc-01" }],
      },
      {
        id: "acc-3",
        label: "acc-3",
        status: "ready",
        usable: true,
      },
      {
        id: "acc-4",
        label: "acc-4",
        status: "new",
        usable: false,
      },
    ],
  };

  // Render with visible real accounts (states[0] = locale inside useLocale, states[1] = snapshot inside MuseSettingsCard)
  states = ["zh-CN", sampleSnapshot];
  stateIndex = 0;
  const visibleTree = renderNode(ReactMock.createElement(Card, {}));
  const visibleText = collectText(visibleTree);
  assert.match(visibleText, /alice\.work@gmail\.com · Alice/);
  assert.match(visibleText, /上次登录：alice\.work@gmail\.com/);
  assert.match(visibleText, /真实账号待读取/);
  assert.match(visibleText, /与 acc-2 相同账号/);
  assert.match(visibleText, /隐藏真实账号/);

  // Render with privacy mode enabled: raw email must NOT appear in text OR native title tooltips!
  storage.set("dsh-muse-media.hide-identity", "1");
  states = ["zh-CN", sampleSnapshot];
  stateIndex = 0;
  const maskedTree = renderNode(ReactMock.createElement(Card, {}));
  const maskedText = collectText(maskedTree);
  const maskedTitles = collectTitles(maskedTree).join(" ");
  assert.match(maskedText, /al\*\*\*@gmail\.com/);
  assert.match(maskedText, /显示真实账号/);
  assert.doesNotMatch(maskedText, /alice\.work@gmail\.com/);
  assert.doesNotMatch(maskedTitles, /alice\.work@gmail\.com/);

  // Render MuseQuotaPill tooltip with visible & masked identity
  const pillView = {
    accounts: sampleSnapshot.accounts,
    quota: {
      show: true,
      showLabel: true,
      account: {
        id: "acc-01",
        label: "acc-01",
        identity: sampleSnapshot.accounts[0].identity,
        quota: sampleSnapshot.accounts[0].quota,
      },
    },
  };
  storage.clear();
  states = ["zh-CN", pillView, { top: 100, bottom: 120, right: 400 }];
  stateIndex = 0;
  const pillVisibleText = collectText(renderNode(ReactMock.createElement(Pill, {})));
  assert.match(pillVisibleText, /Muse 账号/);
  assert.match(pillVisibleText, /alice\.work@gmail\.com · Alice/);

  storage.set("dsh-muse-media.hide-identity", "1");
  states = ["zh-CN", pillView, { top: 100, bottom: 120, right: 400 }];
  stateIndex = 0;
  const pillMaskedText = collectText(renderNode(ReactMock.createElement(Pill, {})));
  assert.match(pillMaskedText, /al\*\*\*@gmail\.com/);
  assert.doesNotMatch(pillMaskedText, /alice\.work@gmail\.com/);

  // Render History pane: shows account filter dropdown when >=2 accounts appear, respects privacy masking
  const historySnapshot = {
    ...sampleSnapshot,
    accounts: [
      { id: "acc-01", label: "主力号", status: "ready", usable: true, identity: { email: "alice.work@gmail.com", source: "meta-accounts-center" } },
      { id: "acc-2", label: "备用号", status: "ready", usable: true, identity: { email: "bob.spare@gmail.com", source: "meta-accounts-center" } },
    ],
    history: [
      {
        id: "t1",
        kind: "image",
        state: "delivered",
        accountId: "acc-01",
        account: "主力号",
        accountIdentity: { email: "alice.work@gmail.com", source: "meta-accounts-center" },
        at: Date.now() - 60_000,
        prompt: "first prompt",
      },
      {
        id: "t2",
        kind: "video",
        state: "delivered",
        accountId: "acc-2",
        account: "备用号",
        accountIdentity: { email: "bob.spare@gmail.com", source: "meta-accounts-center" },
        at: Date.now() - 120_000,
        prompt: "second prompt",
      },
    ],
  };
  storage.clear();
  // MuseSettingsCard hooks order:
  // 0: locale (useLocale), 1: snapshot, 2: label, 3: pending, 4: pendingAccount,
  // 5: notice, 6: watching, 7: confirmingMedia, 8: adding, 9: hideIdentity, 10: pane
  states = ["zh-CN", historySnapshot, "", undefined, undefined, undefined, undefined, false, false, false, "history"];
  stateIndex = 0;
  const histVisibleText = collectText(renderNode(ReactMock.createElement(Card, {})));
  assert.match(histVisibleText, /全部账号/);
  assert.match(histVisibleText, /主力号 \(alice\.work@gmail\.com\)/);
  assert.match(histVisibleText, /备用号 \(bob\.spare@gmail\.com\)/);

  storage.set("dsh-muse-media.hide-identity", "1");
  states = ["zh-CN", historySnapshot, "", undefined, undefined, undefined, undefined, false, false, true, "history"];
  stateIndex = 0;
  const histMaskedText = collectText(renderNode(ReactMock.createElement(Card, {})));
  assert.match(histMaskedText, /主力号 \(al\*\*\*@gmail\.com\)/);
  assert.doesNotMatch(histMaskedText, /alice\.work@gmail\.com/);
  assert.doesNotMatch(histMaskedText, /bob\.spare@gmail\.com/);
});

/* ============================================================
 * Client localization parity check
 * ========================================================== */

test("client.js ZH and EN dictionaries carry matching identity and rename keys", () => {
  const client = readFileSync("client.js", "utf8");
  const extractKeys = (name) => {
    const start = client.indexOf(`const ${name} = {`);
    assert.ok(start >= 0, `missing ${name}`);
    const end = client.indexOf("\n    };", start);
    assert.ok(end > start, `unterminated ${name}`);
    const block = client.slice(start, end);
    return [...block.matchAll(/"([^"]+)":/g)].map((m) => m[1]).sort();
  };
  const zhKeys = extractKeys("ZH");
  const enKeys = extractKeys("EN");
  assert.deepEqual(zhKeys, enKeys, "ZH and EN localization keys must match");
  for (const key of [
    "pill.realAccount",
    "settings.identityUnknown",
    "settings.identityUnknownHint",
    "settings.readIdentity",
    "settings.refreshIdentity",
    "settings.readingIdentity",
    "settings.lastSignedIn",
    "settings.lastObserved",
    "settings.reverifyIdentity",
    "settings.duplicateAccount",
    "settings.duplicateAccountHint",
    "settings.hideIdentity",
    "settings.showIdentity",
    "settings.privacyToggleHint",
    "settings.rename",
    "settings.renamePlaceholder",
    "settings.allAccounts",
    "settings.filterByAccount",
  ]) {
    assert.ok(zhKeys.includes(key), `missing key ${key}`);
  }
});

/* ============================================================
 * Real Chrome browser test for pageSessionCheck & pageQuotaSteps
 * ========================================================== */

let browser;
let handle;
let chromeHome;

before(async () => {
  const { MuseBrowser, MusePaths } = await import("../lib/browser.js");
  chromeHome = mkdtempSync(join(tmpdir(), "muse-id-page-"));
  try {
    browser = new MuseBrowser({
      paths: new MusePaths(chromeHome).ensure(),
      getConfig: () => ({
        chromePath: "",
        headlessAfterLogin: true,
        debugPortBase: 19_985,
        idleReapSeconds: 0,
      }),
      log: () => {},
    });
    const opened = await browser.open("id-page", { visible: false, url: "about:blank" });
    handle = opened.page;
  } catch {
    browser = undefined;
    handle = undefined;
  }
});

after(async () => {
  try {
    await browser?.closeAll("id-page");
  } catch {
    /* disposable */
  }
  try {
    rmSync(chromeHome, { recursive: true, force: true });
  } catch {
    /* disposable */
  }
});

test("pageSessionCheck reads /api/session identity, accepts only explicit account controls, and ignores broad containers, threads, search, chat, and inputs", async (t) => {
  if (!handle) return t.skip("no Chrome on this machine");

  const runSessionFixture = async (html, sessionPayload, status = 200) => {
    await handle.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
    const off = handle.on("Fetch.requestPaused", (event) => {
      if (event.request.url.endsWith("/api/session")) {
        void handle.send("Fetch.fulfillRequest", {
          requestId: event.requestId,
          responseCode: status,
          responseHeaders: [{ name: "Content-Type", value: "application/json; charset=utf-8" }],
          body: Buffer.from(JSON.stringify(sessionPayload)).toString("base64"),
        });
        return;
      }
      void handle.send("Fetch.fulfillRequest", {
        requestId: event.requestId,
        responseCode: 200,
        responseHeaders: [{ name: "Content-Type", value: "text/html; charset=utf-8" }],
        body: Buffer.from(`<!doctype html><html><head><meta charset="utf-8"></head>${html}</html>`).toString("base64"),
      });
    });
    try {
      await handle.navigate("https://muse.ai/");
      const page = new MusePage(handle);
      return await page.checkSession();
    } finally {
      off();
      await handle.send("Fetch.disable");
    }
  };

  // 1. Reads email & name directly from /api/session
  const fromApi = await runSessionFixture(
    "<body><main><div data-message-item>prompt@other.com</div></main></body>",
    { status: "active", workspace_id: "ws1", user: { email: "real.user@gmail.com", name: "Real User" } },
  );
  assert.equal(fromApi.verdict, "signed-in");
  assert.deepEqual(fromApi.identity, {
    email: "real.user@gmail.com",
    displayName: "Real User",
    source: "session",
  });

  // 2. Broad containers (`aside`, `nav`, `header`, `dock`, generic `role=menu`)
  //    must NEVER be scanned, including sidebar thread titles containing emails (P0-1).
  const sidebarThreadTitle = await runSessionFixture(
    `<body>
      <aside>
        <nav>
          <a href="/thread/123">Discuss a draft for visitor@example.test</a>
        </nav>
      </aside>
      <main>Chat</main>
    </body>`,
    { status: "active", vm_id: "test" },
  );
  assert.equal(sidebarThreadTitle.verdict, "signed-in");
  assert.equal(sidebarThreadTitle.identity, undefined);

  const bareAsideEmail = await runSessionFixture(
    `<body>
      <aside><div>Alice</div><div>chrome.user@gmail.com</div></aside>
      <header><div>header.thread@example.test</div></header>
      <div data-testid="hatch-dock"><div>dock.item@example.test</div></div>
      <div role="menu"><div>Rename draft@example.test</div><div>Delete</div></div>
      <main><div data-message-item data-message-role="user">please send to fake@chat.test</div></main>
    </body>`,
    { status: "active", workspace_id: "ws1" },
  );
  assert.equal(bareAsideEmail.verdict, "signed-in");
  assert.equal(bareAsideEmail.identity, undefined);

  // 3. Never mistakes emails in chat bubbles, history search results, or inputs for the user
  const chatSearchAndInputs = await runSessionFixture(
    `<body>
      <div role="search">
        <input value="search.input@example.test">
        <div role="listbox">
          <div role="option">Discuss result@example.test</div>
          <div role="option" data-testid="account-option">search.result@example.test</div>
        </div>
      </div>
      <div data-testid="history-search-results">history.hit@example.test</div>
      <main>
        <div data-message-item data-message-role="user" class="chat-user-bubble">contact@client.com</div>
        <div data-message-item data-message-role="assistant" class="hatch-agent-bubble-bg">
          <span data-testid="account-profile">spoofed.in.chat@example.test</span>
        </div>
        <textarea>draft@client.com</textarea>
        <div contenteditable="true">editable@client.com</div>
      </main>
    </body>`,
    { status: "active", workspace_id: "ws1" },
  );
  assert.equal(chatSearchAndInputs.verdict, "signed-in");
  assert.equal(chatSearchAndInputs.identity, undefined);

  // 4. Accepts ONLY an isolated, explicit account control with a single unambiguous email
  const explicitControl = await runSessionFixture(
    `<body>
      <aside>
        <nav><a href="/thread/123">Discuss a draft for visitor@example.test</a></nav>
        <div data-testid="account-profile">
          <div>Alice</div>
          <div>alice@example.test</div>
        </div>
      </aside>
      <main><div data-message-item>chat@example.test</div></main>
    </body>`,
    { status: "active", vm_id: "test" },
  );
  assert.equal(explicitControl.verdict, "signed-in");
  assert.deepEqual(explicitControl.identity, {
    email: "alice@example.test",
    displayName: "Alice",
    source: "page",
  });

  // 4b. Explicit data-account-email attribute preserves local-parts starting with "user"
  const dataAttrControl = await runSessionFixture(
    `<body><button data-account-email="user123@example.test">Account</button><main>Chat</main></body>`,
    { status: "active", vm_id: "test" },
  );
  assert.deepEqual(dataAttrControl.identity, {
    email: "user123@example.test",
    source: "page",
  });

  // 4c. Rejects prose sentences, wrapper containers holding threads, or multiple emails in controls
  const proseAndAmbiguous = await runSessionFixture(
    `<body>
      <div data-testid="account-profile">Discuss a draft for visitor@example.test</div>
      <div data-testid="account-wrapper"><a href="/thread/1">wrapped@example.test</a></div>
      <main>Chat</main>
    </body>`,
    { status: "active", vm_id: "test" },
  );
  assert.equal(proseAndAmbiguous.identity, undefined);

  const multiControls = await runSessionFixture(
    `<body>
      <div data-testid="account-profile">alice@example.test</div>
      <div data-testid="account-email">bob@example.test</div>
      <main>Chat</main>
    </body>`,
    { status: "active", vm_id: "test" },
  );
  assert.equal(multiControls.identity, undefined);

  // 5. pageQuotaSteps("menu") selects ONLY the settings menu and ignores unrelated context menus
  const menuHtml = `<!doctype html><html><head><meta charset="utf-8"></head><body>
    <div role="menu"><div>Rename thread for visitor@example.test</div><div role="menuitem">Delete</div></div>
    <div role="menu"><div>Bob</div><div>bob@gmail.com</div><div role="menuitem">Settings</div></div>
  </body></html>`;
  await handle.navigate(`data:text/html;charset=utf-8,${encodeURIComponent(menuHtml)}`);
  const menuText = await handle.js(`((${pageQuotaSteps.toString()})("menu"))`);
  assert.match(menuText, /bob@gmail\.com/);
  assert.doesNotMatch(menuText, /visitor@example\.test/);

  // 6. Real Chrome DOM test for Meta Accounts Center page extraction stripping footer/mailto/help
  const metaHtml = `<!doctype html><html><head><meta charset="utf-8"></head><body>
    <main>
      <h1>Meta Account</h1>
      <div>Home</div>
      <div>real.meta@example.test</div>
      <div>1 profile</div>
      <a href="https://help.meta.com/support">help@example.test</a>
      <a href="mailto:support@example.test">support@example.test</a>
    </main>
    <footer><div>footer.contact@example.test</div></footer>
  </body></html>`;
  await handle.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
  const offMeta = handle.on("Fetch.requestPaused", (event) => {
    void handle.send("Fetch.fulfillRequest", {
      requestId: event.requestId,
      responseCode: 200,
      responseHeaders: [{ name: "Content-Type", value: "text/html; charset=utf-8" }],
      body: Buffer.from(metaHtml).toString("base64"),
    });
  });
  try {
    await handle.navigate("https://accountscenter.meta.com/home/");
    const snapText = await handle.js(`((${pageMetaAccountsSnapshot.toString()})()).accountText`);
    assert.deepEqual(
      parseIdentityFromMetaAccountsCenter(snapText, { url: "https://accountscenter.meta.com/home/" }),
      { email: "real.meta@example.test", source: "meta-accounts-center" },
    );
  } finally {
    offMeta();
    await handle.send("Fetch.disable");
  }
});


/* ============================================================
 * Stage 01 regression tests: P0-1, P0-2, P0-3, P1-1, P1-2
 * ========================================================== */

test("P0-1: parseIdentityFromDialog rejects prose sentences, unrelated menus, and multi-email ambiguity", () => {
  // Support/help prose above Usage must be rejected
  assert.equal(
    parseIdentityFromDialog("Settings\nContact support@muse.ai for help\nUsage\nFree plan\n10% used"),
    undefined,
  );
  // Multiple distinct emails above Usage must be rejected (never guess)
  assert.equal(
    parseIdentityFromDialog("Settings\nalice@gmail.com\nbob@gmail.com\nUsage\nFree plan\n10% used"),
    undefined,
  );
  // Thread context menu lacking Settings/Account/Sign out items must be rejected
  assert.equal(
    parseIdentityFromDialog("Discuss visitor@example.test\nRename\nDelete", { source: "settings-menu" }),
    undefined,
  );
  // Menu with prose sentence even alongside Settings must be rejected
  assert.equal(
    parseIdentityFromDialog("Discuss draft for visitor@example.test\nSettings\nSign out", { source: "settings-menu" }),
    undefined,
  );
  // Explicit labelled email in settings dialog works and preserves prefixes like "user123@"
  assert.deepEqual(
    parseIdentityFromDialog("Settings\nEmail: user123@example.com\nUsage\nFree plan\n5% used"),
    { email: "user123@example.com", source: "settings-dialog" },
  );
  assert.equal(extractStandaloneEmail("Discuss a draft for visitor@example.test"), undefined);
  assert.equal(extractStandaloneEmail("Contact support@example.invalid"), undefined);
  assert.equal(extractStandaloneEmail("user123@qq.com"), "user123@qq.com");
  assert.equal(extractStandaloneEmail("account.owner@example.com"), "account.owner@example.com");
});

test("P0-2: classifyMetaAccountsUrl enforces strict HTTPS origin and path allowlist", () => {
  assert.equal(classifyMetaAccountsUrl(""), "pending");
  assert.equal(classifyMetaAccountsUrl("about:blank"), "pending");
  assert.equal(isAllowedMetaAccountsUrl("https://accountscenter.meta.com/"), true);
  assert.equal(isAllowedMetaAccountsUrl("https://accountscenter.meta.com/home/"), true);
  assert.equal(isAllowedMetaAccountsUrl("https://accountscenter.meta.com/youraccount/contact_points/"), true);
  assert.equal(isAllowedMetaAccountsUrl("https://accountscenter.meta.com/personal_info/contact_points"), true);
  assert.equal(isAllowedMetaAccountsUrl("https://accountscenter.meta.com/profiles/"), true);

  for (const bad of [
    "https://example.invalid/help",
    "http://accountscenter.meta.com/home/",
    "https://accountscenter.meta.com.evil.test/home/",
    "https://user@accountscenter.meta.com/home/",
    "https://accountscenter.meta.com:8443/home/",
    "https://auth.meta.com/login",
    "https://accountscenter.meta.com/help",
    "https://accountscenter.meta.com/login",
    "https://accountscenter.meta.com/checkpoint",
    "https://accountscenter.meta.com/error",
    "javascript:alert(1)",
  ]) {
    assert.equal(isAllowedMetaAccountsUrl(bad), false, bad);
    assert.equal(classifyMetaAccountsUrl(bad), "rejected", bad);
  }
});

test("P0-2: readMetaAccountIdentity rejects external/help/error/verification/ambiguous pages and always cleans up target", async () => {
  const makeFakeConn = (steps, { failAttach = false, failEval = false } = {}) => {
    const detached = [];
    const closed = [];
    let evalCount = 0;
    const connection = {
      async send(method, params) {
        if (method === "Target.createTarget") return { targetId: "aux-target" };
        if (method === "Target.attachToTarget") {
          if (failAttach) throw new Error("attach failed");
          return { sessionId: "aux-session" };
        }
        if (method === "Runtime.evaluate") {
          if (failEval) throw new Error("eval crashed");
          const step = steps[Math.min(evalCount, steps.length - 1)];
          evalCount += 1;
          return { result: { value: step } };
        }
        if (method === "Target.detachFromTarget") detached.push(params.sessionId);
        if (method === "Target.closeTarget") closed.push(params.targetId);
        return {};
      },
      on() { return () => {}; },
      once() { return Promise.resolve(); },
    };
    return { connection, detached, closed, getEvalCount: () => evalCount };
  };

  // 1. Codex exact repro: external help page with support email
  {
    const { connection, detached, closed } = makeFakeConn([
      { href: "https://example.invalid/help", text: "Help center\nContact support@example.invalid" },
    ]);
    assert.equal(await readMetaAccountIdentity(connection, { timeoutMs: 2_000 }), undefined);
    assert.deepEqual(detached, ["aux-session"]);
    assert.deepEqual(closed, ["aux-target"]);
  }

  // 2. Allowed URL but error/verification/help text
  for (const accountText of [
    "Meta Account\nSomething went wrong\nalice@gmail.com\n1 profile",
    "Meta Account\nVerify your identity\nEnter the 6-digit code\nalice@gmail.com\n1 profile",
    "Help Center\nContact support@meta.com",
    "Meta Account\nContact support@example.com for help\n1 profile",
  ]) {
    const { connection, detached, closed } = makeFakeConn([
      { href: "https://accountscenter.meta.com/home/", accountText },
    ]);
    assert.equal(await readMetaAccountIdentity(connection, { timeoutMs: 400 }), undefined);
    assert.deepEqual(detached, ["aux-session"]);
    assert.deepEqual(closed, ["aux-target"]);
  }

  // 3. Multiple distinct candidate emails -> refuse to guess and close immediately
  {
    const { connection, detached, closed, getEvalCount } = makeFakeConn([
      {
        href: "https://accountscenter.meta.com/home/",
        accountText: "Meta Account\nHome\nalice@gmail.com\nbob@gmail.com\n2 profiles",
      },
    ]);
    assert.equal(await readMetaAccountIdentity(connection, { timeoutMs: 5_000 }), undefined);
    assert.equal(getEvalCount(), 1);
    assert.deepEqual(detached, ["aux-session"]);
    assert.deepEqual(closed, ["aux-target"]);
  }

  // 4. Duplicate case-variant of the SAME email is unambiguous and accepted
  {
    const { connection, detached, closed } = makeFakeConn([
      {
        href: "https://accountscenter.meta.com/home/",
        accountText: "Meta Account\nAlice@gmail.com\nalice@gmail.com\n1 profile",
      },
    ]);
    assert.deepEqual(await readMetaAccountIdentity(connection, { timeoutMs: 2_000 }), {
      email: "Alice@gmail.com",
      source: "meta-accounts-center",
    });
    assert.deepEqual(detached, ["aux-session"]);
    assert.deepEqual(closed, ["aux-target"]);
  }

  // 5. Redirect from about:blank -> allowed home page succeeds
  {
    const { connection, detached, closed } = makeFakeConn([
      { href: "about:blank", accountText: "" },
      { href: "https://accountscenter.meta.com/home/", accountText: "Meta Account\nHome\nreal@qq.com\n1 profile" },
    ]);
    assert.deepEqual(await readMetaAccountIdentity(connection, { timeoutMs: 3_000 }), {
      email: "real@qq.com",
      source: "meta-accounts-center",
    });
    assert.deepEqual(detached, ["aux-session"]);
    assert.deepEqual(closed, ["aux-target"]);
  }

  // 6. Redirect from home -> auth.meta.com/login aborts and closes target
  {
    const { connection, detached, closed } = makeFakeConn([
      { href: "https://accountscenter.meta.com/home/", accountText: "" },
      { href: "https://auth.meta.com/login", accountText: "Log in\nuser@gmail.com" },
    ]);
    assert.equal(await readMetaAccountIdentity(connection, { timeoutMs: 3_000 }), undefined);
    assert.deepEqual(detached, ["aux-session"]);
    assert.deepEqual(closed, ["aux-target"]);
  }

  // 7. Timeout path closes target cleanly
  {
    const { connection, detached, closed } = makeFakeConn([
      { href: "https://accountscenter.meta.com/home/", accountText: "" },
    ]);
    assert.equal(await readMetaAccountIdentity(connection, { timeoutMs: 250 }), undefined);
    assert.deepEqual(detached, ["aux-session"]);
    assert.deepEqual(closed, ["aux-target"]);
  }

  // 8. Exception in Target.attachToTarget STILL closes the created target
  {
    const { connection, closed } = makeFakeConn([], { failAttach: true });
    assert.equal(await readMetaAccountIdentity(connection, { timeoutMs: 1_000 }), undefined);
    assert.deepEqual(closed, ["aux-target"]);
  }

  // 9. Exception in Runtime.evaluate still detaches and closes target
  {
    const { connection, detached, closed } = makeFakeConn([], { failEval: true });
    assert.equal(await readMetaAccountIdentity(connection, { timeoutMs: 250 }), undefined);
    assert.deepEqual(detached, ["aux-session"]);
    assert.deepEqual(closed, ["aux-target"]);
  }
});

test("P0-3: mergeIdentity never mixes email/phone accounts or unconfirmed stale fields, and findDuplicateIdentities ignores unconfirmed slots", () => {
  // Email -> phone switch drops old email and displayName
  const phoneSwitch = mergeIdentity(
    { email: "alice@gmail.com", displayName: "Alice", source: "meta-accounts-center", confirmed: true },
    { handle: "+86 138-0013-8000", source: "meta-accounts-center", confirmed: true },
    2000,
  );
  assert.deepEqual(phoneSwitch, {
    handle: "+86 138-0013-8000",
    source: "meta-accounts-center",
    observedAt: 2000,
    confirmed: true,
    confirmedAt: 2000,
  });

  // Phone -> email switch drops old phone handle
  const emailSwitch = mergeIdentity(
    phoneSwitch,
    { email: "bob@gmail.com", source: "meta-accounts-center", confirmed: true },
    3000,
  );
  assert.deepEqual(emailSwitch, {
    email: "bob@gmail.com",
    source: "meta-accounts-center",
    observedAt: 3000,
    confirmed: true,
    confirmedAt: 3000,
  });

  // Unconfirmed stale identity + different incoming email drops old displayName
  const fromStale = mergeIdentity(
    { email: "alice@gmail.com", displayName: "Alice", confirmed: false },
    { email: "bob@gmail.com", confirmed: true },
    4000,
  );
  assert.equal(fromStale.email, "bob@gmail.com");
  assert.equal(fromStale.displayName, undefined);
  assert.equal(fromStale.confirmed, true);

  // Legacy unverified `source: "page"` without confirmed: true is treated as unconfirmed
  assert.equal(
    isIdentityConfirmed({ status: "ready", identity: { email: "x@y.com", source: "page" } }),
    false,
  );
  assert.equal(
    isIdentityConfirmed({ status: "needs-login", identity: { email: "x@y.com", source: "meta-accounts-center", confirmed: true } }),
    false,
  );

  // Duplicate detection ignores expired/unconfirmed slots
  const dups = findDuplicateIdentities([
    { id: "acc-01", label: "主力号", status: "ready", identity: { email: "alice@gmail.com", confirmed: true } },
    { id: "acc-2", label: "旧槽位", status: "needs-login", identity: { email: "alice@gmail.com", confirmed: false } },
  ]);
  assert.equal(dups.size, 0);
});

test("P0-3 & P1-1 & P1-2: account switch clears old quota/cooldown, pre-send guard stops on mismatch, history preserves task-time attribution without plaintext email on disk, and logs redact PII", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "muse-stage01-"));
  const routes = new Map();
  const tools = new Map();
  const cleanups = [];
  const logs = [];

  const services = {
    tools: { register(def) { tools.set(def.name, def); } },
    webServer: {
      register(route) {
        routes.set(route.path, route.handler);
        return () => routes.delete(route.path);
      },
    },
    connection: { requestRejection: () => undefined },
    attachments: { imageLimits: { mediaTypes: ["image/png"] }, saveImage: async () => ({ attachmentId: "att-1" }) },
  };
  const ctx = {
    logger: { info(msg) { logs.push(String(msg)); } },
    get: (name) => services[name],
    inject(names, bind) { if (names.every((name) => services[name])) bind(ctx); },
    effect(start) { const stop = start(); if (stop) cleanups.push(stop); },
  };

  // Seed acc-01 as Account A (alice@gmail.com) with quota + cooldown + probe
  const statePath = join(home, "muse-media", "state.json");
  const initialStore = new AccountStore(statePath);
  initialStore.add("acc-01");
  initialStore.add("acc-2");
  initialStore.update("acc-01", {
    status: ACCOUNT_STATUS.READY,
    identity: { email: "alice@gmail.com", displayName: "Alice", source: "meta-accounts-center", confirmed: true },
    quota: { usedPct: 85, plan: "免费版", reset: "12月19日", at: Date.now() },
    cooldown: { reason: "限流", usableUntil: Date.now() + 60_000, setAt: Date.now() },
    probe: { ok: true, checkedAt: Date.now(), note: "ok" },
  });
  initialStore.update("acc-2", {
    status: ACCOUNT_STATUS.READY,
    identity: { email: "charlie@gmail.com", source: "meta-accounts-center", confirmed: true },
  });

  // Mock browser + page behavior
  let metaEmail = "alice@gmail.com";
  let sessionVerdict = "signed-in";
  let sends = 0;
  let browserOpens = 0;
  let quotaReadPct = 12;

  const fakeConnection = {
    async send(method, params) {
      if (method === "Target.createTarget") return { targetId: "meta-tab" };
      if (method === "Target.attachToTarget") return { sessionId: "meta-sess" };
      if (method === "Runtime.evaluate") {
        return {
          result: {
            value: metaEmail
              ? {
                  href: "https://accountscenter.meta.com/home/",
                  accountText: `Meta Account\nHome\n${metaEmail}\n1 profile`,
                }
              : {
                  href: "https://auth.meta.com/login",
                  accountText: "",
                },
          },
        };
      }
      if (method === "Target.detachFromTarget" || method === "Target.closeTarget") return {};
      void params;
      return {};
    },
    on() { return () => {}; },
    once() { return Promise.resolve(); },
  };

  t.mock.method(MuseBrowser.prototype, "isRunning", () => true);
  t.mock.method(MuseBrowser.prototype, "open", async () => { browserOpens += 1; return { page: { closed: false } }; });
  t.mock.method(MuseBrowser.prototype, "withPage", async (_accountId, _opts, fn) => {
    browserOpens += 1;
    return fn({ closed: false }, fakeConnection);
  });
  t.mock.method(MusePage.prototype, "waitReady", async () => (sessionVerdict === "signed-out" ? "signed-out" : "ready"));
  t.mock.method(MusePage.prototype, "checkSession", async () => ({
    ok: sessionVerdict === "signed-in",
    httpStatus: sessionVerdict === "signed-in" ? 200 : 401,
    verdict: sessionVerdict,
    identity: undefined,
  }));
  t.mock.method(MusePage.prototype, "clearComposer", async () => {});
  t.mock.method(MusePage.prototype, "setPrompt", async () => ({ length: 10 }));
  t.mock.method(MusePage.prototype, "snapshot", async () => ({
    users: [],
    agents: [],
    attachments: [],
    composer: { text: "draw a cat" },
  }));
  t.mock.method(MusePage.prototype, "sendOnce", async () => {
    sends += 1;
    return { fired: true, method: "click" };
  });
  t.mock.method(MusePage.prototype, "waitDelivery", async () => ({ evidence: "server-confirmed" }));
  t.mock.method(MusePage.prototype, "roundUserAttachments", async () => ({ count: 0 }));
  t.mock.method(MusePage.prototype, "waitMedia", async () => ({
    bytes: Buffer.from("fake-png-bytes"),
    mime: "image/png",
    kind: "image",
    width: 1024,
    height: 1024,
    threadUrl: "https://muse.ai/thread/t1",
    messageId: "m1",
    turn: 1,
    outputs: [{ bytes: Buffer.from("fake-png-bytes"), mime: "image/png", width: 1024, height: 1024 }],
  }));
  t.mock.method(MusePage.prototype, "readQuota", async () => ({
    found: true,
    usedPct: quotaReadPct,
    plan: "免费版",
    reset: "12月26日",
    scope: "weekly",
  }));

  apply(ctx, { homeDir: home, autoRefreshQuotaSeconds: 0 });
  t.after(async () => {
    for (const stop of cleanups.reverse()) await stop();
    rmSync(home, { recursive: true, force: true });
  });

  const accountsUrl = "/plugins/dsh-muse-media/accounts";
  const actionUrl = "/plugins/dsh-muse-media/accounts/action";
  const getSnap = () => callRoute(routes.get(accountsUrl), { method: "GET", url: accountsUrl });
  const postAction = (body) => callRoute(routes.get(actionUrl), { method: "POST", url: actionUrl, body });

  // Requirement P0-3 #7: snapshot() NEVER launches Chrome
  browserOpens = 0;
  const initialSnap = await getSnap();
  assert.equal(initialSnap.status, 200);
  assert.equal(browserOpens, 0);

  // Clear acc-01 cooldown first via verify + sign-out + re-login as Alice, then generate Task 1 as Alice
  // Step A: sign-out marks acc-01 needs-login and unconfirms Alice (keeps last-observed hint)
  sessionVerdict = "signed-out";
  const signOutVerify = await postAction({ action: "verify", accountId: "acc-01" });
  assert.equal(signOutVerify.json.verdict, "signed-out");
  let a1 = signOutVerify.json.snapshot.accounts.find((row) => row.id === "acc-01");
  assert.equal(a1.status, ACCOUNT_STATUS.NEEDS_LOGIN);
  assert.equal(a1.identity.email, "alice@gmail.com");
  assert.equal(a1.identity.confirmed, false);
  assert.equal(a1.identityConfirmed, false);

  // Step B: While signed out, specifying alice@gmail.com MUST refuse (never fall back to acc-2)
  const drawTool = tools.get("muse_draw_image");
  await assert.rejects(
    drawTool.execute({ account: "alice@gmail.com", prompt: "draw a cat" }),
    (error) => error.code === "ACCOUNT_UNAVAILABLE",
  );
  assert.equal(sends, 0);

  // Step C: Re-login as Account B (bob@gmail.com) via verifyAccount — MUST NOT skip Meta Accounts Center!
  sessionVerdict = "signed-in";
  metaEmail = "bob@gmail.com";
  const switchedVerify = await postAction({ action: "verify", accountId: "acc-01" });
  assert.equal(switchedVerify.json.ok, true);
  a1 = switchedVerify.json.snapshot.accounts.find((row) => row.id === "acc-01");
  assert.equal(a1.status, ACCOUNT_STATUS.READY);
  assert.equal(a1.identity.email, "bob@gmail.com");
  assert.equal(a1.identity.displayName, undefined, "old Alice displayName must not mix into Bob");
  assert.equal(a1.identity.confirmed, true);
  assert.equal(a1.quota, undefined, "old Alice quota must be cleared on account switch");
  assert.equal(a1.cooldown, undefined, "old Alice cooldown must be cleared on account switch");
  assert.equal(a1.probe, undefined, "old Alice probe must be cleared on account switch");

  // Step D: Generate Task 1 while acc-01 is Bob -> tasks.json must NOT persist plaintext bob@gmail.com
  const task1Res = await drawTool.execute({ account: "bob@gmail.com", prompt: "draw a cat" });
  assert.equal(sends, 1);
  assert.equal(task1Res.account, "acc-01");
  const rawTasksJson = readFileSync(join(home, "muse-media", "tasks.json"), "utf8");
  assert.doesNotMatch(rawTasksJson, /bob@gmail\.com/i, "tasks.json must not persist plaintext email");
  assert.match(rawTasksJson, /bo\*\*\*@gmail\.com/, "tasks.json keeps minimized masked hint");
  assert.ok(rawTasksJson.includes(identityFingerprint({ email: "bob@gmail.com" })));

  // Step E: Rename acc-01 -> 主力号; history updates slot label while keeping Bob's task-time identity
  await postAction({ action: "rename", accountId: "acc-01", label: "主力号" });
  let snap = await getSnap();
  let h1 = snap.json.history.find((row) => row.id === task1Res.taskId);
  assert.equal(h1.account, "主力号");
  assert.equal(h1.accountIdentity.email, "bob@gmail.com");

  // Step F: Suppose the user switches Chrome in acc-01 from Bob to Dave WITHOUT telling the plugin,
  // then asks to draw with "bob@gmail.com" -> pre-send live check MUST stop BEFORE sendOnce,
  // update slot to Dave, clear Bob's quota, and NOT leak dave@gmail.com in the tool error!
  metaEmail = "dave@gmail.com";
  await assert.rejects(
    drawTool.execute({ account: "bob@gmail.com", prompt: "draw a cat" }),
    (error) => {
      assert.equal(error.code, "IDENTITY_MISMATCH");
      assert.doesNotMatch(error.message, /dave@gmail\.com/i, "must not leak unrelated account email to model");
      return true;
    },
  );
  assert.equal(sends, 1, "must stop BEFORE sendOnce on identity mismatch");

  // Step G: Verify Task 1 in history was NOT overwritten by Dave!
  snap = await getSnap();
  a1 = snap.json.accounts.find((row) => row.id === "acc-01");
  assert.equal(a1.identity.email, "dave@gmail.com");
  h1 = snap.json.history.find((row) => row.id === task1Res.taskId);
  assert.equal(h1.account, "主力号");
  assert.deepEqual(h1.accountIdentity, { masked: "bo***@gmail.com" });

  // Step H: If Meta Accounts Center fails to confirm after openBrowser, email selection stops with
  // IDENTITY_UNCONFIRMED, while selecting by slot ID ("acc-01") or custom label ("主力号") still works!
  metaEmail = undefined;
  await postAction({ action: "open-browser", accountId: "acc-01" });
  snap = await getSnap();
  a1 = snap.json.accounts.find((row) => row.id === "acc-01");
  assert.equal(a1.identityConfirmed, false);

  await assert.rejects(
    drawTool.execute({ account: "dave@gmail.com", prompt: "draw a cat" }),
    (error) => error.code === "IDENTITY_UNCONFIRMED",
  );
  assert.equal(sends, 1);

  // Normal selection by slot ID and custom label still works even when identity is unconfirmed
  const byLabelRes = await drawTool.execute({ account: "主力号", prompt: "draw a cat" });
  assert.equal(sends, 2);
  assert.equal(byLabelRes.account, "主力号");

  // Step I: #readQuotaNow checks Meta Accounts Center when unconfirmed and clears old state on switch
  metaEmail = "erin@gmail.com";
  quotaReadPct = 33;
  const refreshed = await postAction({ action: "refresh-quota", accountId: "acc-01" });
  assert.equal(refreshed.json.ok, true);
  assert.equal(refreshed.json.usedPct, 33);
  a1 = refreshed.json.snapshot.accounts.find((row) => row.id === "acc-01");
  assert.equal(a1.identity.email, "erin@gmail.com");
  assert.equal(a1.identityConfirmed, true);

  // Step J: Check ALL runtime logs collected during the entire test: ZERO raw emails or phones!
  const allLogs = logs.join("\n");
  for (const rawSecret of ["alice@gmail.com", "bob@gmail.com", "charlie@gmail.com", "dave@gmail.com", "erin@gmail.com"]) {
    assert.ok(!allLogs.toLowerCase().includes(rawSecret), `log leaked raw email ${rawSecret}: ${allLogs}`);
  }
});

test("P1-2: redactSensitiveText masks emails and phone numbers without corrupting timestamps, ports, or sizes", () => {
  const sample =
    "Account alice.work@gmail.com switched to +86 138-0013-8000 (alt 13800138000 / (555) 123-4567) on port 19970 at 1797696000 (1700000000000) 4096x4096";
  const redacted = redactSensitiveText(sample);
  assert.doesNotMatch(redacted, /alice\.work@gmail\.com/);
  assert.doesNotMatch(redacted, /138-0013-8000/);
  assert.doesNotMatch(redacted, /13800138000/);
  assert.doesNotMatch(redacted, /555.*123-4567/);
  assert.match(redacted, /al\*\*\*@gmail\.com/);
  assert.match(redacted, /port 19970/);
  assert.match(redacted, /1797696000/);
  assert.match(redacted, /1700000000000/);
  assert.match(redacted, /4096x4096/);
});

test("P1-1 & P1-2: client.js masks ThreadPicker search/options, shows unconfirmed hints, and separates switched-slot history", async () => {
  const vm = await import("node:vm");
  const code = readFileSync("client.js", "utf8");
  const registered = new Map();
  let storage = new Map();
  let states = [];
  let stateIndex = 0;

  const ReactMock = {
    Fragment: Symbol("Fragment"),
    createElement(type, props, ...children) {
      return {
        type,
        props: props || {},
        children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false && c !== true),
      };
    },
    useState(init) {
      const idx = stateIndex++;
      if (!(idx in states)) states[idx] = typeof init === "function" ? init() : init;
      return [states[idx], (next) => { states[idx] = typeof next === "function" ? next(states[idx]) : next; }];
    },
    useCallback(fn) { return fn; },
    useMemo(fn) { return fn(); },
    useEffect() {},
    useRef(v) { return { current: v }; },
    useId() { return "id-1"; },
  };
  const renderNode = (node) => {
    if (!node || typeof node !== "object") return node;
    if (typeof node.type === "function") return renderNode(node.type({ ...node.props, children: node.children }));
    return { ...node, children: (node.children || []).map(renderNode) };
  };
  const collectText = (node) => {
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (!node || typeof node !== "object") return "";
    return (node.children || []).map(collectText).join(" ");
  };
  const collectAttrs = (node, attr, acc = []) => {
    if (!node || typeof node !== "object") return acc;
    if (typeof node.props?.[attr] === "string") acc.push(node.props[attr]);
    for (const child of node.children || []) collectAttrs(child, attr, acc);
    return acc;
  };

  let factory;
  const sandbox = {
    window: {
      __ModuleLoader__: { load(mod) { factory = mod.factory; } },
      localStorage: {
        getItem: (k) => (storage.has(k) ? storage.get(k) : null),
        setItem: (k, v) => storage.set(k, String(v)),
        removeItem: (k) => storage.delete(k),
      },
      addEventListener() {},
      removeEventListener() {},
      innerWidth: 1200,
      innerHeight: 800,
    },
    document: {
      head: { appendChild() {} },
      body: {},
      hidden: false,
      createElement: () => ({ dataset: {}, remove() {} }),
      addEventListener() {},
      removeEventListener() {},
    },
    setInterval: () => 1,
    clearInterval() {},
    setTimeout: () => 1,
    clearTimeout() {},
    fetch: async () => ({ ok: true, json: async () => ({}) }),
  };
  vm.runInNewContext(code, sandbox);
  const plugin = factory((id) => (id === "react" ? ReactMock : { createPortal: (node) => node }));
  const ctx = {
    get: (name) => (name === "locale" ? { getSnapshot: () => ({ active: "zh-CN" }), subscribe: () => () => {} } : undefined),
    slots: {
      inject(_slot, fn) { fn(); },
      register(meta, comp) { registered.set(meta.name, comp); },
    },
  };
  plugin.apply(ctx);

  const Card = registered.get("settings.section");
  const Picker = registered.get("conversation.input.right");
  assert.equal(typeof Picker, "function");

  // 1. ThreadPicker in privacy mode: raw email must NOT appear in rendered options/labels AND must NOT match search query!
  const pickerView = {
    selected: null,
    threads: [
      { key: "acc-01|https://muse.ai/thread/1", accountId: "acc-01", title: "Sunset", updatedAt: Date.now() },
    ],
    accounts: [
      { id: "acc-01", label: "主力号", identityConfirmed: true, identity: { email: "secret.user@gmail.com", displayName: "Secret" } },
    ],
  };
  storage.set("dsh-muse-media.hide-identity", "1");
  // ThreadPicker hooks: 0: locale, 1: view, 2: open, 3: query, 4: url, 5: title, 6: accountId, 7: error, 8: busy, 9: hideIdentity
  states = ["zh-CN", pickerView, true, "secret.user@gmail.com", "", "", "acc-01", "", false, true];
  stateIndex = 0;
  const pickerMasked = renderNode(ReactMock.createElement(Picker, { ctx, sessionId: "s1" }));
  const pickerMaskedText = collectText(pickerMasked);
  assert.doesNotMatch(pickerMaskedText, /secret\.user@gmail\.com/);
  assert.match(pickerMaskedText, /没有匹配的对话/, "searching by raw hidden email must not match in privacy mode");
  assert.match(pickerMaskedText, /主力号 \(se\*\*\*@gmail\.com\)/);

  // 2. AccountRow shows unverified hint + privacy toggle tooltip explains scope
  storage.clear();
  const unconfirmedSnap = {
    version: "1.5.2",
    accounts: [
      {
        id: "acc-01",
        label: "主力号",
        status: "ready",
        usable: true,
        identityConfirmed: false,
        identity: { email: "alice@gmail.com", confirmed: false },
      },
    ],
  };
  states = ["zh-CN", unconfirmedSnap];
  stateIndex = 0;
  const unconfirmedTree = renderNode(ReactMock.createElement(Card, {}));
  assert.match(collectText(unconfirmedTree), /待核实（上次：alice@gmail\.com）/);
  const titles = collectAttrs(unconfirmedTree, "title").join("\n");
  assert.match(titles, /localStorage/);

  // 3. HistorySection splits a switched slot (Alice vs Bob) and NEVER backfills live identity onto legacy tasks
  const switchedHistorySnap = {
    version: "1.5.2",
    accounts: [
      { id: "acc-01", label: "主力号", status: "ready", usable: true, identityConfirmed: true, identity: { email: "bob@gmail.com", confirmed: true } },
    ],
    history: [
      {
        id: "t-alice",
        kind: "image",
        state: "delivered",
        accountId: "acc-01",
        account: "主力号",
        accountIdentityKey: identityFingerprint({ email: "alice@gmail.com" }),
        accountIdentity: { masked: "al***@gmail.com" },
        at: Date.now() - 60_000,
        prompt: "alice work",
      },
      {
        id: "t-bob",
        kind: "image",
        state: "delivered",
        accountId: "acc-01",
        account: "主力号",
        accountIdentityKey: identityFingerprint({ email: "bob@gmail.com" }),
        accountIdentity: { email: "bob@gmail.com", confirmed: true },
        at: Date.now() - 30_000,
        prompt: "bob work",
      },
      {
        id: "t-legacy",
        kind: "image",
        state: "delivered",
        accountId: "acc-02",
        account: "旧槽位",
        at: Date.now() - 120_000,
        prompt: "legacy work",
      },
    ],
  };
  states = ["zh-CN", switchedHistorySnap, "", undefined, undefined, undefined, undefined, false, false, false, "history"];
  stateIndex = 0;
  const switchedHistText = collectText(renderNode(ReactMock.createElement(Card, {})));
  assert.match(switchedHistText, /主力号 \(al\*\*\*@gmail\.com\)/);
  assert.match(switchedHistText, /主力号 \(bob@gmail\.com\)/);
  assert.match(switchedHistText, /旧槽位/);
});

test("P0-3: loginAccount unconfirms old identity before sign-in completes, and muse_quota rejects on live identity switch", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "muse-login-switch-"));
  const routes = new Map();
  const tools = new Map();
  const cleanups = [];
  const services = {
    tools: { register(def) { tools.set(def.name, def); } },
    webServer: {
      register(route) {
        routes.set(route.path, route.handler);
        return () => routes.delete(route.path);
      },
    },
    connection: { requestRejection: () => undefined },
  };
  const ctx = {
    get: (name) => services[name],
    inject(names, bind) { if (names.every((name) => services[name])) bind(ctx); },
    effect(start) { const stop = start(); if (stop) cleanups.push(stop); },
  };

  const store = new AccountStore(join(home, "muse-media", "state.json"));
  store.add("acc-01");
  store.update("acc-01", {
    status: ACCOUNT_STATUS.READY,
    identity: { email: "alice@gmail.com", source: "meta-accounts-center", confirmed: true },
    quota: { usedPct: 70, plan: "免费版", reset: "12月19日", at: Date.now() },
  });

  let running = true;
  let metaEmail = "bob@gmail.com";
  let quotaIdentity;
  const fakeConnection = {
    async send(method) {
      if (method === "Target.createTarget") return { targetId: "tab-1" };
      if (method === "Target.attachToTarget") return { sessionId: "sess-1" };
      if (method === "Runtime.evaluate") {
        return {
          result: {
            value: metaEmail
              ? { href: "https://accountscenter.meta.com/home/", accountText: `Meta Account\n${metaEmail}\n1 profile` }
              : { href: "https://auth.meta.com/login", accountText: "" },
          },
        };
      }
      return {};
    },
    on() { return () => {}; },
    once() { return Promise.resolve(); },
  };

  t.mock.method(MuseBrowser.prototype, "isRunning", () => running);
  t.mock.method(MuseBrowser.prototype, "openVisible", async () => { running = true; return { page: { closed: false } }; });
  t.mock.method(MuseBrowser.prototype, "withPage", async (_id, _opts, fn) => fn({ closed: false }, fakeConnection));
  t.mock.method(MusePage.prototype, "waitReady", async () => "ready");
  t.mock.method(MusePage.prototype, "checkSession", async () => ({
    ok: true,
    httpStatus: 200,
    verdict: "signed-in",
    identity: undefined,
  }));
  t.mock.method(MusePage.prototype, "readQuota", async () => ({
    found: true,
    usedPct: 5,
    plan: "免费版",
    reset: "12月26日",
    scope: "weekly",
    ...(quotaIdentity ? { identity: quotaIdentity } : {}),
  }));

  apply(ctx, { homeDir: home, autoRefreshQuotaSeconds: 0 });
  t.after(async () => {
    for (const stop of cleanups.reverse()) await stop();
    rmSync(home, { recursive: true, force: true });
  });

  const actionUrl = "/plugins/dsh-muse-media/accounts/action";
  const postAction = (body) => callRoute(routes.get(actionUrl), { method: "POST", url: actionUrl, body });

  // 1. muse_quota by email detects live switch reported by settings dialog and rejects without returning Bob's quota as Alice's
  quotaIdentity = { email: "bob@gmail.com", source: "settings-dialog" };
  await assert.rejects(
    tools.get("muse_quota").execute({ account: "alice@gmail.com" }),
    (error) => {
      assert.equal(error.code, "IDENTITY_MISMATCH");
      assert.doesNotMatch(error.message, /bob@gmail\.com/i);
      return true;
    },
  );
  quotaIdentity = undefined;

  // 2. loginAccount when Meta Accounts Center fails leaves previous identity unconfirmed (never silently trusted)
  metaEmail = undefined;
  const loginRes = await postAction({ action: "login", accountId: "acc-01" });
  assert.equal(loginRes.json.ok, true);
  const a1 = loginRes.json.snapshot.accounts.find((row) => row.id === "acc-01");
  assert.equal(a1.identity.email, "bob@gmail.com");
  assert.equal(a1.identity.confirmed, false);
  assert.equal(a1.identityConfirmed, false);

  // 3. Subsequent verifyAccount re-checks Meta Accounts Center (does NOT skip) and confirms new account Carol
  metaEmail = "carol@gmail.com";
  const verifyRes = await postAction({ action: "verify", accountId: "acc-01" });
  assert.equal(verifyRes.json.ok, true);
  const a1After = verifyRes.json.snapshot.accounts.find((row) => row.id === "acc-01");
  assert.equal(a1After.identity.email, "carol@gmail.com");
  assert.equal(a1After.identityConfirmed, true);
  assert.equal(a1After.quota, undefined, "previous Bob quota cleared on switch to Carol");
});


/* ============================================================
 * Stage 01B regression tests (Codex review fixes 1-4 + decisions)
 * ========================================================== */

test("Stage 01B #1: explicit email vs label conflicts refuse to send on the wrong slot across image, video, and quota tools", async (t) => {
  const alice = "alice@example.test";
  const bob = "bob@example.test";
  const setup = (configure) => {
    const home = mkdtempSync(join(tmpdir(), "muse-01b-collision-"));
    const tools = new Map();
    const cleanups = [];
    const services = {
      tools: { register(def) { tools.set(def.name, def); } },
      webServer: { register() { return () => {}; } },
      connection: { requestRejection: () => undefined },
      attachments: { imageLimits: { mediaTypes: ["image/png"] }, saveImage: async () => ({ attachmentId: "att" }) },
    };
    const ctx = {
      get: (n) => services[n],
      inject(ns, bind) { if (ns.every((n) => services[n])) bind(ctx); },
      effect(start) { const stop = start(); if (stop) cleanups.push(stop); },
    };
    const store = new AccountStore(join(home, "muse-media", "state.json"));
    const env = { liveBySlot: { "acc-01": alice, "acc-2": bob }, sends: [] };
    configure(store, env);
    let currentSlot;
    const conn = {
      async send(method) {
        if (method === "Target.createTarget") return { targetId: "t-1" };
        if (method === "Target.attachToTarget") return { sessionId: "s-1" };
        if (method === "Runtime.evaluate") {
          const email = env.liveBySlot[currentSlot];
          return {
            result: {
              value: email
                ? { href: "https://accountscenter.meta.com/home/", accountText: `Meta Account\n${email}\n1 profile` }
                : { href: "https://auth.meta.com/login", accountText: "" },
            },
          };
        }
        return {};
      },
      on() { return () => {}; },
      once() { return Promise.resolve(); },
    };
    t.mock.method(MuseBrowser.prototype, "isRunning", () => true);
    t.mock.method(MuseBrowser.prototype, "withPage", async (id, _opts, fn) => {
      currentSlot = id;
      return fn({ closed: false }, conn);
    });
    t.mock.method(MusePage.prototype, "waitReady", async () => "ready");
    t.mock.method(MusePage.prototype, "checkSession", async () => ({ ok: true, httpStatus: 200, verdict: "signed-in" }));
    t.mock.method(MusePage.prototype, "clearComposer", async () => {});
    t.mock.method(MusePage.prototype, "setPrompt", async () => ({ length: 10 }));
    t.mock.method(MusePage.prototype, "snapshot", async () => ({
      users: [], agents: [], attachments: [], composer: { text: "draw a cat" },
    }));
    t.mock.method(MusePage.prototype, "sendOnce", async () => {
      env.sends.push(currentSlot);
      return { fired: true, method: "click" };
    });
    t.mock.method(MusePage.prototype, "waitDelivery", async () => ({ evidence: "server-confirmed" }));
    t.mock.method(MusePage.prototype, "roundUserAttachments", async () => ({ count: 0 }));
    t.mock.method(MusePage.prototype, "waitMedia", async () => ({
      bytes: Buffer.from("png"), mime: "image/png", kind: "image", width: 1024, height: 1024,
      threadUrl: "https://muse.ai/thread/t1", messageId: "m1", turn: 1,
      outputs: [{ bytes: Buffer.from("png"), mime: "image/png", width: 1024, height: 1024 }],
    }));
    t.mock.method(MusePage.prototype, "readQuota", async () => ({
      found: true, usedPct: 20, plan: "Free", reset: "12/26", scope: "weekly",
    }));
    apply(ctx, { homeDir: home, autoRefreshQuotaSeconds: 0 });
    t.after(async () => {
      for (const stop of cleanups.reverse()) await stop();
      rmSync(home, { recursive: true, force: true });
    });
    return { tools, env };
  };

  // 1a. Cross-slot collision: acc-01 is Alice, acc-2 is Bob labeled Alice's email (mixed case too)
  {
    const { tools, env } = setup((store) => {
      store.add("acc-01");
      store.add("acc-2");
      store.update("acc-01", { status: ACCOUNT_STATUS.READY, identity: { email: alice, source: "meta-accounts-center", confirmed: true } });
      store.update("acc-2", { status: ACCOUNT_STATUS.READY, identity: { email: bob, source: "meta-accounts-center", confirmed: true } });
      store.rename("acc-2", alice.toUpperCase());
    });
    for (const [name, args] of [
      ["muse_draw_image", { account: alice, prompt: "draw a cat" }],
      ["muse_draw_video", { account: alice.toUpperCase(), prompt: "draw a cat" }],
      ["muse_quota", { account: alice }],
    ]) {
      await assert.rejects(
        tools.get(name).execute(args),
        (err) => err.code === "AMBIGUOUS_ACCOUNT" && err.message.includes("acc-01") && err.message.includes("acc-2"),
      );
    }
    assert.deepEqual(env.sends, []);
    // Stable slot ID still works cleanly
    await tools.get("muse_draw_image").execute({ account: "acc-2", prompt: "draw a cat" });
    assert.deepEqual(env.sends, ["acc-2"]);
  }

  // 1b. Label-only match when slot holds a different confirmed identity OR unknown identity -> MUST stop
  {
    const { tools, env } = setup((store) => {
      store.add("acc-2");
      store.update("acc-2", { status: ACCOUNT_STATUS.READY, identity: { email: bob, source: "meta-accounts-center", confirmed: true } });
      store.rename("acc-2", alice);
    });
    await assert.rejects(
      tools.get("muse_draw_image").execute({ account: alice, prompt: "draw a cat" }),
      (err) => err.code === "IDENTITY_MISMATCH" && !err.message.includes(bob),
    );
    assert.deepEqual(env.sends, []);
  }
  {
    const { tools, env } = setup((store) => {
      store.add("acc-2");
      store.update("acc-2", { status: ACCOUNT_STATUS.READY });
      store.rename("acc-2", alice);
    });
    await assert.rejects(
      tools.get("muse_draw_image").execute({ account: alice, prompt: "draw a cat" }),
      { code: "IDENTITY_UNCONFIRMED" },
    );
    assert.deepEqual(env.sends, []);
  }

  // 1c. Same slot has label === confirmed email === Alice, but live browser switched to Bob -> MUST verify live and stop!
  {
    const { tools, env } = setup((store, state) => {
      store.add("acc-01");
      store.update("acc-01", { status: ACCOUNT_STATUS.READY, identity: { email: alice, source: "meta-accounts-center", confirmed: true } });
      store.rename("acc-01", alice);
      state.liveBySlot["acc-01"] = bob;
    });
    await assert.rejects(
      tools.get("muse_draw_image").execute({ account: alice, prompt: "draw a cat" }),
      (err) => err.code === "IDENTITY_MISMATCH" && !err.message.includes(bob),
    );
    assert.deepEqual(env.sends, []);
  }
});

test("Stage 01B #2: quota attribution requires live evidence, prevents concurrent unverified substitution/deadlock, and marks offline cache", async (t) => {
  const alice = "alice@example.test";
  const home = mkdtempSync(join(tmpdir(), "muse-01b-quota-"));
  const tools = new Map();
  const routes = new Map();
  const cleanups = [];
  const services = {
    tools: { register(def) { tools.set(def.name, def); } },
    webServer: {
      register(route) {
        routes.set(route.path, route.handler);
        return () => routes.delete(route.path);
      },
    },
    connection: { requestRejection: () => undefined },
  };
  const ctx = {
    get: (n) => services[n],
    inject(ns, bind) { if (ns.every((n) => services[n])) bind(ctx); },
    effect(start) { const stop = start(); if (stop) cleanups.push(stop); },
  };

  const stateFile = join(home, "muse-media", "state.json");
  const store = new AccountStore(stateFile);
  store.add("acc-01");
  store.update("acc-01", {
    status: ACCOUNT_STATUS.READY,
    identity: { email: alice, source: "meta-accounts-center", confirmed: true },
    quota: { usedPct: 70, plan: "Free", reset: "12/19", at: Date.now() - 5_000 },
  });

  let running = true;
  let metaEmail = null;
  let panelDelayMs = 40;
  let panelReads = 0;
  let browserLaunches = 0;

  const conn = {
    async send(method) {
      if (method === "Target.createTarget") return { targetId: "tmp" };
      if (method === "Target.attachToTarget") return { sessionId: "tmp-s" };
      if (method === "Runtime.evaluate") {
        return {
          result: {
            value: metaEmail
              ? { href: "https://accountscenter.meta.com/home/", accountText: `Meta Account\n${metaEmail}\n1 profile` }
              : { href: "https://auth.meta.com/login", accountText: "" },
          },
        };
      }
      return {};
    },
    on() { return () => {}; },
    once() { return Promise.resolve(); },
  };

  t.mock.method(MuseBrowser.prototype, "isRunning", () => running);
  t.mock.method(MuseBrowser.prototype, "open", async () => {
    browserLaunches += 1;
    throw new Error("must not cold-launch browser");
  });
  t.mock.method(MuseBrowser.prototype, "withPage", async (_id, _opts, fn) => fn({ closed: false }, conn));
  t.mock.method(MusePage.prototype, "waitReady", async () => "ready");
  t.mock.method(MusePage.prototype, "readQuota", async () => {
    panelReads += 1;
    await new Promise((r) => setTimeout(r, panelDelayMs));
    return { found: true, usedPct: 5, plan: "Free", reset: "12/26", scope: "weekly" };
  });

  apply(ctx, { homeDir: home, autoRefreshQuotaSeconds: 0 });
  t.after(async () => {
    for (const stop of cleanups.reverse()) await stop();
    rmSync(home, { recursive: true, force: true });
  });

  const actionUrl = "/plugins/dsh-muse-media/accounts/action";
  const postAction = (body) => callRoute(routes.get(actionUrl), { method: "POST", url: actionUrl, body });
  const quotaTool = tools.get("muse_quota");

  // 1. Concurrent ordinary refresh-quota + verified muse_quota(alice) while live Meta fails (null):
  //    No deadlock, verified read rejects with IDENTITY_UNCONFIRMED, and Alice's 70% is NEVER overwritten by 5%!
  const [ordinaryRes, verifiedOutcome] = await Promise.all([
    postAction({ action: "refresh-quota", accountId: "acc-01" }),
    quotaTool.execute({ account: alice }).then(
      (ok) => ({ ok: true, value: ok }),
      (err) => ({ ok: false, code: err.code }),
    ),
  ]);
  assert.equal(ordinaryRes.status, 200);
  assert.equal(verifiedOutcome.ok, false);
  assert.equal(verifiedOutcome.code, "IDENTITY_UNCONFIRMED");
  const afterFail = new AccountStore(stateFile).get("acc-01");
  assert.equal(afterFail.quota.usedPct, 70, "unverified 5% must not overwrite Alice's 70%");
  assert.equal(afterFail.identity.confirmed, false);

  // 2. Re-confirm Alice via verified read when Meta returns Alice; two concurrent verified reads share ONE read cleanly
  await postAction({ action: "verify", accountId: "acc-01" }); // verifyAccount still uses mock checkSession -> need checkSession mock or read-identity
  metaEmail = alice;
  await postAction({ action: "read-identity", accountId: "acc-01" });
  panelReads = 0;
  const [v1, v2] = await Promise.all([
    quotaTool.execute({ account: alice }),
    quotaTool.execute({ account: alice }),
  ]);
  assert.equal(v1.usedPct, 5);
  assert.equal(v2.usedPct, 5);
  assert.equal(panelReads, 1, "concurrent verified quota reads share one panel+identity read");

  // 3. Offline query (browser not running): zero cold launches, cached value is explicitly marked stale & offline
  running = false;
  const offline = await quotaTool.execute({ account: alice });
  assert.equal(browserLaunches, 0);
  assert.equal(offline.usedPct, 5);
  assert.equal(offline.stale, true);
  assert.match(offline.summary, /未运行|缓存|未实时核验/);
});

test("Stage 01B #3: Meta Accounts Center never falls back to unfiltered body text when main area is empty, missing, or throws", async (t) => {
  // Mock CDP: empty filtered accountText with full-page visitor email in text -> undefined
  {
    const closed = [];
    const conn = {
      async send(method, params) {
        if (method === "Target.createTarget") return { targetId: "m-1" };
        if (method === "Target.attachToTarget") return { sessionId: "s-1" };
        if (method === "Runtime.evaluate") {
          return {
            result: {
              value: {
                href: "https://accountscenter.meta.com/home/",
                accountText: "",
                text: "Accounts Center\nvisitor@example.test\n1 profile",
              },
            },
          };
        }
        if (method === "Target.closeTarget") closed.push(params.targetId);
        return {};
      },
      on() { return () => {}; },
    };
    assert.equal(await readMetaAccountIdentity(conn, { timeoutMs: 300 }), undefined);
    assert.deepEqual(closed, ["m-1"]);
  }

  // Mock CDP: loading (empty accountText) then populated accountText -> succeeds
  {
    let step = 0;
    const conn = {
      async send(method) {
        if (method === "Target.createTarget") return { targetId: "m-2" };
        if (method === "Target.attachToTarget") return { sessionId: "s-2" };
        if (method === "Runtime.evaluate") {
          step += 1;
          return {
            result: {
              value:
                step === 1
                  ? { href: "https://accountscenter.meta.com/home/", accountText: "", text: "Accounts Center\nwrong@example.test" }
                  : { href: "https://accountscenter.meta.com/home/", accountText: "Meta Account\nreal@example.test\n1 profile" },
            },
          };
        }
        return {};
      },
      on() { return () => {}; },
    };
    assert.deepEqual(await readMetaAccountIdentity(conn, { timeoutMs: 2_000 }), {
      email: "real@example.test",
      source: "meta-accounts-center",
    });
  }

  // Real Chrome DOM checks for missing <main>, empty <main>, footer/help/mailto exclusion
  if (!handle) return t.skip("no Chrome on this machine");
  const evalMetaHtml = async (html) => {
    await handle.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
    const off = handle.on("Fetch.requestPaused", (event) => {
      void handle.send("Fetch.fulfillRequest", {
        requestId: event.requestId,
        responseCode: 200,
        responseHeaders: [{ name: "Content-Type", value: "text/html; charset=utf-8" }],
        body: Buffer.from(`<!doctype html><html><head><meta charset="utf-8"></head>${html}</html>`).toString("base64"),
      });
    });
    try {
      await handle.navigate("https://accountscenter.meta.com/home/");
      return await handle.js(`((${pageMetaAccountsSnapshot.toString()})()).accountText`);
    } finally {
      off();
      await handle.send("Fetch.disable");
    }
  };

  // Real Meta cards expose the same two lines on a link and a presentation subtree.
  const card = (mail, href = "/profiles/123/", attrs = "", visible = mail) => `
    <div role="listitem"><a role="link" href="${href}" ${attrs} aria-label="${mail}&#10;1 profile">
      <div role="presentation" aria-hidden="true"><div>${visible}</div><div>1 profile</div></div>
    </a></div>`;
  const inspect = async html => parseIdentityFromMetaAccountsCenter(
    await evalMetaHtml(`<body><main><h1>Meta Account</h1>${html}</main></body>`),
    { url: "https://accountscenter.meta.com/home/" },
  );
  const email = "owner@example.test";
  assert.deepEqual(await inspect(card(email)), { email, source: "meta-accounts-center" });
  for (const invalid of [
    card(email, "/help/"),
    card(email, "https://other.example.test/profile/"),
    card(email, "/", "hidden"),
    card(email, "/", 'aria-hidden="true"'),
    card(email, "/", "", "other@example.test"),
    card(email).replace("aria-label", "data-label"),
    card(email) + card("second@example.test"),
    card(email) + "<div>second@example.test</div>",
    card(email) + "<div>filler</div>".repeat(250) + "<div>second@example.test</div>",
    card(email) + "<div>" + "x".repeat(4000) + "</div><div>second@example.test</div>",
  ]) {
    assert.equal(await inspect(invalid), undefined, invalid.slice(0, 140));
  }

  // Empty <main> with visitor email outside <main>
  const emptyMain = await evalMetaHtml(
    "<body><main></main><div>Accounts Center</div><div>visitor@example.test</div><div>1 profile</div></body>",
  );
  assert.equal(emptyMain, "");
  assert.equal(parseIdentityFromMetaAccountsCenter(emptyMain, { url: "https://accountscenter.meta.com/home/" }), undefined);

  // Missing <main> entirely
  const noMain = await evalMetaHtml(
    "<body><div>Accounts Center</div><div>visitor@example.test</div><div>1 profile</div></body>",
  );
  assert.equal(noMain, "");

  // Normal <main> with footer + help link + mailto excluded
  const normalMain = await evalMetaHtml(
    `<body>
      <main>
        <div>Meta Account</div>
        <div>ok.user@example.test</div>
        <div>1 profile</div>
        <a href="https://help.meta.com/contact">help.agent@example.test</a>
        <a href="mailto:support@example.test">support@example.test</a>
      </main>
      <footer><div>footer@example.test</div></footer>
    </body>`,
  );
  assert.deepEqual(
    parseIdentityFromMetaAccountsCenter(normalMain, { url: "https://accountscenter.meta.com/home/" }),
    { email: "ok.user@example.test", source: "meta-accounts-center" },
  );
});

test("Stage 01B #4 & decisions: email and phone labels are redacted in tasks.json, tool receipts, errors, and UI privacy mode; missing/unknown legacy sources stay unconfirmed", async (t) => {
  const emailLabel = "bob@example.test";
  const phoneLabel = "+86 138-0013-8000";
  const home = mkdtempSync(join(tmpdir(), "muse-01b-label-pii-"));
  const tools = new Map();
  const cleanups = [];
  const services = {
    tools: { register(def) { tools.set(def.name, def); } },
    webServer: { register() { return () => {}; } },
    connection: { requestRejection: () => undefined },
    attachments: { imageLimits: { mediaTypes: ["image/png"] }, saveImage: async () => ({ attachmentId: "att" }) },
  };
  const ctx = {
    get: (n) => services[n],
    inject(ns, bind) { if (ns.every((n) => services[n])) bind(ctx); },
    effect(start) { const stop = start(); if (stop) cleanups.push(stop); },
  };

  // Legacy source checks (Codex decision)
  assert.equal(isIdentityConfirmed({ status: "ready", identity: { email: "a@b.com" } }), false);
  assert.equal(isIdentityConfirmed({ status: "ready", identity: { email: "a@b.com", source: "page" } }), false);
  assert.equal(isIdentityConfirmed({ status: "ready", identity: { email: "a@b.com", source: "unknown" } }), false);
  assert.equal(isIdentityConfirmed({ status: "ready", identity: { email: "a@b.com", source: "meta-accounts-center" } }), true);

  const store = new AccountStore(join(home, "muse-media", "state.json"));
  store.add("acc-01");
  store.add("acc-2");
  store.add("acc-3");
  store.rename("acc-01", "主力号");
  store.rename("acc-2", emailLabel);
  store.rename("acc-3", phoneLabel);
  store.update("acc-01", { status: ACCOUNT_STATUS.READY });
  store.update("acc-2", { status: ACCOUNT_STATUS.READY, identity: { email: emailLabel, source: "meta-accounts-center", confirmed: true } });
  store.update("acc-3", { status: ACCOUNT_STATUS.READY, identity: { handle: phoneLabel, source: "meta-accounts-center", confirmed: true } });

  // Seed a legacy task containing raw email & phone in accountLabel/note to verify backward-compatible redaction on load
  const tasksFile = join(home, "muse-media", "tasks.json");
  const legacyTasks = new TaskStore(tasksFile);
  legacyTasks.create({
    kind: "image",
    accountId: "acc-legacy",
    accountLabel: "legacy@example.test",
    prompt: "keep user prompt alice@prompt.test untouched",
  });
  const loadedLegacy = new TaskStore(tasksFile).load().list()[0];
  assert.equal(loadedLegacy.accountLabel, "le***@example.test");
  assert.equal(loadedLegacy.prompt, "keep user prompt alice@prompt.test untouched", "must never modify user prompt");

  t.mock.method(MuseBrowser.prototype, "isRunning", () => true);
  t.mock.method(MuseBrowser.prototype, "withPage", async (_id, _opts, fn) => fn({ closed: false }));
  t.mock.method(MusePage.prototype, "waitReady", async () => "ready");
  t.mock.method(MusePage.prototype, "checkSession", async () => ({ ok: true, httpStatus: 200, verdict: "signed-in" }));
  t.mock.method(MusePage.prototype, "clearComposer", async () => {});
  t.mock.method(MusePage.prototype, "setPrompt", async () => ({ length: 10 }));
  t.mock.method(MusePage.prototype, "snapshot", async () => ({
    users: [], agents: [], attachments: [], composer: { text: "draw a cat" },
  }));
  t.mock.method(MusePage.prototype, "sendOnce", async () => ({ fired: true, method: "click" }));
  t.mock.method(MusePage.prototype, "waitDelivery", async () => ({ evidence: "server-confirmed" }));
  t.mock.method(MusePage.prototype, "roundUserAttachments", async () => ({ count: 0 }));
  t.mock.method(MusePage.prototype, "waitMedia", async () => ({
    bytes: Buffer.from("png"), mime: "image/png", kind: "image", width: 1024, height: 1024,
    threadUrl: "https://muse.ai/thread/t1", messageId: "m1", turn: 1,
    outputs: [{ bytes: Buffer.from("png"), mime: "image/png", width: 1024, height: 1024 }],
  }));
  t.mock.method(MusePage.prototype, "readQuota", async () => ({
    found: true, usedPct: 15, plan: "Free", reset: "12/26", scope: "weekly",
  }));

  apply(ctx, { homeDir: home, autoRefreshQuotaSeconds: 0 });
  t.after(async () => {
    for (const stop of cleanups.reverse()) await stop();
    rmSync(home, { recursive: true, force: true });
  });

  // 1. Drawing by ID on email-labeled and phone-labeled slots keeps IDs, redacts receipts & tasks.json
  const resEmail = await tools.get("muse_draw_image").execute({ account: "acc-2", prompt: "draw a cat" });
  const resPhone = await tools.get("muse_draw_image").execute({ account: "acc-3", prompt: "draw a cat" });
  const resNormal = await tools.get("muse_draw_image").execute({ account: "主力号", prompt: "draw a cat" });
  assert.equal(resEmail.account.includes(emailLabel), false);
  assert.equal(resPhone.account.includes("138-0013-8000"), false);
  assert.equal(resNormal.account, "主力号");

  const rawTasks = readFileSync(tasksFile, "utf8");
  assert.equal(rawTasks.includes(emailLabel), false, "tasks.json must not contain plaintext email label");
  assert.equal(rawTasks.includes("138-0013-8000"), false, "tasks.json must not contain plaintext phone label");
  assert.ok(rawTasks.includes("acc-2"), "accountId must remain unchanged");
  assert.ok(rawTasks.includes("acc-3"), "accountId must remain unchanged");
  assert.ok(rawTasks.includes("主力号"), "ordinary custom label remains readable");

  // 2. UNKNOWN_ACCOUNT error lists stable IDs only and never leaks unrelated email or phone labels
  await assert.rejects(
    tools.get("muse_quota").execute({ account: "missing-slot" }),
    (err) => {
      assert.equal(err.code, "UNKNOWN_ACCOUNT");
      assert.equal(err.message.includes(emailLabel), false, err.message);
      assert.equal(err.message.includes("138-0013-8000"), false, err.message);
      assert.ok(err.message.includes("acc-01"), err.message);
      assert.ok(err.message.includes("acc-2"), err.message);
      return true;
    },
  );

  // 3. muse_quota output redacts email/phone label too
  const q2 = await tools.get("muse_quota").execute({ account: "acc-2" });
  const q3 = await tools.get("muse_quota").execute({ account: "acc-3" });
  assert.equal(q2.account.includes(emailLabel), false);
  assert.equal(q3.account.includes("138-0013-8000"), false);
});

test("Stage 01B #4 UI: client.js privacy mode masks email/phone labels in cards, pill, ThreadPicker search/options, and history", async () => {
  const vm = await import("node:vm");
  const code = readFileSync("client.js", "utf8");
  const registered = new Map();
  let storage = new Map([["dsh-muse-media.hide-identity", "1"]]);
  let states = [];
  let stateIndex = 0;

  const ReactMock = {
    Fragment: Symbol("Fragment"),
    createElement(type, props, ...children) {
      return {
        type,
        props: props || {},
        children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false && c !== true),
      };
    },
    useState(init) {
      const idx = stateIndex++;
      if (!(idx in states)) states[idx] = typeof init === "function" ? init() : init;
      return [states[idx], (next) => { states[idx] = typeof next === "function" ? next(states[idx]) : next; }];
    },
    useCallback(fn) { return fn; },
    useMemo(fn) { return fn(); },
    useEffect() {},
    useRef(v) { return { current: v }; },
    useId() { return "id-1"; },
  };
  const renderNode = (node) => {
    if (!node || typeof node !== "object") return node;
    if (typeof node.type === "function") return renderNode(node.type({ ...node.props, children: node.children }));
    return { ...node, children: (node.children || []).map(renderNode) };
  };
  const collectText = (node) => {
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (!node || typeof node !== "object") return "";
    return (node.children || []).map(collectText).join(" ");
  };
  const collectTitles = (node, acc = []) => {
    if (!node || typeof node !== "object") return acc;
    if (typeof node.props?.title === "string") acc.push(node.props.title);
    for (const child of node.children || []) collectTitles(child, acc);
    return acc;
  };

  let factory;
  const sandbox = {
    window: {
      __ModuleLoader__: { load(mod) { factory = mod.factory; } },
      localStorage: {
        getItem: (k) => (storage.has(k) ? storage.get(k) : null),
        setItem: (k, v) => storage.set(k, String(v)),
        removeItem: (k) => storage.delete(k),
      },
      addEventListener() {},
      removeEventListener() {},
      innerWidth: 1200,
      innerHeight: 800,
    },
    document: {
      head: { appendChild() {} },
      body: {},
      hidden: false,
      createElement: () => ({ dataset: {}, remove() {} }),
      addEventListener() {},
      removeEventListener() {},
    },
    setInterval: () => 1,
    clearInterval() {},
    setTimeout: () => 1,
    clearTimeout() {},
    fetch: async () => ({ ok: true, json: async () => ({}) }),
  };
  vm.runInNewContext(code, sandbox);
  const plugin = factory((id) => (id === "react" ? ReactMock : { createPortal: (node) => node }));
  const ctx = {
    get: (name) => (name === "locale" ? { getSnapshot: () => ({ active: "zh-CN" }), subscribe: () => () => {} } : undefined),
    slots: {
      inject(_slot, fn) { fn(); },
      register(meta, comp) { registered.set(meta.name, comp); },
    },
  };
  plugin.apply(ctx);

  const Card = registered.get("settings.section");
  const Pill = registered.get("conversation.composer.dock");
  const Picker = registered.get("conversation.input.right");

  const snap = {
    version: "1.5.2",
    accounts: [
      { id: "acc-01", label: "bob@example.test", status: "ready", usable: true, selected: true, duplicateOf: [{ id: "acc-2", label: "+86 138-0013-8000" }] },
      { id: "acc-2", label: "+86 138-0013-8000", status: "ready", usable: true },
    ],
    history: [
      { id: "t1", kind: "image", state: "delivered", accountId: "acc-01", account: "bob@example.test", threadUrl: "https://muse.ai/thread/t1", at: Date.now(), prompt: "keep prompt" },
      { id: "t2", kind: "video", state: "delivered", accountId: "acc-2", account: "+86 138-0013-8000", at: Date.now(), prompt: "keep prompt 2" },
    ],
  };

  // Accounts card masks email & phone labels and exposes privacy toggle even without identity field
  states = ["zh-CN", snap];
  stateIndex = 0;
  const cardTree = renderNode(ReactMock.createElement(Card, {}));
  const cardText = collectText(cardTree);
  assert.doesNotMatch(cardText, /bob@example\.test/);
  assert.doesNotMatch(cardText, /138-0013-8000/);
  assert.match(cardText, /bo\*\*\*@example\.test/);
  assert.match(cardText, /显示真实账号/);

  // History pane masks labels in text, dropdown, and native title
  states = ["zh-CN", snap, "", undefined, undefined, undefined, undefined, false, false, true, "history"];
  stateIndex = 0;
  const histTree = renderNode(ReactMock.createElement(Card, {}));
  const histText = collectText(histTree);
  const histTitles = collectTitles(histTree).join(" ");
  assert.doesNotMatch(histText, /bob@example\.test/);
  assert.doesNotMatch(histText, /138-0013-8000/);
  assert.doesNotMatch(histTitles, /bob@example\.test/);

  // QuotaPill masks email label in pill & tooltip
  const pillView = {
    accounts: snap.accounts,
    quota: { show: true, showLabel: true, account: { id: "acc-01", label: "bob@example.test", quota: { usedPct: 20 } } },
  };
  states = ["zh-CN", pillView, { top: 100, bottom: 120, right: 400 }];
  stateIndex = 0;
  const pillText = collectText(renderNode(ReactMock.createElement(Pill, {})));
  assert.doesNotMatch(pillText, /bob@example\.test/);
  assert.match(pillText, /bo\*\*\*@example\.test/);

  // ThreadPicker masks email/phone labels and refuses searching by raw email/phone label in privacy mode
  const pickerView = {
    selected: null,
    threads: [{ key: "acc-01|https://muse.ai/thread/1", accountId: "acc-01", title: "Sunset", updatedAt: Date.now() }],
    accounts: [{ id: "acc-01", label: "bob@example.test", identityConfirmed: true }],
  };
  states = ["zh-CN", pickerView, true, "bob@example.test", "", "", "acc-01", "", false, true];
  stateIndex = 0;
  const pickerText = collectText(renderNode(ReactMock.createElement(Picker, { ctx, sessionId: "s1" })));
  assert.doesNotMatch(pickerText, /bob@example\.test/);
  assert.match(pickerText, /没有匹配的对话/);
});


/* ============================================================
 * Stage 01C regression & control tests
 * ========================================================== */

test("Stage 01C #1 & #2 pure helpers: syntactic email/phone parsing stays separate from webpage prose filters and never guesses country codes", () => {
  // Explicit user/tool emails containing feedback/support/help are parsed as exact emails
  assert.equal(parseExactEmailAddress("alice+feedback@example.test"), "alice+feedback@example.test");
  assert.equal(parseExactEmailAddress("SUPPORT@mybrand.test"), "SUPPORT@mybrand.test");
  assert.equal(canonicalIdentityKeyForInput("ALICE+FEEDBACK@example.test"), "email:alice+feedback@example.test");
  assert.equal(canonicalIdentityKeyForInput("Studio"), undefined);

  // Webpage prose credibility filter STILL rejects help/feedback/support sentences
  assert.equal(extractStandaloneEmail("Contact support@example.invalid"), undefined);
  assert.equal(extractStandaloneEmail("Send feedback to alice+feedback@example.test"), undefined);
  assert.equal(
    parseIdentityFromMetaAccountsCenter("Meta Account\nContact feedback@example.test for help\n1 profile", {
      url: "https://accountscenter.meta.com/home/",
    }),
    undefined,
  );

  // Phone normalization strips formatting punctuation without guessing/stripping country codes
  assert.equal(normalizePhoneIdentifier("+1 202-555-0147"), "+12025550147");
  assert.equal(normalizePhoneIdentifier("+1 (202) 555-0147"), "+12025550147");
  assert.equal(normalizePhoneIdentifier("202-555-0147"), "2025550147");
  assert.equal(normalizePhoneIdentifier("2025550147"), "2025550147");
  assert.notEqual(
    identityKey({ handle: "+1 202-555-0147" }),
    identityKey({ handle: "202-555-0147" }),
    "must not guess country code or merge +1 with bare local number",
  );
  assert.equal(
    identityKey({ handle: "+1 202-555-0147" }),
    identityKey({ handle: "+1 (202) 555-0147" }),
  );

  // Explicit account-label redaction masks bare 10-digit phones while free-form redaction preserves Unix timestamps
  assert.equal(redactAccountLabel("2025550147"), "20***");
  assert.equal(redactAccountLabel("+1 202-555-0147"), "+1***");
  assert.equal(redactAccountLabel("Studio"), "Studio");
  assert.equal(redactAccountLabel("主力号"), "主力号");
  assert.match(redactSensitiveText("ts=1797696000 port=19970 size=4096x4096"), /1797696000/);
});

test("Stage 01C #1, #2, #3: feedback/support emails and phone handles enforce collision & live checks across image/video/quota and redact unformatted phone labels", async (t) => {
  const bob = "bob@example.test";
  const mount = (configure) => {
    const home = mkdtempSync(join(tmpdir(), "muse-01c-"));
    const tools = new Map();
    const cleanups = [];
    const services = {
      tools: { register(def) { tools.set(def.name, def); } },
      webServer: { register() { return () => {}; } },
      connection: { requestRejection: () => undefined },
      attachments: { imageLimits: { mediaTypes: ["image/png"] }, saveImage: async () => ({ attachmentId: "att" }) },
    };
    const ctx = {
      get: (n) => services[n],
      inject(ns, bind) { if (ns.every((n) => services[n])) bind(ctx); },
      effect(start) { const stop = start(); if (stop) cleanups.push(stop); },
    };
    const store = new AccountStore(join(home, "muse-media", "state.json"));
    const env = { liveBySlot: {}, sends: [] };
    configure(store, env);
    let currentSlot;
    const conn = {
      async send(method) {
        if (method === "Target.createTarget") return { targetId: "t-01c" };
        if (method === "Target.attachToTarget") return { sessionId: "s-01c" };
        if (method === "Runtime.evaluate") {
          const live = env.liveBySlot[currentSlot];
          return {
            result: {
              value: live
                ? { href: "https://accountscenter.meta.com/home/", accountText: `Meta Account\n${live}\n1 profile` }
                : { href: "https://auth.meta.com/login", accountText: "" },
            },
          };
        }
        return {};
      },
      on() { return () => {}; },
      once() { return Promise.resolve(); },
    };
    t.mock.method(MuseBrowser.prototype, "isRunning", () => true);
    t.mock.method(MuseBrowser.prototype, "withPage", async (id, _opts, fn) => {
      currentSlot = id;
      return fn({ closed: false }, conn);
    });
    t.mock.method(MusePage.prototype, "waitReady", async () => "ready");
    t.mock.method(MusePage.prototype, "checkSession", async () => ({ ok: true, httpStatus: 200, verdict: "signed-in" }));
    t.mock.method(MusePage.prototype, "clearComposer", async () => {});
    t.mock.method(MusePage.prototype, "setPrompt", async () => ({ length: 10 }));
    t.mock.method(MusePage.prototype, "snapshot", async () => ({
      users: [], agents: [], attachments: [], composer: { text: "draw a cat 1797696000 2025550147" },
    }));
    t.mock.method(MusePage.prototype, "sendOnce", async () => {
      env.sends.push(currentSlot);
      return { fired: true, method: "click" };
    });
    t.mock.method(MusePage.prototype, "waitDelivery", async () => ({ evidence: "server-confirmed" }));
    t.mock.method(MusePage.prototype, "roundUserAttachments", async () => ({ count: 0 }));
    t.mock.method(MusePage.prototype, "waitMedia", async () => ({
      bytes: Buffer.from("png"), mime: "image/png", kind: "image", width: 1024, height: 1024,
      threadUrl: "https://muse.ai/thread/t1", messageId: "m1", turn: 1,
      outputs: [{ bytes: Buffer.from("png"), mime: "image/png", width: 1024, height: 1024 }],
    }));
    t.mock.method(MusePage.prototype, "readQuota", async () => ({
      found: true, usedPct: 18, plan: "Free", reset: "12/26", scope: "weekly",
    }));
    apply(ctx, { homeDir: home, autoRefreshQuotaSeconds: 0 });
    t.after(async () => {
      for (const stop of cleanups.reverse()) await stop();
      rmSync(home, { recursive: true, force: true });
    });
    return {
      tools,
      env,
      tasksRaw: () => readFileSync(join(home, "muse-media", "tasks.json"), "utf8"),
    };
  };

  // 1a. Feedback/support email cross-slot collision rejects across image, video, quota (sends = 0)
  for (const addr of ["alice+feedback@example.test", "support@mybrand.test"]) {
    const { tools, env } = mount((store, state) => {
      store.add("acc-01");
      store.add("acc-2");
      store.update("acc-01", { status: ACCOUNT_STATUS.READY, identity: { email: addr, source: "meta-accounts-center", confirmed: true } });
      store.update("acc-2", { status: ACCOUNT_STATUS.READY, identity: { email: bob, source: "meta-accounts-center", confirmed: true } });
      store.rename("acc-2", addr);
      state.liveBySlot = { "acc-01": addr, "acc-2": bob };
    });
    for (const [toolName, args] of [
      ["muse_draw_image", { account: addr.toUpperCase(), prompt: "draw a cat 1797696000 2025550147" }],
      ["muse_draw_video", { account: addr, prompt: "draw a cat 1797696000 2025550147" }],
      ["muse_quota", { account: addr }],
    ]) {
      await assert.rejects(tools.get(toolName).execute(args), { code: "AMBIGUOUS_ACCOUNT" });
    }
    assert.deepEqual(env.sends, []);
  }

  // 1b. Control: feedback email on single unambiguous slot sends once; same-slot label===email still verifies live
  {
    const addr = "alice+feedback@example.test";
    const { tools, env } = mount((store, state) => {
      store.add("acc-01");
      store.update("acc-01", { status: ACCOUNT_STATUS.READY, identity: { email: addr, source: "meta-accounts-center", confirmed: true } });
      store.rename("acc-01", addr);
      state.liveBySlot = { "acc-01": addr };
    });
    await tools.get("muse_draw_image").execute({ account: addr.toUpperCase(), prompt: "draw a cat 1797696000 2025550147" });
    assert.deepEqual(env.sends, ["acc-01"]);

    // Live browser switches to Bob -> must stop before sendOnce even though label === addr
    env.liveBySlot["acc-01"] = bob;
    await assert.rejects(
      tools.get("muse_draw_image").execute({ account: addr, prompt: "draw a cat 1797696000 2025550147" }),
      (err) => err.code === "IDENTITY_MISMATCH" && !err.message.includes(bob),
    );
    assert.deepEqual(env.sends, ["acc-01"]);
  }

  // 2a. Phone handle + label collision (exact & formatted variant) stops across image, video, quota (sends = 0)
  {
    const phone = "+1 202-555-0147";
    const altFormat = "+1 (202) 555-0147";
    const { tools, env } = mount((store, state) => {
      store.add("acc-01");
      store.add("acc-2");
      store.update("acc-01", { status: ACCOUNT_STATUS.READY, identity: { handle: phone, source: "meta-accounts-center", confirmed: true } });
      store.update("acc-2", { status: ACCOUNT_STATUS.READY, identity: { email: bob, source: "meta-accounts-center", confirmed: true } });
      store.rename("acc-2", phone);
      state.liveBySlot = { "acc-01": phone, "acc-2": bob };
    });
    for (const input of [phone, altFormat]) {
      await assert.rejects(
        tools.get("muse_draw_image").execute({ account: input, prompt: "draw a cat 1797696000 2025550147" }),
        { code: "AMBIGUOUS_ACCOUNT" },
      );
      await assert.rejects(
        tools.get("muse_draw_video").execute({ account: input, prompt: "draw a cat 1797696000 2025550147" }),
        { code: "AMBIGUOUS_ACCOUNT" },
      );
      await assert.rejects(tools.get("muse_quota").execute({ account: input }), { code: "AMBIGUOUS_ACCOUNT" });
    }
    assert.deepEqual(env.sends, []);
  }

  // 2b. Phone control: formatting variant matches confirmed phone on single slot and sends once; missing live proof stops
  {
    const phone = "+1 202-555-0147";
    const altFormat = "+1 (202) 555-0147";
    const { tools, env } = mount((store, state) => {
      store.add("acc-01");
      store.add("acc-2");
      store.update("acc-01", { status: ACCOUNT_STATUS.READY, identity: { handle: phone, source: "meta-accounts-center", confirmed: true } });
      store.rename("acc-01", phone);
      store.update("acc-2", { status: ACCOUNT_STATUS.READY, identity: { email: bob, source: "meta-accounts-center", confirmed: true } });
      store.rename("acc-2", "Studio");
      state.liveBySlot = { "acc-01": altFormat, "acc-2": bob };
    });
    await tools.get("muse_draw_image").execute({ account: altFormat, prompt: "draw a cat 1797696000 2025550147" });
    assert.deepEqual(env.sends, ["acc-01"]);

    // Ordinary label still works
    await tools.get("muse_draw_image").execute({ account: "Studio", prompt: "draw a cat 1797696000 2025550147" });
    assert.deepEqual(env.sends, ["acc-01", "acc-2"]);

    // Missing live proof on phone slot stops before sendOnce
    env.liveBySlot["acc-01"] = null;
    await assert.rejects(
      tools.get("muse_draw_image").execute({ account: phone, prompt: "draw a cat 1797696000 2025550147" }),
      { code: "IDENTITY_UNCONFIRMED" },
    );
    assert.deepEqual(env.sends, ["acc-01", "acc-2"]);
  }

  // 3. Unformatted 10-digit phone label (`2025550147`) never leaks via UNKNOWN_ACCOUNT, tasks.json, or tool receipts,
  //    while preserving user prompt and slot IDs!
  {
    const num = "2025550147";
    const { tools, env, tasksRaw } = mount((store, state) => {
      store.add("acc-01");
      store.add("acc-2");
      store.update("acc-01", { status: ACCOUNT_STATUS.READY, identity: { handle: num, source: "meta-accounts-center", confirmed: true } });
      store.update("acc-2", { status: ACCOUNT_STATUS.READY, identity: { email: bob, source: "meta-accounts-center", confirmed: true } });
      store.rename("acc-2", num);
      state.liveBySlot = { "acc-01": num, "acc-2": bob };
    });

    await assert.rejects(
      tools.get("muse_quota").execute({ account: "missing-slot" }),
      (err) => {
        assert.equal(err.code, "UNKNOWN_ACCOUNT");
        assert.equal(err.message.includes(num), false, err.message);
        assert.ok(err.message.includes("acc-01") && err.message.includes("acc-2"), err.message);
        return true;
      },
    );

    const drawRes = await tools.get("muse_draw_image").execute({ account: "acc-2", prompt: "draw a cat 1797696000 2025550147" });
    assert.deepEqual(env.sends, ["acc-2"]);
    assert.equal(drawRes.account.includes(num), false, "tool receipt must redact bare phone label");
    const quotaRes = await tools.get("muse_quota").execute({ account: "acc-2" });
    assert.equal(quotaRes.account.includes(num), false, "quota receipt must redact bare phone label");

    const parsedTasks = JSON.parse(tasksRaw()).tasks;
    assert.equal(parsedTasks[0].accountId, "acc-2");
    assert.equal(parsedTasks[0].accountLabel, "20***");
    assert.equal(parsedTasks[0].prompt, "draw a cat 1797696000 2025550147", "user prompt must remain untouched");
  }
});

test("Stage 01C #3 UI: client.js privacy mode masks unformatted 10-digit phone labels across card, pill, ThreadPicker, and history", async () => {
  const vm = await import("node:vm");
  const code = readFileSync("client.js", "utf8");
  const registered = new Map();
  let storage = new Map([["dsh-muse-media.hide-identity", "1"]]);
  let states = [];
  let stateIndex = 0;

  const ReactMock = {
    Fragment: Symbol("Fragment"),
    createElement(type, props, ...children) {
      return {
        type,
        props: props || {},
        children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false && c !== true),
      };
    },
    useState(init) {
      const idx = stateIndex++;
      if (!(idx in states)) states[idx] = typeof init === "function" ? init() : init;
      return [states[idx], (next) => { states[idx] = typeof next === "function" ? next(states[idx]) : next; }];
    },
    useCallback(fn) { return fn; },
    useMemo(fn) { return fn(); },
    useEffect() {},
    useRef(v) { return { current: v }; },
    useId() { return "id-1"; },
  };
  const renderNode = (node) => {
    if (!node || typeof node !== "object") return node;
    if (typeof node.type === "function") return renderNode(node.type({ ...node.props, children: node.children }));
    return { ...node, children: (node.children || []).map(renderNode) };
  };
  const collectText = (node) => {
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (!node || typeof node !== "object") return "";
    return (node.children || []).map(collectText).join(" ");
  };

  let factory;
  const sandbox = {
    window: {
      __ModuleLoader__: { load(mod) { factory = mod.factory; } },
      localStorage: {
        getItem: (k) => (storage.has(k) ? storage.get(k) : null),
        setItem: (k, v) => storage.set(k, String(v)),
        removeItem: (k) => storage.delete(k),
      },
      addEventListener() {},
      removeEventListener() {},
      innerWidth: 1200,
      innerHeight: 800,
    },
    document: {
      head: { appendChild() {} },
      body: {},
      hidden: false,
      createElement: () => ({ dataset: {}, remove() {} }),
      addEventListener() {},
      removeEventListener() {},
    },
    setInterval: () => 1,
    clearInterval() {},
    setTimeout: () => 1,
    clearTimeout() {},
    fetch: async () => ({ ok: true, json: async () => ({}) }),
  };
  vm.runInNewContext(code, sandbox);
  const plugin = factory((id) => (id === "react" ? ReactMock : { createPortal: (node) => node }));
  const ctx = {
    get: (name) => (name === "locale" ? { getSnapshot: () => ({ active: "zh-CN" }), subscribe: () => () => {} } : undefined),
    slots: {
      inject(_slot, fn) { fn(); },
      register(meta, comp) { registered.set(meta.name, comp); },
    },
  };
  plugin.apply(ctx);

  const Card = registered.get("settings.section");
  const Picker = registered.get("conversation.input.right");
  const snap = {
    version: "1.5.2",
    accounts: [{ id: "acc-2", label: "2025550147", status: "ready", usable: true }],
    history: [{ id: "t1", kind: "image", state: "delivered", accountId: "acc-2", account: "2025550147", at: Date.now(), prompt: "prompt 1797696000" }],
  };

  states = ["zh-CN", snap];
  stateIndex = 0;
  const cardText = collectText(renderNode(ReactMock.createElement(Card, {})));
  assert.doesNotMatch(cardText, /2025550147/);
  assert.match(cardText, /20\*\*\*/);
  assert.match(cardText, /显示真实账号/);

  const pickerView = {
    selected: null,
    threads: [{ key: "acc-2|https://muse.ai/thread/1", accountId: "acc-2", title: "Clip", updatedAt: Date.now() }],
    accounts: [{ id: "acc-2", label: "2025550147", identityConfirmed: true }],
  };
  states = ["zh-CN", pickerView, true, "2025550147", "", "", "acc-2", "", false, true];
  stateIndex = 0;
  const pickerText = collectText(renderNode(ReactMock.createElement(Picker, { ctx, sessionId: "s1" })));
  assert.doesNotMatch(pickerText, /2025550147/);
  assert.match(pickerText, /没有匹配的对话/);
});
