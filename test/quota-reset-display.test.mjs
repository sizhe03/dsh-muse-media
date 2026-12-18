/**
 * Stage 04A executable behavioral tests for quota reset time display (prefer `resetAt`).
 *
 * Covers:
 * - `formatQuotaReset` / `formatResetAt` pure helpers (only resetAt, only reset, both, neither, invalid, ZH/EN, cross-day/cross-year timezones)
 * - `lib/tools.js` (`muse_quota`) receipts, schema compliance, no storage write-back, offline & expired cache handling
 * - `client.js` actual rendered output for BOTH `MuseQuotaPill` (composer tooltip) and `AccountCard` (settings card) in ZH & EN, including expired cache, offline/error hints, and privacy masking
 * - Real child-process `TZ` timezone verification (`Asia/Shanghai` vs `America/New_York`) across a year/day boundary
 */

import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { formatQuotaReset, formatResetAt, mergeQuotaReadings, normalizePlanLabel, parseQuota, parseQuotaFromSubscriptionPayload, pickPublicQuota, pickTrustedPlan } from "../lib/quota.js";
import { isReadingStale, rankAccounts } from "../lib/pool.js";
import { quotaTool } from "../lib/tools.js";
import { ACCOUNT_STATUS, AccountStore } from "../lib/store.js";
import { MuseBrowser } from "../lib/browser.js";
import { MusePage } from "../lib/muse.js";
import { apply } from "../index.js";

/** Load and render `client.js` components in an isolated VM React harness. */
function mountClientUi({ locale = "zh-CN", hideIdentity = false } = {}) {
  const code = readFileSync("client.js", "utf8");
  const registered = new Map();
  const storage = new Map();
  if (hideIdentity) storage.set("dsh-muse-media.hide-identity", "1");

  let states = [];
  let stateIndex = 0;
  const ReactMock = {
    Fragment: Symbol("Fragment"),
    createElement(type, props, ...children) {
      return {
        type,
        props: props || {},
        children: children
          .flat(Infinity)
          .filter((c) => c !== null && c !== undefined && c !== false && c !== true),
      };
    },
    useState(init) {
      const idx = stateIndex++;
      if (!(idx in states)) states[idx] = typeof init === "function" ? init() : init;
      return [
        states[idx],
        (next) => {
          states[idx] = typeof next === "function" ? next(states[idx]) : next;
        },
      ];
    },
    useCallback(fn) {
      return fn;
    },
    useMemo(fn) {
      return fn();
    },
    useEffect() {},
    useRef(v) {
      return { current: v };
    },
    useId() {
      return "id-04a";
    },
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

  let factory;
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(mod) {
          factory = mod.factory;
        },
      },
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
    get: (name) =>
      name === "locale" ? { getSnapshot: () => ({ active: locale }), subscribe: () => () => {} } : undefined,
    slots: {
      inject(_slot, fn) {
        fn();
      },
      register(meta, comp) {
        registered.set(meta.name, comp);
      },
    },
  };
  plugin.apply(ctx);

  const Card = registered.get("settings.section");
  const Pill = registered.get("conversation.composer.dock");

  const renderCard = (snapshot) => {
    states = [locale, snapshot];
    stateIndex = 0;
    const tree = renderNode(ReactMock.createElement(Card, {}));
    return { tree, text: collectText(tree) };
  };

  const renderPill = (view) => {
    // MuseQuotaPill hooks: useLocale (0), view (1), tip anchor (2), hideIdentity (3)
    states = [locale, view, { top: 100, bottom: 120, right: 400 }];
    stateIndex = 0;
    const tree = renderNode(ReactMock.createElement(Pill, {}));
    return { tree, text: collectText(tree) };
  };

  return { renderCard, renderPill };
}

test("Stage 04A pure helpers: formatQuotaReset & formatResetAt handle resetAt-only, reset-only, both, neither, invalid, ZH/EN, and cross-day timezones", () => {
  const crossYearUtc = Date.UTC(2026, 11, 31, 20, 30, 0); // 2026-12-31T20:30:00Z

  // 1) Only valid resetAt -> localized date+time with unambiguous 4-digit year across day/year timezones
  assert.equal(
    formatResetAt(crossYearUtc, { locale: "zh-CN", timeZone: "Asia/Shanghai" }),
    "2027年1月1日 04:30",
  );
  assert.equal(
    formatResetAt(crossYearUtc, { locale: "zh-CN", timeZone: "America/New_York" }),
    "2026年12月31日 15:30",
  );
  assert.equal(
    formatResetAt(crossYearUtc, { locale: "en-US", timeZone: "Asia/Shanghai" }),
    "Jan 1, 2027, 04:30",
  );
  assert.equal(
    formatResetAt(crossYearUtc, { locale: "en-US", timeZone: "America/New_York" }),
    "Dec 31, 2026, 15:30",
  );

  // Midnight uses 00:00 (h23), never 24:00
  const midnightShanghai = Date.UTC(2026, 11, 19, 16, 0, 0);
  assert.equal(
    formatResetAt(midnightShanghai, { locale: "zh-CN", timeZone: "Asia/Shanghai" }),
    "2026年12月20日 00:00",
  );
  assert.equal(
    formatResetAt(midnightShanghai, { locale: "en-US", timeZone: "Asia/Shanghai" }),
    "Dec 20, 2026, 00:00",
  );

  // 2) Only legacy reset text -> preserved verbatim
  assert.equal(formatQuotaReset({ reset: "12月19日" }, { locale: "zh-CN" }), "12月19日");

  // 3) Both fields present -> use the local instant even across a date boundary
  assert.equal(
    formatQuotaReset({ reset: "12月19日", resetAt: 1797696359000 }, { locale: "zh-CN", timeZone: "Asia/Shanghai" }),
    "2026年12月20日 00:05",
  );

  // 4) Blank reset string + valid resetAt -> falls back to formatted resetAt
  assert.equal(
    formatQuotaReset({ reset: "   ", resetAt: crossYearUtc }, { locale: "en-US", timeZone: "UTC" }),
    "Dec 31, 2026, 20:30",
  );

  // 5) Both missing or invalid resetAt -> undefined (never fabricates a date)
  assert.equal(formatQuotaReset({}), undefined);
  for (const bad of [undefined, null, Number.NaN, Number.POSITIVE_INFINITY, 0, -1, 1797696000, "1797696000000", 9e15, true, {}]) {
    assert.equal(formatQuotaReset({ resetAt: bad, reset: " Dec 19 " }), "Dec 19");
    assert.equal(formatQuotaReset({ resetAt: bad }), undefined, `must reject invalid resetAt: ${String(bad)}`);
  }
});

test("Stage 04A tool receipts: muse_quota prefers local resetAt, preserves raw reset in JSON, marks expired cache stale, and never writes localized text back to storage", async (t) => {
  const futureResetAt = Date.now() + 3 * 24 * 3600_000;
  const pastResetAt = Date.now() - 2 * 24 * 3600_000;
  const expectedFutureText = formatResetAt(futureResetAt, { locale: "zh-CN" });
  const expectedPastText = formatResetAt(pastResetAt, { locale: "zh-CN" });

  // Unit-level tests across all 7 receipt combinations
  const runTool = async (view) => {
    const tool = quotaTool({
      accountForRequest: () => undefined,
      preferredAccount: () => ({ id: "acc-1", label: "主力号" }),
      quotaView: async () => view,
    });
    const out = await tool.execute({});
    const rendered = tool.output.render({}, out)[0].text;
    return { out, rendered };
  };

  // 1) Only valid future resetAt (no reset text)
  const onlyTs = await runTool({ ok: true, plan: "免费版", usedPct: 24, resetAt: futureResetAt });
  assert.equal(onlyTs.out.reset, undefined);
  assert.equal(onlyTs.out.resetAt, futureResetAt);
  assert.equal(onlyTs.out.summary.includes(`下次重置 ${expectedFutureText}`), true);
  assert.equal(onlyTs.rendered.includes(`下次重置 ${expectedFutureText}`), true);

  // 2) Only legacy reset text
  const onlyText = await runTool({ ok: true, plan: "免费版", usedPct: 24, reset: "12月19日" });
  assert.equal(onlyText.out.reset, "12月19日");
  assert.equal(onlyText.out.resetAt, undefined);
  assert.equal(onlyText.out.summary.includes("下次重置 12月19日"), true);

  // 3) Both present -> show the instant while retaining both fields in JSON
  const both = await runTool({ ok: true, plan: "免费版", usedPct: 24, reset: "12月19日", resetAt: futureResetAt });
  assert.equal(both.out.reset, "12月19日");
  assert.equal(both.out.resetAt, futureResetAt);
  assert.ok(both.out.summary.includes(`下次重置 ${expectedFutureText}`));
  assert.ok(both.rendered.includes(expectedFutureText));

  // 4) Both missing & invalid resetAt -> no fabricated reset text
  const neither = await runTool({ ok: true, plan: "免费版", usedPct: 24 });
  assert.equal(neither.out.reset, undefined);
  assert.equal(neither.out.resetAt, undefined);
  assert.equal(neither.out.summary.includes("重置"), false);

  const invalidTs = await runTool({ ok: true, plan: "免费版", usedPct: 24, resetAt: 1797696000 });
  assert.equal(invalidTs.out.resetAt, undefined);
  assert.equal(invalidTs.out.summary.includes("重置"), false);

  // 5) Offline cached reading with valid future resetAt -> preserves offline hint + formatted resetAt
  const offlineFuture = await runTool({
    ok: false,
    status: "no-window",
    offline: true,
    cached: true,
    stale: true,
    usedPct: 35,
    reset: "legacy date",
    resetAt: futureResetAt,
  });
  assert.equal(offlineFuture.out.stale, true);
  assert.equal(offlineFuture.out.summary.includes(`下次重置 ${expectedFutureText}`), true);
  assert.equal(offlineFuture.out.summary.includes("浏览器未运行，显示上次缓存值，未实时核验"), true);

  // 6) Expired cached reading (resetAt <= now) -> NEVER calls it "下次重置", marks stale: true
  const expiredOffline = await runTool({
    ok: false,
    status: "no-window",
    offline: true,
    cached: true,
    stale: true,
    usedPct: 68,
    resetAt: pastResetAt,
  });
  assert.equal(expiredOffline.out.stale, true);
  assert.equal(expiredOffline.out.summary.includes("下次重置"), false);
  assert.equal(expiredOffline.out.summary.includes(`上次记录重置时间 ${expectedPastText}（已过该重置时刻，待重新核验）`), true);
  assert.equal(expiredOffline.out.summary.includes("浏览器未运行，显示上次缓存值，未实时核验"), true);

  // Even if view.stale was false (e.g., persisted old reading past resetAt), still flagged stale & expired
  const expiredUnflagged = await runTool({
    ok: true,
    usedPct: 68,
    resetAt: pastResetAt,
  });
  assert.equal(expiredUnflagged.out.stale, true);
  assert.equal(expiredUnflagged.out.summary.includes("下次重置"), false);
  assert.equal(expiredUnflagged.out.summary.includes("已过该重置时刻，待重新核验"), true);

  // 7) Full runtime end-to-end check: state.json must NEVER have localized reset text written back
  const home = mkdtempSync(join(tmpdir(), "muse-s04a-"));
  const cleanups = [];
  let registeredQuotaTool;
  const routes = new Map();
  const store = new AccountStore(join(home, "muse-media", "state.json"));
  const acc = store.add("主号");
  store.update(acc.id, {
    status: ACCOUNT_STATUS.READY,
    identity: { email: "user@example.test", source: "meta-accounts-center", confirmed: true, confirmedAt: Date.now() },
  });

  const services = {
    tools: {
      register(def) {
        if (def.name === "muse_quota") registeredQuotaTool = def;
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
      if (names.every((n) => services[n])) bind(ctx);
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

  t.mock.method(MuseBrowser.prototype, "isRunning", () => true);
  t.mock.method(MuseBrowser.prototype, "withPage", async (_id, _opts, fn) => fn({ closed: false, send: async () => ({}) }, undefined));
  t.mock.method(MusePage.prototype, "waitReady", async () => "ready");
  t.mock.method(MusePage.prototype, "readQuota", async () => ({
    found: true,
    source: "network",
    scope: "weekly",
    usedPct: 29,
    plan: "免费版",
    // Intentionally NO `reset` string — only `resetAt` ms!
    resetAt: futureResetAt,
    identity: { email: "user@example.test", source: "settings-dialog" },
  }));

  const runtimeResult = await registeredQuotaTool.execute({});
  assert.equal(runtimeResult.usedPct, 29);
  assert.equal(runtimeResult.reset, undefined);
  assert.equal(runtimeResult.resetAt, futureResetAt);
  assert.equal(runtimeResult.summary.includes(`下次重置 ${expectedFutureText}`), true);
  assert.equal("raw" in runtimeResult, false);
  assert.equal("verifiedIdentityKey" in runtimeResult, false);

  // Verify on-disk state.json did NOT get localized reset string written back
  const persisted = JSON.parse(readFileSync(join(home, "muse-media", "state.json"), "utf8"));
  assert.equal(persisted.accounts[0].quota.reset, undefined);
  assert.equal(persisted.accounts[0].quota.resetAt, futureResetAt);
});

test("Stage 04A client.js rendered UI: MuseQuotaPill and AccountCard prefer resetAt, retain legacy dates, mark expired caches stale, and keep privacy masking in ZH and EN", () => {
  const futureResetAt = Date.now() + 3 * 24 * 3600_000;
  const pastResetAt = Date.now() - 2 * 24 * 3600_000;
  const zhFuture = formatResetAt(futureResetAt, { locale: "zh-CN" });
  const enFuture = formatResetAt(futureResetAt, { locale: "en-US" });
  const zhPast = formatResetAt(pastResetAt, { locale: "zh-CN" });
  const enPast = formatResetAt(pastResetAt, { locale: "en-US" });

  const buildSnapshot = (quota) => ({
    version: "1.5.2",
    accounts: [
      {
        id: "acc-01",
        label: "Primary",
        status: "ready",
        usable: true,
        selected: true,
        identity: { email: "alice@example.test", source: "meta-accounts-center", confirmed: true },
        identityConfirmed: true,
        quota,
      },
    ],
    quota: {
      show: true,
      showLabel: false,
      account: {
        id: "acc-01",
        label: "Primary",
        status: "ready",
        identity: { email: "alice@example.test", source: "meta-accounts-center", confirmed: true },
        identityConfirmed: true,
        quota,
      },
    },
  });

  // 1) ZH: Only valid future resetAt -> both Pill tooltip and AccountCard display localized date+time
  const zhUi = mountClientUi({ locale: "zh-CN" });
  const snapOnlyTs = buildSnapshot({ usedPct: 24, plan: "免费版", resetAt: futureResetAt, at: Date.now() });
  const zhCardOnlyTs = zhUi.renderCard(snapOnlyTs).text;
  const zhPillOnlyTs = zhUi.renderPill(snapOnlyTs).text;
  assert.equal(zhCardOnlyTs.includes(`重置 ${zhFuture}`), true);
  assert.equal(zhPillOnlyTs.includes("重置日期"), true);
  assert.equal(zhPillOnlyTs.includes(zhFuture), true);

  // 2) EN: Only valid future resetAt -> both Pill tooltip and AccountCard display English date+time
  const enUi = mountClientUi({ locale: "en-US" });
  const enCardOnlyTs = enUi.renderCard(snapOnlyTs).text;
  const enPillOnlyTs = enUi.renderPill(snapOnlyTs).text;
  assert.equal(enCardOnlyTs.includes(`Resets ${enFuture}`), true);
  assert.equal(enPillOnlyTs.includes("Resets"), true);
  assert.equal(enPillOnlyTs.includes(enFuture), true);

  // 3) Both present -> the local timestamp wins in both languages
  const snapBoth = buildSnapshot({ usedPct: 24, plan: "免费版", reset: "12月19日", resetAt: futureResetAt, at: Date.now() });
  for (const [ui, local] of [[zhUi, zhFuture], [enUi, enFuture]]) {
    assert.ok(ui.renderCard(snapBoth).text.includes(local));
    assert.ok(ui.renderPill(snapBoth).text.includes(local));
  }
  assert.equal(snapBoth.accounts[0].quota.reset, "12月19日");

  // 4) Only legacy reset text -> preserved verbatim
  const snapLegacy = buildSnapshot({ usedPct: 24, reset: "Dec 19", at: Date.now() });
  assert.equal(enUi.renderCard(snapLegacy).text.includes("Resets Dec 19"), true);
  assert.equal(enUi.renderPill(snapLegacy).text.includes("Dec 19"), true);

  // 5) Neither reset nor valid resetAt (and invalid resetAt values) -> no reset row / no fabricated date
  for (const badQuota of [
    { usedPct: 24, at: Date.now() },
    { usedPct: 24, reset: "   ", resetAt: 0, at: Date.now() },
    { usedPct: 24, resetAt: 1797696000, at: Date.now() }, // seconds, not ms
    { usedPct: 24, resetAt: Number.NaN, at: Date.now() },
  ]) {
    const snapBad = buildSnapshot(badQuota);
    assert.equal(zhUi.renderCard(snapBad).text.includes("重置 "), false);
    assert.equal(zhUi.renderPill(snapBad).text.includes("重置日期"), false);
  }

  // 6) Expired cache (resetAt <= now, even with stale: false) -> marked stale & reset-passed in BOTH Pill and Card (ZH & EN)
  const snapExpired = buildSnapshot({ usedPct: 68, reset: "legacy date", resetAt: pastResetAt, at: pastResetAt - 3600_000, stale: false });
  const zhCardExp = zhUi.renderCard(snapExpired).text;
  const zhPillExp = zhUi.renderPill(snapExpired);
  assert.equal(zhCardExp.includes("上次成功值"), true);
  assert.equal(zhCardExp.includes(`重置 ${zhPast} · 已过重置时间，待刷新`), true);
  assert.equal(zhPillExp.tree.props["data-state"], "stale");
  assert.equal(zhPillExp.text.includes("上次已用 68%"), true);
  assert.equal(zhPillExp.text.includes(`${zhPast} · 已过重置时间，待刷新`), true);

  const enCardExp = enUi.renderCard(snapExpired).text;
  const enPillExp = enUi.renderPill(snapExpired);
  assert.equal(enCardExp.includes("last good value"), true);
  assert.equal(enCardExp.includes(`Resets ${enPast} · reset passed, refresh to verify`), true);
  assert.equal(enPillExp.tree.props["data-state"], "stale");
  assert.equal(enPillExp.text.includes("Last reading: 68% used"), true);
  assert.equal(enPillExp.text.includes(`${enPast} · reset passed, refresh to verify`), true);

  // 7) Offline/error cache with privacy masking enabled -> retains error, stale hint, resetAt, AND masks real email
  const maskedUi = mountClientUi({ locale: "zh-CN", hideIdentity: true });
  const snapOfflineErr = buildSnapshot({
    usedPct: 50,
    resetAt: futureResetAt,
    stale: true,
    error: "浏览器未运行；额度会在下一次生成后更新",
    at: Date.now() - 60_000,
  });
  const maskedCardText = maskedUi.renderCard(snapOfflineErr).text;
  const maskedPillText = maskedUi.renderPill(snapOfflineErr).text;
  assert.equal(maskedCardText.includes(`重置 ${zhFuture}`), true);
  assert.equal(maskedCardText.includes("上次成功值"), true);
  assert.equal(maskedCardText.includes("浏览器未运行"), true);
  assert.equal(maskedCardText.includes("alice@example.test"), false);
  assert.equal(maskedPillText.includes(zhFuture), true);
  assert.equal(maskedPillText.includes("浏览器未运行"), true);
  assert.equal(maskedPillText.includes("alice@example.test"), false);
});

test("Stage 04A cross-day/cross-year real TZ check: client.js (Pill & Card, ZH & EN) and lib/tools.js follow display environment timezone", () => {
  const probeScript = `
    import vm from "node:vm";
    import { readFileSync } from "node:fs";
    import { quotaTool } from "./lib/tools.js";

    const ts = Date.UTC(2026, 11, 31, 20, 30, 0); // 2026-12-31T20:30:00Z
    const tool = quotaTool({
      accountForRequest: () => undefined,
      preferredAccount: () => ({ id: "acc-1", label: "Slot" }),
      quotaView: async () => ({ ok: true, usedPct: 12, reset: "12月31日", resetAt: ts }),
    });
    const toolOut = await tool.execute({});

    const renderBoth = (locale) => {
      const code = readFileSync("client.js", "utf8");
      const registered = new Map();
      let states = [];
      let idx = 0;
      const ReactMock = {
        Fragment: Symbol("F"),
        createElement: (type, props, ...ch) => ({ type, props: props || {}, children: ch.flat(Infinity).filter(c => c != null && c !== false && c !== true) }),
        useState: (init) => { const i = idx++; if (!(i in states)) states[i] = typeof init === "function" ? init() : init; return [states[i], () => {}]; },
        useCallback: (fn) => fn, useMemo: (fn) => fn(), useEffect: () => {}, useRef: (v) => ({ current: v }), useId: () => "id",
      };
      const render = (n) => (!n || typeof n !== "object") ? n : typeof n.type === "function" ? render(n.type({ ...n.props, children: n.children })) : { ...n, children: (n.children || []).map(render) };
      const text = (n) => (typeof n === "string" || typeof n === "number") ? String(n) : (!n || typeof n !== "object") ? "" : (n.children || []).map(text).join(" ");
      let factory;
      vm.runInNewContext(code, {
        window: { __ModuleLoader__: { load: (m) => { factory = m.factory; } }, localStorage: { getItem: () => null, setItem() {}, removeItem() {} }, innerWidth: 1200, innerHeight: 800 },
        document: { head: { appendChild() {} }, body: {}, hidden: false, createElement: () => ({ dataset: {}, remove() {} }), addEventListener() {}, removeEventListener() {} },
        setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {}, fetch: async () => ({ ok: true, json: async () => ({}) }),
      });
      const plugin = factory((id) => (id === "react" ? ReactMock : { createPortal: (n) => n }));
      plugin.apply({
        get: (n) => n === "locale" ? { getSnapshot: () => ({ active: locale }), subscribe: () => () => {} } : undefined,
        slots: { inject: (_s, fn) => fn(), register: (m, c) => registered.set(m.name, c) },
      });
      const snap = {
        version: "1.5.2",
        accounts: [{ id: "acc-1", label: "Slot", status: "ready", usable: true, selected: true, quota: { usedPct: 12, reset: "12月31日", resetAt: ts, at: Date.now() } }],
        quota: { show: true, account: { id: "acc-1", label: "Slot", status: "ready", quota: { usedPct: 12, reset: "12月31日", resetAt: ts, at: Date.now() } } },
      };
      states = [locale, snap]; idx = 0;
      const cardText = text(render(ReactMock.createElement(registered.get("settings.section"), {})));
      states = [locale, snap, { top: 100, bottom: 120, right: 400 }]; idx = 0;
      const pillText = text(render(ReactMock.createElement(registered.get("conversation.composer.dock"), {})));
      return { cardText, pillText };
    };

    console.log(JSON.stringify({ toolSummary: toolOut.summary, zh: renderBoth("zh-CN"), en: renderBoth("en-US") }));
  `;

  const runInTz = (tz) =>
    JSON.parse(
      execFileSync(process.execPath, ["--input-type=module", "-e", probeScript], {
        cwd: process.cwd(),
        env: { ...process.env, TZ: tz },
        encoding: "utf8",
      }).trim(),
    );

  // Asia/Shanghai (+08:00): 2026-12-31T20:30:00Z -> 2027-01-01 04:30 (next year, next day!)
  const shanghai = runInTz("Asia/Shanghai");
  assert.equal(shanghai.toolSummary.includes("2027年1月1日 04:30"), true);
  assert.equal(shanghai.zh.cardText.includes("2027年1月1日 04:30"), true);
  assert.equal(shanghai.zh.pillText.includes("2027年1月1日 04:30"), true);
  assert.equal(shanghai.en.cardText.includes("Jan 1, 2027, 04:30"), true);
  assert.equal(shanghai.en.pillText.includes("Jan 1, 2027, 04:30"), true);

  // America/New_York (-05:00): 2026-12-31T20:30:00Z -> 2026-12-31 15:30 (same year, previous day!)
  const newYork = runInTz("America/New_York");
  assert.equal(newYork.toolSummary.includes("2026年12月31日 15:30"), true);
  assert.equal(newYork.zh.cardText.includes("2026年12月31日 15:30"), true);
  assert.equal(newYork.zh.pillText.includes("2026年12月31日 15:30"), true);
  assert.equal(newYork.en.cardText.includes("Dec 31, 2026, 15:30"), true);
  assert.equal(newYork.en.pillText.includes("Dec 31, 2026, 15:30"), true);
});

/* ---------------- Stage 04B Regression Tests ---------------- */

test("Stage 04B #1: AccountRow redacts email/phone inside quota.error when privacy mode is on, keeps readable diagnostics, and shows normal text when privacy mode is off", () => {
  const futureResetAt = Date.now() + 24 * 3600_000;
  const errMsg = "Read error for alice@example.test / 13800138000 (+1 202-555-0147)";
  const snap = {
    version: "1.5.2",
    accounts: [
      {
        id: "acc-01",
        label: "Test",
        status: "ready",
        usable: true,
        selected: true,
        quota: { usedPct: 36, resetAt: futureResetAt, stale: true, error: errMsg, at: Date.now() },
      },
    ],
  };

  // Privacy mode ON -> emails & phones masked, readable error wording preserved
  const maskedUi = mountClientUi({ locale: "zh-CN", hideIdentity: true });
  const maskedText = maskedUi.renderCard(snap).text;
  assert.equal(maskedText.includes("Read error for"), true);
  assert.equal(maskedText.includes("alice@example.test"), false);
  assert.equal(maskedText.includes("13800138000"), false);
  assert.equal(maskedText.includes("202-555-0147"), false);
  assert.match(maskedText, /al\*\*\*@example\.test/);

  // Privacy mode OFF -> normal display preserved
  const visibleUi = mountClientUi({ locale: "zh-CN", hideIdentity: false });
  const visibleText = visibleUi.renderCard(snap).text;
  assert.equal(visibleText.includes(errMsg), true);
});

test("Stage 04B #1: muse_quota always redacts view.error and view.reason when no previous reading exists", async () => {
  const runTool = async (view) => {
    const tool = quotaTool({
      accountForRequest: () => undefined,
      preferredAccount: () => ({ id: "acc-1", label: "主号" }),
      quotaView: async () => view,
    });
    return tool.execute({});
  };

  // From view.error
  const fromError = await runTool({
    ok: false,
    status: "error",
    error: "Read error for alice@example.test / 13800138000",
  });
  assert.equal(fromError.summary.includes("Read error for"), true);
  assert.equal(fromError.summary.includes("alice@example.test"), false);
  assert.equal(fromError.summary.includes("13800138000"), false);

  // From view.reason
  const fromReason = await runTool({
    ok: false,
    status: "pending",
    reason: "Busy for bob@example.test (+1 202-555-0147)",
  });
  assert.equal(fromReason.summary.includes("Busy for"), true);
  assert.equal(fromReason.summary.includes("bob@example.test"), false);
  assert.equal(fromReason.summary.includes("202-555-0147"), false);
});

test("Stage 04B #2: expired 100%/95% readings drop current-cycle warnings and warning tone in ZH/EN cards and tool receipts, while live 100%/95% keep them", async () => {
  const futureResetAt = Date.now() + 2 * 24 * 3600_000;
  const pastResetAt = Date.now() - 3600_000;

  const findAllowanceTone = (node) => {
    if (!node || typeof node !== "object") return undefined;
    if (node.props?.className === "muse-allowance") return node.props["data-tone"];
    for (const child of node.children || []) {
      const found = findAllowanceTone(child);
      if (found !== undefined) return found;
    }
    return undefined;
  };

  const makeSnap = (usedPct, resetAt, reset) => ({
    version: "1.5.2",
    accounts: [
      {
        id: "acc-01",
        label: "Test",
        status: "ready",
        usable: true,
        selected: true,
        quota: { usedPct, resetAt, ...(reset ? { reset } : {}), at: Date.now() - 7200_000 },
      },
    ],
  });

  for (const locale of ["zh-CN", "en-US"]) {
    const ui = mountClientUi({ locale });
    const isZh = locale.startsWith("zh");

    // Current (live) 100% & 95% KEEP warning tone & badges
    const curFull = ui.renderCard(makeSnap(100, futureResetAt));
    assert.equal(findAllowanceTone(curFull.tree), "full");
    assert.match(curFull.text, isZh ? /已用完/ : /Fully used/);

    const curHigh = ui.renderCard(makeSnap(95, futureResetAt));
    assert.equal(findAllowanceTone(curHigh.tree), "high");
    assert.match(curHigh.text, isZh ? /接近用完/ : /Nearly used up/);

    // Expired 100% & 95% drop warning tone & badges, show previous reading + reset passed + percentage intact
    const expFull = ui.renderCard(makeSnap(100, pastResetAt));
    assert.equal(findAllowanceTone(expFull.tree), "stale");
    assert.doesNotMatch(expFull.text, /已用完|Fully used/);
    assert.equal(expFull.text.includes("100%"), true);
    assert.match(expFull.text, isZh ? /上次已用 100%/ : /Last reading: 100% used/);
    assert.match(expFull.text, isZh ? /已过重置时间，待刷新/ : /reset passed, refresh to verify/);

    const expHigh = ui.renderCard(makeSnap(95, pastResetAt));
    assert.equal(findAllowanceTone(expHigh.tree), "stale");
    assert.doesNotMatch(expHigh.text, /接近用完|Nearly used up/);
    assert.equal(expHigh.text.includes("95%"), true);
    assert.match(expHigh.text, isZh ? /上次已用 95%/ : /Last reading: 95% used/);
  }

  // Tool receipt: expired 100% never says 本周免费额度已用, preserves 100%, resetAt, stale: true, and the original reset field
  const tool = quotaTool({
    accountForRequest: () => undefined,
    preferredAccount: () => ({ id: "acc-1", label: "主号" }),
    quotaView: async () => ({ ok: true, usedPct: 100, reset: "12月10日", resetAt: pastResetAt }),
  });
  const expiredOut = await tool.execute({});
  assert.equal(expiredOut.usedPct, 100);
  assert.equal(expiredOut.reset, "12月10日");
  assert.equal(expiredOut.resetAt, pastResetAt);
  assert.equal(expiredOut.stale, true);
  assert.doesNotMatch(expiredOut.summary, /本周免费额度已用/);
  assert.match(expiredOut.summary, /上次记录免费周额度已用 100%/);
  assert.ok(expiredOut.summary.includes(formatResetAt(pastResetAt)));
  assert.match(expiredOut.summary, /已过该重置时刻，待重新核验/);
});

test("Stage 04B #3: muse_quota distinguishes busy-with-cache, busy-without-cache, offline-cache, fresh-cache, and real read failure", async () => {
  const futureResetAt = Date.now() + 2 * 24 * 3600_000;
  const runTool = async (view) => {
    const tool = quotaTool({
      accountForRequest: () => undefined,
      preferredAccount: () => ({ id: "acc-1", label: "主号" }),
      quotaView: async () => view,
    });
    return tool.execute({});
  };

  // 1) Page busy WITH cache (ok: true, status: "cached", cached: true, stale: true) -> must NOT say 读取失败
  const busyCached = await runTool({
    ok: true,
    status: "cached",
    cached: true,
    stale: true,
    usedPct: 24,
    resetAt: futureResetAt,
    reason: "页面正被生成任务占用，显示上次读取结果",
  });
  assert.equal(busyCached.stale, true);
  assert.doesNotMatch(busyCached.summary, /读取失败/);
  assert.match(busyCached.summary, /缓存值/);
  assert.match(busyCached.summary, /页面正被生成任务占用/);
  assert.match(busyCached.summary, /未实时核验/);

  // 2) Page busy WITHOUT cache
  const busyEmpty = await runTool({
    ok: false,
    status: "pending",
    text: "待刷新",
    reason: "页面正被生成任务占用",
  });
  assert.match(busyEmpty.summary, /页面正被生成任务占用/);
  assert.doesNotMatch(busyEmpty.summary, /读取失败/);

  // 3) Real read failure with previous reading -> DOES say 读取失败
  const realFail = await runTool({
    ok: false,
    status: "error",
    offline: false,
    stale: true,
    usedPct: 24,
    resetAt: futureResetAt,
    error: "额度面板没有读到有效的已用百分比。",
  });
  assert.match(realFail.summary, /上次成功值，读取失败/);

  // 4) Offline cached reading -> keeps existing offline wording
  const offline = await runTool({
    ok: false,
    status: "no-window",
    offline: true,
    cached: true,
    stale: true,
    usedPct: 24,
    resetAt: futureResetAt,
  });
  assert.match(offline.summary, /浏览器未运行，显示上次缓存值，未实时核验/);

  // 5) Fresh live-browser cache hit -> keeps 缓存值
  const freshCache = await runTool({
    ok: true,
    status: "ok",
    cached: true,
    usedPct: 24,
    resetAt: futureResetAt,
  });
  assert.match(freshCache.summary, /（缓存值）/);
  assert.doesNotMatch(freshCache.summary, /读取失败/);
});

/* ---------------- Stage 05 Failed-Cache Regression Tests ---------------- */

test("Stage 05: two consecutive muse_quota calls after a failed first read hit cache (1 panel read), keep redacted failure reason, and never claim last good value", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "muse-s05-failcache-"));
  const cleanups = [];
  let registeredQuotaTool;
  const store = new AccountStore(join(home, "muse-media", "state.json"));
  const acc = store.add("主号");
  store.update(acc.id, { status: ACCOUNT_STATUS.READY });

  const services = {
    tools: {
      register(def) {
        if (def.name === "muse_quota") registeredQuotaTool = def;
      },
    },
    webServer: {
      register() {
        return () => {};
      },
    },
    connection: { requestRejection: () => undefined },
  };
  const ctx = {
    get: (name) => services[name],
    inject(names, bind) {
      if (names.every((n) => services[n])) bind(ctx);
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

  let panelReads = 0;
  t.mock.method(MuseBrowser.prototype, "isRunning", () => true);
  t.mock.method(MuseBrowser.prototype, "withPage", async (_id, _opts, fn) =>
    fn({ closed: false, send: async () => ({}) }, undefined),
  );
  t.mock.method(MusePage.prototype, "waitReady", async () => "ready");
  t.mock.method(MusePage.prototype, "readQuota", async () => {
    panelReads += 1;
    throw new Error("Synthetic failure for alice@example.test / 13800138000");
  });

  const first = await registeredQuotaTool.execute({});
  const second = await registeredQuotaTool.execute({});

  assert.equal(panelReads, 1, "second call within 60s must reuse cached failure without re-reading panel");
  for (const out of [first, second]) {
    assert.equal(out.usedPct, undefined);
    assert.match(out.summary, /没有返回可读额度/);
    assert.match(out.summary, /Synthetic failure for/);
    assert.doesNotMatch(out.summary, /alice@example\.test|13800138000/);
    assert.doesNotMatch(out.summary, /上次成功值/);
    assert.notEqual(out.summary, "（缓存值）");
  }
  assert.match(second.summary, /缓存的上次读取失败/);
});

test("Stage 05: busy with cached-error distinguishes no history vs 0% vs non-zero old percentage and redacts reason", async () => {
  const runTool = async (view) => {
    const tool = quotaTool({
      accountForRequest: () => undefined,
      preferredAccount: () => ({ id: "acc-1", label: "主号" }),
      quotaView: async () => view,
    });
    return tool.execute({});
  };

  // 1) Busy + cached-error + NO prior percentage -> no "上次成功值", no fake %, redacts PII
  const busyNoPct = await runTool({
    ok: true,
    cached: true,
    status: "cached-error",
    usedPct: undefined,
    stale: true,
    reason: "页面正被生成任务占用（alice@example.test / 13800138000）",
  });
  assert.equal(busyNoPct.usedPct, undefined);
  assert.match(busyNoPct.summary, /暂无可用额度读数/);
  assert.match(busyNoPct.summary, /页面忙|占用/);
  assert.match(busyNoPct.summary, /未重新核验/);
  assert.match(busyNoPct.summary, /上次读取失败/);
  assert.doesNotMatch(busyNoPct.summary, /上次成功值|\d+%/);
  assert.doesNotMatch(busyNoPct.summary, /alice@example\.test|13800138000/);

  // 2) Busy + cached-error + 0% old percentage -> keeps 0% as old value, notes busy & unverified
  const busyZeroPct = await runTool({
    ok: true,
    cached: true,
    status: "cached-error",
    usedPct: 0,
    stale: true,
    reason: "页面正被生成任务占用，显示上次读取结果",
  });
  assert.equal(busyZeroPct.usedPct, 0);
  assert.match(busyZeroPct.summary, /0%/);
  assert.match(busyZeroPct.summary, /旧值|上次记录/);
  assert.match(busyZeroPct.summary, /页面忙|占用/);
  assert.match(busyZeroPct.summary, /未重新核验/);
  assert.match(busyZeroPct.summary, /上次读取失败/);

  // 3) Busy + cached-error + 42% old percentage
  const busyPrevPct = await runTool({
    ok: true,
    cached: true,
    status: "cached-error",
    usedPct: 42,
    stale: true,
    reason: "页面正被生成任务占用，显示上次读取结果",
  });
  assert.equal(busyPrevPct.usedPct, 42);
  assert.match(busyPrevPct.summary, /上次记录免费周额度已用 42%/);
  assert.match(busyPrevPct.summary, /页面忙/);
  assert.match(busyPrevPct.summary, /旧值/);
});

test("Stage 06: parseQuota DOM parsing handles Used 24%, Used: 24%, 24% used, bounds, decimals, extra-only, mixed ZH/EN, and never confuses remaining", () => {
  // 1) English word orders: "Used 24%", "Used: 24%", "24% used"
  for (const line of ["Used 24%", "Used: 24%", "Used:24%", "24% used", "24 % used", "Used: 24% (76% remaining)", "76% left, Used 24%"]) {
    const parsed = parseQuota(`Usage\nFree plan\nWeekly limit resets on Dec 19\n${line}`);
    assert.equal(parsed.found, true, `must parse weekly line: ${line}`);
    assert.equal(parsed.usedPct, 24, `expected 24 for: ${line}`);
    assert.equal(parsed.reset, "Dec 19");
    assert.equal(parsed.extraUsedPct, undefined);
  }

  // 2) Boundary 0%, 100%, and decimals across weekly and extra
  const zeroAndFull = parseQuota("Usage\nFree plan\nUsed 0%\nExtra usage\nNever expires\nUsed: 100% (0 left)");
  assert.equal(zeroAndFull.found, true);
  assert.equal(zeroAndFull.usedPct, 0);
  assert.equal(zeroAndFull.extraUsedPct, 100);
  assert.equal(zeroAndFull.extraLeft, "0 left");
  assert.equal(zeroAndFull.extraExpires, "never");

  const fullAndDecimal = parseQuota("Usage\nFree plan\nUsed: 100%\nAdditional tokens\n12.5% used (87.5% left)");
  assert.equal(fullAndDecimal.found, true);
  assert.equal(fullAndDecimal.usedPct, 100);
  assert.equal(fullAndDecimal.extraUsedPct, 12.5);
  assert.equal(fullAndDecimal.extraLeft, "87.5% left");

  const decimalWeekly = parseQuota("Usage\nFree plan\nUsed 24.75%");
  assert.equal(decimalWeekly.found, true);
  assert.equal(decimalWeekly.usedPct, 24.75);

  // 3) Invalid / out-of-range / remaining-only values must NEVER be parsed as usedPct
  const badLines = [
    "Used -5%",
    "-5% used",
    "Used 101%",
    "100.5% used",
    "Used NaN%",
    "Used 12.3.4%",
    "12.3.4% used",
    "76% remaining",
    "Remaining: 76%",
    "76% left",
    "剩余 76%",
    "Unused 76%",
    "Not used: 76%",
    "未使用 76%",
  ];
  for (const line of badLines) {
    const parsed = parseQuota(`Usage\nFree plan\n${line}`);
    assert.equal(parsed.found, false, `must reject invalid/remaining line: ${line}`);
    assert.equal(parsed.usedPct, undefined, `must not populate usedPct for: ${line}`);
  }

  // 4) Extra-only panel must NEVER leak extra percentage into weekly usedPct
  const extraOnly = parseQuota("Usage\nExtra usage\nNever expires\nUsed: 18% (82% left)");
  assert.equal(extraOnly.found, false);
  assert.equal(extraOnly.usedPct, undefined);
  assert.equal(extraOnly.extraUsedPct, 18);
  assert.equal(extraOnly.extraLeft, "82% left");

  // 5) Mixed ZH/EN panel keeps weekly and extra cleanly separated
  const mixed = parseQuota(
    "使用情况\nFree plan\n周限额重置时间: 12月19日\nUsed: 24.5%\n额外的使用额度\nNever expires\n12.5% used (剩余 100 个)",
  );
  assert.equal(mixed.found, true);
  assert.equal(mixed.plan, "Free plan");
  assert.equal(mixed.reset, "12月19日");
  assert.equal(mixed.usedPct, 24.5);
  assert.equal(mixed.extraUsedPct, 12.5);
  assert.equal(mixed.extraLeft, "剩余 100 个");
  assert.equal(mixed.extraExpires, "never");
});

test("Stage 06: bare month/day cached quota without resetAt handles cross-year, same-day, past, and future without shifting future dates to last year", async (t) => {
  const runTool = async (view) => {
    const tool = quotaTool({
      accountForRequest: () => undefined,
      preferredAccount: () => ({ id: "acc-1", label: "主号" }),
      quotaView: async () => view,
    });
    return tool.execute({});
  };

  // 1) Cross-year FUTURE: read 2026-12-28 with reset "1月4日", now = 2026-12-30
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 30, 10, 0, 0) });
  const freshCrossYearFuture = await runTool({
    ok: true,
    usedPct: 30,
    reset: "1月4日",
    at: Date.UTC(2026, 11, 28, 10, 0, 0),
  });
  // Trusted fresh reading in future must NOT be shifted to previous year or called past
  assert.match(freshCrossYearFuture.summary, /本周免费额度已用 30%/);
  assert.match(freshCrossYearFuture.summary, /下次重置 1月4日/);
  assert.equal(freshCrossYearFuture.stale, undefined);

  // Offline cached reading of same bare-date future must NOT unconditionally say 下次重置 or 本周免费额度已用
  const cachedCrossYearFuture = await runTool({
    ok: false,
    status: "no-window",
    offline: true,
    cached: true,
    stale: true,
    usedPct: 30,
    reset: "1月4日",
    at: Date.UTC(2026, 11, 28, 10, 0, 0),
  });
  assert.equal(cachedCrossYearFuture.stale, true);
  assert.doesNotMatch(cachedCrossYearFuture.summary, /下次重置|本周免费额度已用|可能已过重置日期/);
  assert.match(cachedCrossYearFuture.summary, /上次读数.*30%/);
  assert.match(cachedCrossYearFuture.summary, /上次记录的重置日期 1月4日（待刷新）/);

  // 2) Cross-year PAST: same reading now observed on 2027-01-05
  t.mock.timers.setTime(Date.UTC(2027, 0, 5, 10, 0, 0));
  const crossYearPast = await runTool({
    ok: true,
    usedPct: 30,
    reset: "1月4日",
    at: Date.UTC(2026, 11, 28, 10, 0, 0),
  });
  assert.equal(crossYearPast.stale, true);
  assert.doesNotMatch(crossYearPast.summary, /下次重置|本周免费额度已用/);
  assert.match(crossYearPast.summary, /上次读数.*30%/);
  assert.match(crossYearPast.summary, /上次记录的重置日期 1月4日（可能已过重置日期，待刷新）/);

  // 3) Same-day: read 2026-12-12 with reset "12月18日", now = 2026-12-18T02:00Z
  t.mock.timers.setTime(Date.UTC(2026, 11, 18, 2, 0, 0));
  const sameDay = await runTool({
    ok: true,
    usedPct: 50,
    reset: "12月18日",
    at: Date.UTC(2026, 11, 12, 10, 0, 0),
  });
  assert.equal(sameDay.stale, true);
  assert.doesNotMatch(sameDay.summary, /下次重置|本周免费额度已用/);
  assert.match(sameDay.summary, /上次记录的重置日期 12月18日（可能已过重置日期，待刷新）/);

  // 4) Past within same year: read 2026-11-01 with reset "11月22日", now = 2026-12-18
  const pastSameYear = await runTool({
    ok: true,
    usedPct: 100,
    reset: "11月22日",
    at: Date.UTC(2026, 10, 1, 10, 0, 0),
  });
  assert.equal(pastSameYear.stale, true);
  assert.doesNotMatch(pastSameYear.summary, /下次重置|本周免费额度已用/);
  assert.match(pastSameYear.summary, /上次记录的重置日期 11月22日（可能已过重置日期，待刷新）/);

  // 5) Future within same year: read 2026-12-18 with reset "12月25日", now = 2026-12-18
  const freshFuture = await runTool({
    ok: true,
    usedPct: 20,
    reset: "12月25日",
    at: Date.UTC(2026, 11, 18, 1, 0, 0),
  });
  assert.match(freshFuture.summary, /本周免费额度已用 20%/);
  assert.match(freshFuture.summary, /下次重置 12月25日/);

  // 6) Client UI (ZH & EN): bare-date cached/past 100% never claims current-week full warning
  for (const locale of ["zh-CN", "en-US"]) {
    const ui = mountClientUi({ locale });
    const quota = { usedPct: 100, reset: "11月22日", at: Date.UTC(2026, 10, 1, 10, 0, 0), stale: true };
    const card = ui.renderCard({
      accounts: [{ id: "acc-1", label: "主号", status: "ready", usable: true, selected: true, quota }],
      history: [],
      settings: {},
    });
    assert.match(card.text, /100%/);
    assert.match(card.text, /上次记录的重置日期|Last recorded reset date/);
    assert.match(card.text, /待刷新|refresh to verify/);
    assert.doesNotMatch(card.text, /已用完|Fully used/);

    const pill = ui.renderPill({
      accounts: [{ id: "acc-1", label: "主号", status: "ready", usable: true, selected: true, quota }],
      quota: { show: true, account: { id: "acc-1", label: "主号", quota } },
    });
    assert.match(pill.text, /上次已用 100%|Last reading: 100% used/);
    assert.match(pill.text, /上次记录的重置日期|Last recorded reset/);
    assert.doesNotMatch(pill.text, /已用完|Fully used/);
  }
});

test("Stage 06: failed quota refresh preserves original reading timestamp and does not break pool staleness or ranking", async (t) => {
  const readAt = Date.UTC(2026, 10, 1, 8, 0, 0); // 2026-11-01
  const nowAt = Date.UTC(2026, 11, 18, 8, 0, 0); // 2026-12-18
  t.mock.timers.enable({ apis: ["Date"], now: nowAt });

  const home = mkdtempSync(join(tmpdir(), "muse-s06-at-"));
  const cleanups = [];
  t.after(async () => {
    try {
      for (const stop of cleanups.reverse()) await stop();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  const stateFile = join(home, "muse-media", "state.json");
  const store = new AccountStore(stateFile);
  const acc = store.add("主号");
  store.update(acc.id, {
    status: ACCOUNT_STATUS.READY,
    quota: {
      usedPct: 85,
      plan: "免费版",
      reset: "11月22日",
      at: readAt,
      stale: false,
    },
  });

  let quotaToolDef;
  let running = true;
  const services = {
    tools: {
      register(def) {
        if (def.name === "muse_quota") quotaToolDef = def;
      },
    },
    webServer: { register: () => () => {} },
    connection: { requestRejection: () => undefined },
  };
  const ctx = {
    get: (name) => services[name],
    inject(names, fn) {
      if (names.every((n) => services[n])) fn(ctx);
    },
    effect(fn) {
      const stop = fn();
      if (typeof stop === "function") cleanups.push(stop);
    },
  };

  t.mock.method(MuseBrowser.prototype, "open", async () => {
    throw new Error("unexpected launch");
  });
  t.mock.method(MuseBrowser.prototype, "isRunning", () => running);
  t.mock.method(MuseBrowser.prototype, "withPage", async (_id, _opts, fn) => fn({ closed: false, send: async () => ({}) }));
  t.mock.method(MusePage.prototype, "waitReady", async () => "ready");
  t.mock.method(MusePage.prototype, "readQuota", async () => {
    throw new Error("panel temporary timeout");
  });

  apply(ctx, { homeDir: home, autoRefreshQuotaSeconds: 0 });

  // 1) Live refresh fails on 2026-12-18 -> MUST preserve original reading timestamp (2026-11-01)
  const failed = await quotaToolDef.execute({});
  assert.equal(failed.usedPct, 85);
  assert.equal(failed.stale, true);
  assert.doesNotMatch(failed.summary, /下次重置|本周免费额度已用/);
  assert.match(failed.summary, /上次记录的重置日期 11月22日（可能已过重置日期，待刷新）/);

  const persisted = new AccountStore(stateFile).load().get(acc.id);
  assert.equal(persisted.quota.at, readAt, "failed refresh must NOT overwrite original reading timestamp quota.at");
  assert.equal(isReadingStale(persisted.quota, new Date(nowAt)), true, "pool staleness must remain true after failed refresh");

  // 2) Subsequent offline check also preserves original reading timestamp
  running = false;
  const offline = await quotaToolDef.execute({});
  assert.equal(offline.usedPct, 85);
  assert.equal(offline.stale, true);
  assert.match(offline.summary, /可能已过重置日期，待刷新/);
  assert.match(offline.summary, /浏览器未运行/);

  // 3) Pool ranking still prioritizes stale account over fresh future account regardless of display wording
  const freshAccount = {
    id: "acc-2",
    label: "次号",
    status: ACCOUNT_STATUS.READY,
    createdAt: readAt,
    quota: { usedPct: 10, reset: "12月25日", at: nowAt },
  };
  const ranked = rankAccounts([freshAccount, persisted], { now: nowAt });
  assert.equal(ranked.ordered[0].id, persisted.id);
});

test("Stage 06D: conservative plan label normalization repairs known mojibake without global transcoding or mutating state.json", async (t) => {
  const freeUtf8 = Buffer.from("免费版", "utf8");
  const freeTradUtf8 = Buffer.from("免費版", "utf8");
  const freeLatin1 = freeUtf8.toString("latin1");
  const freeTradLatin1 = freeTradUtf8.toString("latin1");
  const freeCp1252 = "å…\u008dè´¹ç‰ˆ";
  const freeGb = new TextDecoder("gb18030").decode(freeUtf8);
  const freeTradGb = new TextDecoder("gb18030").decode(freeTradUtf8);
  const unknownGarbled = Buffer.from("未知奇怪套餐", "utf8").toString("latin1");

  // 1) Pure helper: lossless recovery for known plans only
  assert.equal(normalizePlanLabel(freeLatin1), "免费版");
  assert.equal(normalizePlanLabel(freeCp1252), "免费版");
  assert.equal(normalizePlanLabel(freeGb), "免费版");
  assert.equal(normalizePlanLabel(freeGb.slice(0, -1)), "免费版");
  assert.equal(normalizePlanLabel(freeTradLatin1), "免費版");
  assert.equal(normalizePlanLabel(freeTradGb), "免費版");

  // 2) Clean ASCII & normal non-ASCII preserved verbatim
  for (const clean of ["免费版", "免費版", "Pro", "Free plan", "無料プラン", "Édition Pro", "自定义高级方案"]) {
    assert.equal(normalizePlanLabel(clean), clean, `must keep clean plan verbatim: ${clean}`);
  }

  // 3) Unknown garbled text is NOT globally transcoded; fallback candidate wins
  assert.equal(normalizePlanLabel(unknownGarbled), undefined);
  assert.equal(normalizePlanLabel("bad\ufffdplan"), undefined);
  assert.equal(pickTrustedPlan(unknownGarbled, "Pro"), "Pro");
  assert.equal(pickTrustedPlan(freeCp1252, "Free"), "免费版");

  // The complete panel parser must repair the original bytes before NFKC.
  for (const plan of [freeLatin1, freeCp1252, freeGb, "免费版", "Ｐｒｏ", unknownGarbled]) {
    const panel = ["Team", "使用情况", plan, "周限额重置时间：12月19日", "已使用 ２７％", "升级", "Plus"].join("\n");
    const reading = parseQuota(panel);
    assert.equal(reading.plan, plan === unknownGarbled ? undefined : plan === "Ｐｒｏ" ? "Pro" : "免费版");
    assert.equal(reading.usedPct, 27);
    assert.equal(reading.reset, "12月19日");
  }
  assert.equal(parseQuota(freeCp1252 + "\nUsed 24%").plan, "免费版");

  // 4) Structured payload & mergeQuotaReadings prefer repaired/clean plan
  const structured = parseQuotaFromSubscriptionPayload(JSON.stringify({
    subscription: {
      usageRowLabel: unknownGarbled,
      tier: { name: "Pro" },
      usage: { percentUsed: 24, resetsAt: 1797696000 },
    },
  }));
  assert.equal(structured.found, true);
  assert.equal(structured.plan, "Pro");

  const merged = mergeQuotaReadings(
    { found: true, usedPct: 24, plan: unknownGarbled },
    { found: true, usedPct: 24, plan: freeCp1252 },
  );
  assert.equal(merged.plan, "免费版");

  // 5) pickPublicQuota, muse_quota, and client.js (card & pill) render repaired plan cleanly without mutating state.json
  const home = mkdtempSync(join(tmpdir(), "muse-s06d-plan-"));
  const cleanups = [];
  t.after(async () => {
    try {
      for (const stop of cleanups.reverse()) await stop();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
  const stateFile = join(home, "muse-media", "state.json");
  const readAt = Date.UTC(2026, 11, 15, 8, 0, 0);
  const futureResetAt = Date.now() + 3 * 24 * 3600_000;
  const store = new AccountStore(stateFile);
  const acc = store.add("主号");
  store.update(acc.id, {
    status: ACCOUNT_STATUS.READY,
    quota: { usedPct: 24, plan: freeCp1252, resetAt: futureResetAt, at: readAt, stale: false },
  });
  const rawDiskBefore = readFileSync(stateFile, "utf8");

  let quotaToolDef;
  const routes = new Map();
  const services = {
    tools: { register(def) { if (def.name === "muse_quota") quotaToolDef = def; } },
    webServer: { register(def) { routes.set(def.path, def.handler); return () => {}; } },
    connection: { requestRejection: () => undefined },
  };
  const ctx = {
    get: (name) => services[name],
    inject(names, fn) { if (names.every((n) => services[n])) fn(ctx); },
    effect(fn) { const stop = fn(); if (typeof stop === "function") cleanups.push(stop); },
  };
  t.mock.method(MuseBrowser.prototype, "isRunning", () => false);
  apply(ctx, { homeDir: home, autoRefreshQuotaSeconds: 0 });

  // Offline muse_quota -> returns repaired "免费版", preserves exact at/usedPct/resetAt, leaves state.json untouched
  const receipt = await quotaToolDef.execute({});
  assert.equal(receipt.plan, "免费版");
  assert.equal(receipt.usedPct, 24);
  assert.equal(receipt.resetAt, futureResetAt);
  assert.match(receipt.summary, /免费版/);
  assert.equal(readFileSync(stateFile, "utf8"), rawDiskBefore, "reading/displaying must not mutate historical state.json");

  // HTTP /accounts snapshot -> repaired plan & untouched timestamps
  let snap;
  await routes.get("/plugins/dsh-muse-media/accounts")(
    { method: "GET", url: "/plugins/dsh-muse-media/accounts", headers: { host: "localhost" }, socket: { localAddress: "127.0.0.1", remoteAddress: "127.0.0.1" } },
    { setHeader() {}, end(d) { snap = JSON.parse(d); } },
  );
  assert.equal(snap.accounts[0].quota.plan, "免费版");
  assert.equal(snap.accounts[0].quota.at, readAt);
  assert.equal(pickPublicQuota({ plan: unknownGarbled, usedPct: 10 }).plan, undefined);

  // client.js UI direct render of raw historical garbled plan (CP1252, GB18030, and unknown)
  const ui = mountClientUi({ locale: "zh-CN" });
  for (const rawPlan of [freeCp1252, freeGb]) {
    const q = { usedPct: 24, plan: rawPlan, resetAt: futureResetAt, at: readAt };
    const card = ui.renderCard({ accounts: [{ id: "acc-1", label: "主号", status: "ready", usable: true, selected: true, quota: q }], history: [], settings: {} });
    const pill = ui.renderPill({ accounts: [{ id: "acc-1", label: "主号", status: "ready", usable: true, selected: true, quota: q }], quota: { show: true, account: { id: "acc-1", label: "主号", quota: q } } });
    assert.match(card.text, /免费版/);
    assert.match(pill.text, /免费版/);
  }
  const unknownQ = { usedPct: 24, plan: unknownGarbled, resetAt: futureResetAt, at: readAt };
  const unknownCard = ui.renderCard({ accounts: [{ id: "acc-1", label: "主号", status: "ready", usable: true, selected: true, quota: unknownQ }], history: [], settings: {} });
  assert.doesNotMatch(unknownCard.text, /[\u0080-\u009f\ufffd]/);
});
