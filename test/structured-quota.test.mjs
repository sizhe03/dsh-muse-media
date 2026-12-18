/**
 * Stage 02 structured quota reading tests.
 *
 * Covers:
 * - Bounded, safe parsing of synthetic JSON & Next.js Flight subscription payloads
 * - Weekly vs top-up separation and refusal to convert opaque units to tokens
 * - Reset timestamp unit/range validation (`resetAt` ms vs legacy `reset` strings)
 * - Pool ranking, staleness, cross-year/timezone/same-day-hour/cooldown rules
 * - Simulated CDP `MusePage.readQuota` network+DOM race, fallback, isolation, and cleanup
 * - Runtime integration (`index.js`, `lib/http.js`, `lib/tools.js`): no stale `resetAt`
 *   carryover, account switch isolation, and strict public quota field sanitization
 * - Isolated real Chrome local-page simulation via `Fetch.enable` (synthetic data only;
 *   NOT live upstream verification)
 */

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CdpConnection, CdpPage } from "../lib/cdp.js";
import {
  MAX_SUBSCRIPTION_BODY_BYTES,
  isQuotaCandidateRequest,
  isQuotaCandidateResponse,
  mergeQuotaReadings,
  normalizeResetTimestamp,
  parseQuotaFromSubscriptionPayload,
  pickPublicQuota,
} from "../lib/quota.js";
import { MusePage } from "../lib/muse.js";
import { ACCOUNT_STATUS, AccountStore } from "../lib/store.js";
import {
  cooldownPatch,
  eligibility,
  isReadingStale,
  parseResetInstant,
  quotaResetInstant,
  rankAccounts,
} from "../lib/pool.js";
import { MuseBrowser } from "../lib/browser.js";
import { apply } from "../index.js";

function syntheticSubscription(overrides = {}) {
  return {
    success: true,
    subscription: {
      subscriptionType: "FREE",
      tier: { tierId: "tier_free", name: "Muse 免费版", tierCode: "FREE", isPaid: false },
      usage: {
        state: "METERED",
        percentUsed: 24,
        resetsAt: 1797696000, // 2026-12-19T16:00:00.000Z (Unix seconds)
        quotaStatus: "SUFFICIENT",
      },
      statusSubtitle: "周限额重置时间：12月19日",
      usageRowLabel: "免费版",
      usageRowValueLabel: "已使用 24%",
      topupBalance: 40000000,
      topupTotal: 40000000,
      topupRowLabel: "额外的使用额度",
      topupRowValueLabel: "已使用 0%（剩余 10 亿个词元）",
      ...overrides,
    },
  };
}

function makeFlightPayload(obj) {
  return [
    '0:["$@1",["synthetic",null]]',
    '2:I[101,["chunks/app.js"],"default"]',
    `1:${JSON.stringify(obj)}`,
  ].join("\n");
}

function createFakeCdpPage({ steps = {}, responseBodies = new Map(), onSend } = {}) {
  const listeners = new Map();
  const calls = [];
  const state = {
    closed: false,
    closeReason: undefined,
    networkEnableCalls: 0,
    networkDisableCalls: 0,
    escapeKeyCount: 0,
    mouseClicks: [],
  };

  const page = {
    get closed() {
      return state.closed;
    },
    get closeReason() {
      return state.closeReason;
    },
    on(method, cb) {
      const set = listeners.get(method) ?? new Set();
      set.add(cb);
      listeners.set(method, set);
      return () => {
        const cur = listeners.get(method);
        if (!cur) return;
        cur.delete(cb);
        if (cur.size === 0) listeners.delete(method);
      };
    },
    async js(expression) {
      const stepMatch = /\(\.\.\.\["(entry|item|menu|dialog)"\]\)/.exec(String(expression ?? ""));
      const step = stepMatch?.[1];
      const handler = step ? steps[step] : undefined;
      return typeof handler === "function" ? await handler() : handler;
    },
    async send(method, params = {}) {
      calls.push({ method, params });
      if (onSend) {
        const custom = await onSend(method, params, emit);
        if (custom !== undefined) return custom;
      }
      if (method === "Network.enable") {
        state.networkEnableCalls += 1;
        return {};
      }
      if (method === "Network.disable") {
        state.networkDisableCalls += 1;
        return {};
      }
      if (method === "Network.getResponseBody") {
        const entry = responseBodies.get(params.requestId);
        if (entry instanceof Error) throw entry;
        if (typeof entry === "function") return await entry(params);
        if (entry !== undefined) return entry;
        throw new Error("no response body");
      }
      if (method === "Input.dispatchMouseEvent") {
        if (params.type === "mouseReleased") state.mouseClicks.push({ x: params.x, y: params.y });
        return {};
      }
      if (method === "Input.dispatchKeyEvent") {
        if (params.key === "Escape" && params.type === "keyDown") state.escapeKeyCount += 1;
        return {};
      }
      if (method === "Runtime.evaluate") {
        const expr = String(params.expression ?? "");
        const stepMatch = /,\s*"(entry|item|menu|dialog)"\s*\)/.exec(expr);
        const step = stepMatch?.[1];
        const handler = step ? steps[step] : undefined;
        const value = typeof handler === "function" ? await handler() : handler;
        return { result: { value } };
      }
      return {};
    },
  };

  const emit = (method, params) => {
    const set = listeners.get(method);
    if (!set) return;
    for (const cb of [...set]) cb(params);
  };

  const listenerCount = (method) => {
    if (method) return listeners.get(method)?.size ?? 0;
    let total = 0;
    for (const set of listeners.values()) total += set.size;
    return total;
  };

  return { page, emit, calls, state, listenerCount };
}

function createRuntimeHarness(t, accounts = []) {
  const home = mkdtempSync(join(tmpdir(), "muse-stage02-"));
  const routes = new Map();
  const cleanups = [];
  let quotaToolDef;

  if (accounts.length > 0) {
    const store = new AccountStore(join(home, "muse-media", "state.json"));
    for (const acc of accounts) {
      const created = store.add(acc.label);
      const patch = { ...acc };
      delete patch.label;
      store.update(created.id, patch);
    }
  }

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

  const invokeRoute = async (method, path, { query = {}, body } = {}) => {
    const handler = routes.get(path);
    assert.ok(handler, `missing route ${path}`);
    const qs = new URLSearchParams(query).toString();
    const url = qs ? `${path}?${qs}` : path;
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), "utf8");
    const req = {
      method,
      url,
      headers: { host: "127.0.0.1", "content-type": "application/json" },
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
    return { statusCode: res.statusCode, json: text ? JSON.parse(text) : undefined };
  };

  return { home, quotaToolDef, invokeRoute };
}

/* ---------------- 1. Parser & Timestamp Validation ---------------- */

test("Stage 02: parseQuotaFromSubscriptionPayload parses valid Flight and JSON payloads, including 0% and 100%", () => {
  const flight = makeFlightPayload(syntheticSubscription());
  const parsed = parseQuotaFromSubscriptionPayload(flight);
  assert.equal(parsed.found, true);
  assert.equal(parsed.source, "network");
  assert.equal(parsed.scope, "weekly");
  assert.equal(parsed.usedPct, 24);
  assert.equal(parsed.resetAt, 1797696000_000);
  assert.equal(parsed.plan, "免费版");
  assert.equal(parsed.reset, "12月19日");
  assert.equal(parsed.extraUsedPct, 0);
  assert.equal(parsed.extraLeft, "剩余 10 亿个词元");
  assert.equal("raw" in parsed, false);
  assert.equal("identity" in parsed, false);

  // Boundary weekly percentages 0 and 100 are both valid
  const zero = parseQuotaFromSubscriptionPayload(
    JSON.stringify(
      syntheticSubscription({
        usage: { state: "METERED", percentUsed: 0, resetsAt: 1797696000 },
        usageRowLabel: undefined,
      }),
    ),
  );
  assert.equal(zero.found, true);
  assert.equal(zero.usedPct, 0);
  assert.equal(zero.plan, "Muse 免费版"); // falls back to tier.name

  const full = parseQuotaFromSubscriptionPayload(
    JSON.stringify(
      syntheticSubscription({
        usage: { state: "METERED", percentUsed: 100, resetsAt: 1797696000000 },
      }),
    ),
  );
  assert.equal(full.found, true);
  assert.equal(full.usedPct, 100);
  assert.equal(full.resetAt, 1797696000000);
});

test("Stage 02: weekly and top-up remain strictly separated; opaque units never convert to tokens; null is never 0", () => {
  // Ratio from topupBalance/topupTotal when topupRowValueLabel is absent -> dimensionless % only, never fabricated token text
  const ratioOnly = parseQuotaFromSubscriptionPayload(
    JSON.stringify(
      syntheticSubscription({
        usage: { state: "METERED", percentUsed: 15, resetsAt: 1797696000 },
        topupBalance: 30000000,
        topupTotal: 40000000,
        topupRowValueLabel: undefined,
      }),
    ),
  );
  assert.equal(ratioOnly.found, true);
  assert.equal(ratioOnly.usedPct, 15);
  assert.equal(ratioOnly.extraUsedPct, 25);
  assert.equal(ratioOnly.extraLeft, undefined);

  // Null/missing extra fields must stay undefined, never 0
  const nullExtra = parseQuotaFromSubscriptionPayload(
    JSON.stringify(
      syntheticSubscription({
        usage: { state: "METERED", percentUsed: 42, resetsAt: null },
        topupBalance: null,
        topupTotal: null,
        topupRowValueLabel: null,
      }),
    ),
  );
  assert.equal(nullExtra.found, true);
  assert.equal(nullExtra.usedPct, 42);
  assert.equal(nullExtra.resetAt, undefined);
  assert.equal(nullExtra.extraUsedPct, undefined);
  assert.equal(nullExtra.extraLeft, undefined);

  // Out-of-range topupBalance > topupTotal must not produce negative extraUsedPct
  const badExtra = parseQuotaFromSubscriptionPayload(
    JSON.stringify(
      syntheticSubscription({
        usage: { state: "METERED", percentUsed: 33, resetsAt: 1797696000 },
        topupBalance: 50000000,
        topupTotal: 40000000,
        topupRowValueLabel: undefined,
      }),
    ),
  );
  assert.equal(badExtra.found, true);
  assert.equal(badExtra.usedPct, 33);
  assert.equal(badExtra.extraUsedPct, undefined);
});

test("Stage 02: parser rejects out-of-range, wrong-type, error, unattributed, oversized, spoofed-T-chunk, and conflicting payloads", () => {
  const badSamples = [
    "",
    "not json at all",
    "(() => { globalThis.__stage02Exec = true; return {}; })()",
    JSON.stringify({ success: false, subscription: syntheticSubscription().subscription }),
    JSON.stringify({ success: true, error: "denied", subscription: syntheticSubscription().subscription }),
    JSON.stringify(syntheticSubscription({ usage: { percentUsed: -1, resetsAt: 1797696000 } })),
    JSON.stringify(syntheticSubscription({ usage: { percentUsed: 101, resetsAt: 1797696000 } })),
    JSON.stringify(syntheticSubscription({ usage: { percentUsed: "24", resetsAt: 1797696000 } })),
    JSON.stringify(syntheticSubscription({ usage: { percentUsed: null, resetsAt: 1797696000 } })),
    JSON.stringify(syntheticSubscription({ usage: { percentUsed: true, resetsAt: 1797696000 } })),
    // Unrelated object with bare `usage.percentUsed` and no subscription context
    JSON.stringify({ telemetry: { usage: { percentUsed: 55 } } }),
    // Flight error chunk
    '0:["$@1"]\n1:E{"digest":"NEXT_ERROR","message":"failed"}\n',
    // Flight error chunk mixed with subscription row
    `1:E{"digest":"ERR"}\n2:${JSON.stringify(syntheticSubscription())}`,
  ];
  for (const sample of badSamples) {
    const res = parseQuotaFromSubscriptionPayload(sample);
    assert.equal(res.found, false, `should reject: ${sample.slice(0, 80)}`);
  }
  assert.equal(globalThis.__stage02Exec, undefined);

  // Spoofed Flight row hidden inside a `T<hexLen>,` raw text chunk must be skipped
  const spoofInner = `chat line\n1:${JSON.stringify(syntheticSubscription({ usage: { percentUsed: 88, resetsAt: 1797696000 } }))}\n`;
  const hexLen = Buffer.byteLength(spoofInner, "utf8").toString(16);
  const flightWithTextChunk = `0:T${hexLen},${spoofInner}`;
  assert.equal(parseQuotaFromSubscriptionPayload(flightWithTextChunk).found, false);

  // Oversized payload rejected
  const oversized = "1:" + " ".repeat(MAX_SUBSCRIPTION_BODY_BYTES + 32);
  assert.equal(parseQuotaFromSubscriptionPayload(oversized).found, false);

  // Identical duplicate candidates deduplicate cleanly
  const dupFlight = [
    `1:${JSON.stringify(syntheticSubscription())}`,
    `2:${JSON.stringify(syntheticSubscription())}`,
  ].join("\n");
  const dupRes = parseQuotaFromSubscriptionPayload(dupFlight);
  assert.equal(dupRes.found, true);
  assert.equal(dupRes.usedPct, 24);

  // Conflicting candidates (different usedPct or different resetAt) are rejected
  const conflictPct = [
    `1:${JSON.stringify(syntheticSubscription({ usage: { percentUsed: 24, resetsAt: 1797696000 } }))}`,
    `2:${JSON.stringify(syntheticSubscription({ usage: { percentUsed: 52, resetsAt: 1797696000 } }))}`,
  ].join("\n");
  const conflictPctRes = parseQuotaFromSubscriptionPayload(conflictPct);
  assert.equal(conflictPctRes.found, false);
  assert.equal(conflictPctRes.conflict, true);

  const conflictReset = [
    `1:${JSON.stringify(syntheticSubscription({ usage: { percentUsed: 24, resetsAt: 1797696000 } }))}`,
    `2:${JSON.stringify(syntheticSubscription({ usage: { percentUsed: 24, resetsAt: 1797782400 } }))}`,
  ].join("\n");
  const conflictResetRes = parseQuotaFromSubscriptionPayload(conflictReset);
  assert.equal(conflictResetRes.found, false);
  assert.equal(conflictResetRes.conflict, true);
});

test("Stage 02: normalizeResetTimestamp validates units, zones, leap years, and bounds", () => {
  // Unix seconds -> ms
  assert.equal(normalizeResetTimestamp(1797696000), 1797696000_000);
  // Epoch ms -> ms
  assert.equal(normalizeResetTimestamp(1797696000_000), 1797696000_000);
  // ISO-8601 with explicit timezone offset
  assert.equal(normalizeResetTimestamp("2026-12-19T16:00:00Z"), 1797696000_000);
  assert.equal(normalizeResetTimestamp("2026-12-20T00:00:00+08:00"), 1797696000_000);

  // Invalid / ambiguous / out-of-range inputs
  const invalidValues = [
    0,
    -1,
    60,
    12345,
    17976960000, // 11 digits: ambiguous unit
    1797696000000000, // microseconds: out of range
    1797696000.5, // non-integer
    "1797696000", // numeric string without ISO format
    "12月19日", // bare date without time/zone
    "2026-02-29T00:00:00Z", // invalid leap day in 2026
    "2026-12-19T25:00:00Z", // invalid hour
    true,
    null,
    undefined,
    Number.NaN,
    Number.POSITIVE_INFINITY,
  ];
  for (const val of invalidValues) {
    assert.equal(normalizeResetTimestamp(val), undefined, `should reject timestamp ${String(val)}`);
  }

  // Corrupt resetsAt inside payload never poisons resetAt
  const corruptReset = parseQuotaFromSubscriptionPayload(
    JSON.stringify(syntheticSubscription({ usage: { percentUsed: 19, resetsAt: -500 } })),
  );
  assert.equal(corruptReset.found, true);
  assert.equal(corruptReset.usedPct, 19);
  assert.equal(corruptReset.resetAt, undefined);
});

test("Stage 02: mergeQuotaReadings prioritizes network, fills optional DOM fields, and keeps identity DOM-only", () => {
  const net = {
    found: true,
    source: "network",
    scope: "weekly",
    usedPct: 0,
    resetAt: 1797696000_000,
    extraUsedPct: 0,
  };
  const dom = {
    found: true,
    usedPct: 24,
    plan: "免费版",
    reset: "12月19日",
    extraUsedPct: 50,
    extraLeft: "剩余 10 亿个词元",
    extraExpires: "never",
    identity: { email: "dom-user@example.test", source: "settings-dialog" },
  };
  const merged = mergeQuotaReadings(net, dom);
  assert.equal(merged.source, "network");
  assert.equal(merged.usedPct, 0); // 0% from network is preserved, never overwritten by DOM
  assert.equal(merged.extraUsedPct, 0); // 0% from network is preserved
  assert.equal(merged.resetAt, 1797696000_000);
  assert.equal(merged.plan, "免费版");
  assert.equal(merged.reset, "12月19日");
  assert.equal(merged.extraLeft, "剩余 10 亿个词元");
  assert.equal(merged.extraExpires, "never");
  assert.deepEqual(merged.identity, dom.identity);

  // Fallback to DOM when network failed
  const domOnly = mergeQuotaReadings({ found: false }, dom);
  assert.equal(domOnly.found, true);
  assert.equal(domOnly.source, "dom");
  assert.equal(domOnly.usedPct, 24);
});

/* ---------------- 2. Pool, Store & Cooldown Exact Reset Logic ---------------- */

test("Stage 02: pool ranking, staleness, cross-year, timezone, same-day hours, and cooldown recheck rules", () => {
  // Invalid non-leap Feb 29 rejected by parseResetInstant
  assert.equal(parseResetInstant("2026-02-29T00:00:00Z"), undefined);
  assert.equal(parseResetInstant("2024-02-29T00:00:00Z"), Date.UTC(2024, 1, 29, 0, 0, 0));

  // Same-day different reset hours: A resets 08:00Z, B resets 20:00Z on Dec 19
  const dec18 = Date.UTC(2026, 11, 18, 12, 0, 0);
  const dec19Morning = Date.UTC(2026, 11, 19, 8, 0, 0);
  const dec19Noon = Date.UTC(2026, 11, 19, 12, 0, 0);
  const dec19Evening = Date.UTC(2026, 11, 19, 20, 0, 0);

  const accA = {
    id: "acc-a",
    label: "A",
    status: ACCOUNT_STATUS.READY,
    createdAt: 1000,
    quota: { usedPct: 10, reset: "12月19日", resetAt: dec19Morning, at: dec18 },
  };
  const accB = {
    id: "acc-b",
    label: "B",
    status: ACCOUNT_STATUS.READY,
    createdAt: 2000,
    quota: { usedPct: 50, reset: "12月19日", resetAt: dec19Evening, at: dec18 },
  };
  const accLegacy = {
    id: "acc-legacy",
    label: "Legacy",
    status: ACCOUNT_STATUS.READY,
    createdAt: 3000,
    quota: { usedPct: 40, reset: "12月20日", at: dec18 },
  };

  // On Dec 18: A (Dec 19 08:00Z) < B (Dec 19 20:00Z) < Legacy (Dec 20 00:00Z)
  const rankedBefore = rankAccounts([accLegacy, accB, accA], { now: dec18 });
  assert.deepEqual(
    rankedBefore.ordered.map((a) => a.id),
    ["acc-a", "acc-b", "acc-legacy"],
  );

  // At Dec 19 12:00Z: A has passed its 08:00Z reset -> STALE; B (20:00Z) is still FRESH!
  assert.equal(isReadingStale(accA.quota, new Date(dec19Noon)), true);
  assert.equal(isReadingStale(accB.quota, new Date(dec19Noon)), false);

  // Cross-year exact resetAt: Dec 28 reading resetting Jan 4, 2027 16:00Z
  const dec28 = Date.UTC(2026, 11, 28, 0, 0, 0);
  const jan4 = Date.UTC(2027, 0, 4, 16, 0, 0);
  const crossYearQuota = { usedPct: 20, reset: "1月4日", resetAt: jan4, at: dec28 };
  assert.equal(isReadingStale(crossYearQuota, new Date(Date.UTC(2027, 0, 4, 15, 59, 0))), false);
  assert.equal(isReadingStale(crossYearQuota, new Date(Date.UTC(2027, 0, 4, 16, 0, 0))), true);

  // Invalid resetAt falls back cleanly to legacy `reset` string
  const corruptResetAt = { usedPct: 20, reset: "12月20日", resetAt: -1, at: dec18 };
  assert.equal(quotaResetInstant(corruptResetAt, new Date(dec18)), Date.UTC(2026, 11, 20));
  assert.equal(isReadingStale(corruptResetAt, new Date(dec19Noon)), false);

  // Cooldown expiry with exact resetAt still requires recheck (`usable: false, needsRecheck: true`)
  const cooled = {
    id: "acc-cooled",
    label: "Cooled",
    status: ACCOUNT_STATUS.READY,
    ...cooldownPatch({ reason: "本周额度耗尽", resetAt: dec19Morning, raw: "12月19日", at: dec18 }),
  };
  const beforeExpiry = eligibility(cooled, dec19Morning - 1000);
  assert.equal(beforeExpiry.usable, false);
  assert.equal(beforeExpiry.needsRecheck, false);

  const afterExpiry = eligibility(cooled, dec19Morning + 1000);
  assert.equal(afterExpiry.usable, false);
  assert.equal(afterExpiry.needsRecheck, true);
});

test("Stage 02: AccountStore persists valid resetAt, ignores corrupt resetAt, and loads legacy records", () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-store-s02-"));
  try {
    const file = join(dir, "state.json");
    const store = new AccountStore(file);
    const acc1 = store.add("Slot 1");
    store.update(acc1.id, {
      status: ACCOUNT_STATUS.READY,
      quota: { usedPct: 24, reset: "12月19日", resetAt: 1797696000_000, at: 1797600000_000 },
    });
    const acc2 = store.add("Slot 2");
    store.update(acc2.id, {
      status: ACCOUNT_STATUS.READY,
      quota: { usedPct: 10, reset: "12月20日", resetAt: 123, at: 1797600000_000 }, // invalid seconds/corrupt
    });

    const reloaded = new AccountStore(file);
    assert.equal(reloaded.get(acc1.id).quota.resetAt, 1797696000_000);
    assert.equal(reloaded.get(acc2.id).quota.resetAt, undefined);
    assert.equal(reloaded.get(acc2.id).quota.reset, "12月20日");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------- 3. Simulated CDP Request Filter & MusePage.readQuota ---------------- */

test("Stage 02: request and response filters enforce origin, path, method, status, MIME, and size", () => {
  assert.equal(isQuotaCandidateRequest({ method: "POST", url: "https://muse.ai/" }), true);
  assert.equal(isQuotaCandidateRequest({ method: "POST", url: "https://muse.ai/thread/new" }), true);
  assert.equal(isQuotaCandidateRequest({ method: "POST", url: "https://muse.ai/thread/abc-123" }), true);
  assert.equal(isQuotaCandidateRequest({ method: "POST", url: "https://muse.ai/api/subscription" }), true);

  assert.equal(isQuotaCandidateRequest({ method: "GET", url: "https://muse.ai/" }), false);
  assert.equal(isQuotaCandidateRequest({ method: "POST", url: "http://muse.ai/" }), false);
  assert.equal(isQuotaCandidateRequest({ method: "POST", url: "https://evil.muse.ai/" }), false);
  assert.equal(isQuotaCandidateRequest({ method: "POST", url: "https://example.invalid/" }), false);
  assert.equal(isQuotaCandidateRequest({ method: "POST", url: "https://muse.ai/api/chat" }), false);
  assert.equal(isQuotaCandidateRequest({ method: "POST", url: "https://muse.ai/login" }), false);

  assert.equal(
    isQuotaCandidateResponse({ url: "https://muse.ai/", status: 200, mimeType: "text/x-component", encodedDataLength: 512 }),
    true,
  );
  assert.equal(
    isQuotaCandidateResponse({ url: "https://muse.ai/thread/new", status: 200, mimeType: "application/json", encodedDataLength: 512 }),
    true,
  );
  assert.equal(
    isQuotaCandidateResponse({ url: "https://muse.ai/", status: 200, headers: { "Content-Type": "text/plain; charset=utf-8" } }),
    true,
  );
  assert.equal(isQuotaCandidateResponse({ status: 200, mimeType: "text/x-component" }), false); // missing URL rejected
  assert.equal(isQuotaCandidateResponse({ url: "https://example.invalid/", status: 200, mimeType: "text/x-component" }), false);
  assert.equal(isQuotaCandidateResponse({ url: "https://muse.ai/login", status: 200, mimeType: "text/x-component" }), false);
  assert.equal(isQuotaCandidateResponse({ url: "https://muse.ai/api/chat", status: 200, mimeType: "application/json" }), false);
  assert.equal(isQuotaCandidateResponse({ url: "https://muse.ai/", status: 500, mimeType: "text/x-component" }), false);
  assert.equal(isQuotaCandidateResponse({ url: "https://muse.ai/", status: 200, mimeType: "text/html" }), false);
  assert.equal(isQuotaCandidateResponse({ url: "https://muse.ai/", status: 200, mimeType: "image/png" }), false);
  assert.equal(
    isQuotaCandidateResponse({
      url: "https://muse.ai/",
      status: 200,
      mimeType: "application/json",
      encodedDataLength: MAX_SUBSCRIPTION_BODY_BYTES + 1,
    }),
    false,
  );
});

test("Stage 02 simulated CDP: network succeeds when DOM wording is unparseable", async () => {
  const bodies = new Map([
    ["req-1", { body: makeFlightPayload(syntheticSubscription({ usage: { percentUsed: 31, resetsAt: 1797696000 } })), base64Encoded: false }],
  ]);
  const fake = createFakeCdpPage({
    responseBodies: bodies,
    steps: {
      entry: { x: 10, y: 10 },
      item: { x: 20, y: 20 },
      menu: "",
      dialog: "Redesigned Settings Panel\nNo old percentage wording here",
    },
    onSend(method, params, emit) {
      if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased" && params.x === 20) {
        setTimeout(() => {
          emit("Network.requestWillBeSent", {
            requestId: "req-1",
            request: { method: "POST", url: "https://muse.ai/" },
          });
          emit("Network.responseReceived", {
            requestId: "req-1",
            response: { url: "https://muse.ai/", status: 200, mimeType: "text/x-component", encodedDataLength: 400 },
          });
          emit("Network.loadingFinished", { requestId: "req-1", encodedDataLength: 400 });
        }, 20);
      }
      return undefined;
    },
  });

  const musePage = new MusePage(fake.page);
  const result = await musePage.readQuota({ timeoutMs: 8_000 });
  assert.equal(result.found, true);
  assert.equal(result.source, "network");
  assert.equal(result.usedPct, 31);
  assert.equal(result.resetAt, 1797696000_000);
  assert.equal(result.plan, "免费版");
  assert.equal(fake.listenerCount(), 0);
  assert.equal(fake.state.escapeKeyCount > 0, true);
});

test("Stage 02 simulated CDP: DOM succeeds quickly when network fails, returns 500, or hangs (never waits out timeout)", async () => {
  // Case A: Network returns 500 -> immediate DOM fallback
  const fake500 = createFakeCdpPage({
    steps: {
      entry: { x: 10, y: 10 },
      item: { x: 20, y: 20 },
      menu: "",
      dialog: "使用情况\n免费版\n周限额重置时间：12月19日\n已使用 44%",
    },
    onSend(method, params, emit) {
      if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased" && params.x === 20) {
        emit("Network.requestWillBeSent", {
          requestId: "req-500",
          request: { method: "POST", url: "https://muse.ai/" },
        });
        emit("Network.responseReceived", {
          requestId: "req-500",
          response: { url: "https://muse.ai/", status: 500, mimeType: "text/x-component" },
        });
      }
      return undefined;
    },
  });

  const startA = Date.now();
  const resA = await new MusePage(fake500.page).readQuota({ timeoutMs: 20_000 });
  assert.equal(resA.found, true);
  assert.equal(resA.source, "dom");
  assert.equal(resA.usedPct, 44);
  assert.ok(Date.now() - startA < 2_500, "DOM fallback must not wait out total timeout");
  assert.equal(fake500.listenerCount(), 0);

  // Case B: Candidate request starts and hangs forever -> DOM still returns after short bounded grace
  const fakeHung = createFakeCdpPage({
    steps: {
      entry: { x: 10, y: 10 },
      item: { x: 20, y: 20 },
      menu: "",
      dialog: "使用情况\n免费版\n周限额重置时间：12月19日\n已使用 58%",
    },
    onSend(method, params, emit) {
      if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased" && params.x === 20) {
        emit("Network.requestWillBeSent", {
          requestId: "req-hung",
          request: { method: "POST", url: "https://muse.ai/" },
        });
      }
      return undefined;
    },
  });

  const startB = Date.now();
  const resB = await new MusePage(fakeHung.page).readQuota({ timeoutMs: 20_000 });
  assert.equal(resB.found, true);
  assert.equal(resB.source, "dom");
  assert.equal(resB.usedPct, 58);
  assert.ok(Date.now() - startB < 3_000, "DOM fallback must finish after short grace even when network hangs");
  assert.equal(fakeHung.listenerCount(), 0);
});

test("Stage 02 simulated CDP: both channels failing throws QUOTA_UNREADABLE and cleans up listeners", async () => {
  const fake = createFakeCdpPage({
    steps: {
      entry: { x: 10, y: 10 },
      item: { x: 20, y: 20 },
      menu: "",
      dialog: "Loading...",
    },
    onSend(method, params, emit) {
      if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased" && params.x === 20) {
        emit("Network.requestWillBeSent", {
          requestId: "req-fail",
          request: { method: "POST", url: "https://muse.ai/" },
        });
        emit("Network.loadingFailed", { requestId: "req-fail" });
      }
      return undefined;
    },
  });

  await assert.rejects(
    () => new MusePage(fake.page).readQuota({ timeoutMs: 600 }),
    (error) => error?.code === "QUOTA_UNREADABLE",
  );
  assert.equal(fake.listenerCount(), 0);
  assert.equal(fake.state.escapeKeyCount > 0, true);
});

test("Stage 02 simulated CDP: ignores pre-click, out-of-order, wrong-origin, late, and conflicting responses; repeated calls do not leak listeners or disturb other CDP users", async () => {
  let lateResolve;
  const bodies = new Map([
    ["pre-click", { body: makeFlightPayload(syntheticSubscription({ usage: { percentUsed: 99, resetsAt: 1797696000 } })), base64Encoded: false }],
    ["wrong-origin", { body: makeFlightPayload(syntheticSubscription({ usage: { percentUsed: 88, resetsAt: 1797696000 } })), base64Encoded: false }],
    ["late-req", () => new Promise((resolve) => { lateResolve = resolve; })],
  ]);

  let currentDialog = "使用情况\n免费版\n周限额重置时间：12月19日\n已使用 17%";
  const fake = createFakeCdpPage({
    responseBodies: bodies,
    steps: {
      entry: { x: 10, y: 10 },
      item: { x: 20, y: 20 },
      menu: "",
      dialog: () => currentDialog,
    },
    onSend(method, params, emit) {
      if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased" && params.x === 20) {
        // Out-of-order: responseReceived/loadingFinished for pre-click (no requestWillBeSent after observer armed)
        emit("Network.responseReceived", {
          requestId: "pre-click",
          response: { url: "https://muse.ai/", status: 200, mimeType: "text/x-component" },
        });
        emit("Network.loadingFinished", { requestId: "pre-click", encodedDataLength: 300 });

        // Wrong origin POST
        emit("Network.requestWillBeSent", {
          requestId: "wrong-origin",
          request: { method: "POST", url: "https://example.invalid/" },
        });
        emit("Network.responseReceived", {
          requestId: "wrong-origin",
          response: { url: "https://example.invalid/", status: 200, mimeType: "text/x-component" },
        });
        emit("Network.loadingFinished", { requestId: "wrong-origin", encodedDataLength: 300 });

        // Slow/late body fetch
        emit("Network.requestWillBeSent", {
          requestId: "late-req",
          request: { method: "POST", url: "https://muse.ai/" },
        });
        emit("Network.responseReceived", {
          requestId: "late-req",
          response: { url: "https://muse.ai/", status: 200, mimeType: "text/x-component" },
        });
        emit("Network.loadingFinished", { requestId: "late-req", encodedDataLength: 300 });
      }
      return undefined;
    },
  });

  // External CDP user sharing the same page
  const externalEvents = [];
  const offExternal = fake.page.on("Network.responseReceived", (evt) => externalEvents.push(evt.requestId));

  // Pre-click request fired before readQuota even starts
  fake.emit("Network.requestWillBeSent", {
    requestId: "pre-click",
    request: { method: "POST", url: "https://muse.ai/" },
  });

  const musePage = new MusePage(fake.page);
  const res = await musePage.readQuota({ timeoutMs: 8_000 });
  assert.equal(res.source, "dom");
  assert.equal(res.usedPct, 17);

  // Resolving late getResponseBody after readQuota already closed must be ignored safely
  lateResolve?.({ body: makeFlightPayload(syntheticSubscription({ usage: { percentUsed: 77, resetsAt: 1797696000 } })), base64Encoded: false });
  await new Promise((r) => setTimeout(r, 20));

  // Verify no Network.getResponseBody was ever called for pre-click or wrong-origin
  const bodyIds = fake.calls.filter((c) => c.method === "Network.getResponseBody").map((c) => c.params.requestId);
  assert.equal(bodyIds.includes("pre-click"), false);
  assert.equal(bodyIds.includes("wrong-origin"), false);

  // Repeated calls (including failure paths) must never accumulate listeners or call Network.disable
  for (let i = 0; i < 4; i += 1) {
    currentDialog = "使用情况\n免费版\n周限额重置时间：12月19日\n已使用 18%";
    await musePage.readQuota({ timeoutMs: 5_000 });
  }
  assert.equal(fake.state.networkDisableCalls, 0);
  assert.equal(fake.listenerCount(), 1, "only the external user's listener should remain");

  // External user's listener still works cleanly
  fake.emit("Network.responseReceived", { requestId: "after-read" });
  assert.equal(externalEvents.includes("after-read"), true);
  offExternal();
  assert.equal(fake.listenerCount(), 0);
});

test("Stage 02 simulated CDP: CdpConnection session isolation prevents cross-session Network events from leaking", async () => {
  // Real CdpConnection + two CdpPage sessions over an in-memory mock WebSocket
  const handlers = {};
  const mockSocket = {
    readyState: 1,
    addEventListener(type, fn) {
      handlers[type] = fn;
    },
    send(raw) {
      const frame = JSON.parse(raw);
      let result = {};
      if (frame.method === "Runtime.evaluate") {
        const expr = String(frame.params?.expression ?? "");
        const step = /\(\.\.\.\["(entry|item|menu|dialog)"\]\)/.exec(expr)?.[1];
        if (step === "entry") result = { result: { value: { x: 10, y: 10 } } };
        else if (step === "item") result = { result: { value: { x: 20, y: 20 } } };
        else if (step === "menu") result = { result: { value: "" } };
        else if (step === "dialog") result = { result: { value: "使用情况\n免费版\n周限额重置时间：12月19日\n已使用 22%" } };
      }
      queueMicrotask(() => {
        handlers.message?.({ data: JSON.stringify({ id: frame.id, result }) });
      });
      if (frame.method === "Input.dispatchMouseEvent" && frame.params?.type === "mouseReleased" && frame.params?.x === 20) {
        // Emit a valid subscription event ONLY on session-B (different account/tab!)
        queueMicrotask(() => {
          handlers.message?.({
            data: JSON.stringify({
              method: "Network.requestWillBeSent",
              sessionId: "session-B",
              params: { requestId: "cross-1", request: { method: "POST", url: "https://muse.ai/" } },
            }),
          });
          handlers.message?.({
            data: JSON.stringify({
              method: "Network.responseReceived",
              sessionId: "session-B",
              params: { requestId: "cross-1", response: { url: "https://muse.ai/", status: 200, mimeType: "text/x-component" } },
            }),
          });
          handlers.message?.({
            data: JSON.stringify({
              method: "Network.loadingFinished",
              sessionId: "session-B",
              params: { requestId: "cross-1", encodedDataLength: 300 },
            }),
          });
        });
      }
    },
    close() {},
  };

  const connection = new CdpConnection(mockSocket);
  const pageA = new CdpPage(connection, "session-A", "target-A");
  const resultA = await new MusePage(pageA).readQuota({ timeoutMs: 5_000 });
  assert.equal(resultA.source, "dom");
  assert.equal(resultA.usedPct, 22); // Must NOT receive session-B's network payload
  connection.close();
});

/* ---------------- 4. Runtime Integration, Sanitization & Cycle Isolation ---------------- */

test("Stage 02 runtime: resetAt persists without old-cycle carryover, network cannot verify identity, and HTTP/snapshot/tool strip internal fields", async (t) => {
  const { quotaToolDef, invokeRoute } = createRuntimeHarness(t, [
    {
      label: "Primary",
      status: ACCOUNT_STATUS.READY,
      identity: {
        email: "alice@example.test",
        source: "meta-accounts-center",
        confirmed: true,
        confirmedAt: Date.now(),
      },
      quota: {
        usedPct: 10,
        reset: "12月12日",
        resetAt: Date.UTC(2026, 11, 12, 16, 0, 0),
        at: Date.UTC(2026, 11, 10, 0, 0, 0),
      },
    },
  ]);

  const initialSnap = await invokeRoute("GET", "/plugins/dsh-muse-media/accounts");
  const acc = initialSnap.json.accounts[0];
  let readCall = 0;

  t.mock.method(MusePage.prototype, "waitReady", async () => "ready");
  t.mock.method(MusePage.prototype, "readQuota", async () => {
    readCall += 1;
    if (readCall === 1) {
      // Structured network read WITH exact resetAt and internal raw field
      return {
        found: true,
        source: "network",
        scope: "weekly",
        usedPct: 24,
        plan: "免费版",
        reset: "12月19日",
        resetAt: 1797696000_000,
        extraUsedPct: 0,
        extraLeft: "剩余 10 亿个词元",
        raw: "INTERNAL_UPSTREAM_RAW_TEXT",
        identity: { email: "alice@example.test", source: "settings-dialog" },
      };
    }
    if (readCall === 2) {
      // Next cycle DOM-only read WITHOUT resetAt: must NOT carry over old 1797696000_000!
      return {
        found: true,
        source: "dom",
        scope: "weekly",
        usedPct: 5,
        plan: "免费版",
        reset: "12月26日",
        raw: "INTERNAL_DOM_RAW_TEXT",
        identity: { email: "alice@example.test", source: "settings-dialog" },
      };
    }
    // Call 3: Network reading WITHOUT identity -> must NOT satisfy explicit identity verification!
    return {
      found: true,
      source: "network",
      scope: "weekly",
      usedPct: 30,
      plan: "免费版",
      reset: "12月26日",
      resetAt: 1798300800_000,
    };
  });

  t.mock.method(MuseBrowser.prototype, "isRunning", () => true);
  t.mock.method(MuseBrowser.prototype, "withPage", async (_id, _opts, fn) => {
    return fn({ closed: false, send: async () => ({}) }, undefined);
  });

  // 1) Refresh via HTTP action: resetAt stored, NO raw / identityVerified / verifiedIdentityKey leaked
  const refreshed = await invokeRoute("POST", "/plugins/dsh-muse-media/accounts/action", {
    body: { action: "refresh-quota", accountId: acc.id },
  });
  assert.equal(refreshed.statusCode, 200);
  assert.equal(refreshed.json.ok, true);
  assert.equal(refreshed.json.usedPct, 24);
  assert.equal(refreshed.json.resetAt, 1797696000_000);
  assert.equal("raw" in refreshed.json, false);
  assert.equal("identityVerified" in refreshed.json, false);
  assert.equal("verifiedIdentityKey" in refreshed.json, false);
  assert.equal(JSON.stringify(refreshed.json).includes("INTERNAL_UPSTREAM_RAW_TEXT"), false);
  assert.equal(JSON.stringify(refreshed.json).includes("verifiedIdentityKey"), false);

  // Check snapshot() & GET /quota also strip internal fields
  const snap = (await invokeRoute("GET", "/plugins/dsh-muse-media/accounts")).json;
  assert.equal(snap.accounts[0].quota.resetAt, 1797696000_000);
  assert.equal(snap.accounts[0].quotaLive.resetAt, 1797696000_000);
  assert.equal("raw" in snap.accounts[0].quotaLive, false);
  assert.equal("identityVerified" in snap.accounts[0].quotaLive, false);
  assert.equal("verifiedIdentityKey" in snap.accounts[0].quotaLive, false);

  const httpQuota = await invokeRoute("GET", "/plugins/dsh-muse-media/quota", {
    query: { accountId: acc.id, force: "0" },
  });
  assert.equal(httpQuota.statusCode, 200);
  assert.equal(httpQuota.json.resetAt, 1797696000_000);
  assert.equal("raw" in httpQuota.json, false);
  assert.equal("identityVerified" in httpQuota.json, false);
  assert.equal("verifiedIdentityKey" in httpQuota.json, false);

  // Check muse_quota tool output stays strictly within schema
  const toolOut = await quotaToolDef.execute({});
  assert.equal(toolOut.usedPct, 24);
  assert.equal("raw" in toolOut, false);
  assert.equal("verifiedIdentityKey" in toolOut, false);
  assert.equal("identityVerified" in toolOut, false);

  // 2) Second forced read has NO resetAt -> must clear previous cycle's resetAt, never inherit it
  const second = await invokeRoute("POST", "/plugins/dsh-muse-media/accounts/action", {
    body: { action: "refresh-quota", accountId: acc.id },
  });
  assert.equal(second.json.ok, true);
  assert.equal(second.json.usedPct, 5);
  assert.equal(second.json.resetAt, undefined);
  assert.equal(second.json.snapshot.accounts[0].quota.resetAt, undefined);
  assert.equal(second.json.snapshot.accounts[0].quotaLive.resetAt, undefined);

  // 3) Network quota reading without DOM/Meta identity still fails explicit identity verification
  await assert.rejects(
    () => quotaToolDef.execute({ account: "alice@example.test" }),
    (error) => error?.code === "IDENTITY_UNCONFIRMED",
  );

  // pickPublicQuota helper strips unexpected/internal keys
  const sanitized = pickPublicQuota({
    ok: true,
    usedPct: 24,
    resetAt: 1797696000_000,
    raw: "secret",
    identity: { email: "a@b.test" },
    identityVerified: true,
    verifiedIdentityKey: "email:a@b.test",
    headers: { cookie: "secret" },
  });
  assert.deepEqual(Object.keys(sanitized).sort(), ["ok", "resetAt", "usedPct"]);
});

test("Stage 02 simulated CDP: conflicting network responses in the same settings click fall back cleanly to DOM", async () => {
  const bodies = new Map([
    ["req-a", { body: makeFlightPayload(syntheticSubscription({ usage: { percentUsed: 24, resetsAt: 1797696000 } })), base64Encoded: false }],
    ["req-b", { body: makeFlightPayload(syntheticSubscription({ usage: { percentUsed: 75, resetsAt: 1797696000 } })), base64Encoded: false }],
  ]);
  const fake = createFakeCdpPage({
    responseBodies: bodies,
    steps: {
      entry: { x: 10, y: 10 },
      item: { x: 20, y: 20 },
      menu: "",
      dialog: "使用情况\n免费版\n周限额重置时间：12月19日\n已使用 41%",
    },
    onSend(method, params, emit) {
      if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased" && params.x === 20) {
        for (const id of ["req-a", "req-b"]) {
          emit("Network.requestWillBeSent", { requestId: id, request: { method: "POST", url: "https://muse.ai/" } });
          emit("Network.responseReceived", {
            requestId: id,
            response: { url: "https://muse.ai/", status: 200, mimeType: "text/x-component" },
          });
          emit("Network.loadingFinished", { requestId: id, encodedDataLength: 350 });
        }
      }
      return undefined;
    },
  });
  const res = await new MusePage(fake.page).readQuota({ timeoutMs: 8_000 });
  assert.equal(res.found, true);
  assert.equal(res.source, "dom");
  assert.equal(res.usedPct, 41);
  assert.equal(fake.listenerCount(), 0);
});

test("Stage 02 simulated CDP: base64 response body decoding and exception-path listener cleanup", async () => {
  // 1) Base64-encoded Flight response body decodes and parses cleanly
  const encodedBody = Buffer.from(
    makeFlightPayload(syntheticSubscription({ usage: { percentUsed: 63, resetsAt: 1797696000 } })),
    "utf8",
  ).toString("base64");
  const fakeB64 = createFakeCdpPage({
    responseBodies: new Map([["req-b64", { body: encodedBody, base64Encoded: true }]]),
    steps: {
      entry: { x: 10, y: 10 },
      item: { x: 20, y: 20 },
      menu: "",
      dialog: "Unparseable panel",
    },
    onSend(method, params, emit) {
      if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased" && params.x === 20) {
        emit("Network.requestWillBeSent", { requestId: "req-b64", request: { method: "POST", url: "https://muse.ai/" } });
        emit("Network.responseReceived", {
          requestId: "req-b64",
          response: { url: "https://muse.ai/", status: 200, mimeType: "text/x-component" },
        });
        emit("Network.loadingFinished", { requestId: "req-b64", encodedDataLength: 350 });
      }
      return undefined;
    },
  });
  const res = await new MusePage(fakeB64.page).readQuota({ timeoutMs: 6_000 });
  assert.equal(res.source, "network");
  assert.equal(res.usedPct, 63);
  assert.equal(res.resetAt, 1797696000_000);
  assert.equal(fakeB64.listenerCount(), 0);

  // 2) Exception while waiting for settings menu item (QUOTA_UI) still unsubscribes all listeners
  const fakeUiFail = createFakeCdpPage({
    steps: {
      entry: { x: 10, y: 10 },
      item: null,
    },
  });
  await assert.rejects(
    () => new MusePage(fakeUiFail.page).readQuota({ timeoutMs: 350 }),
    (err) => err?.code === "QUOTA_UI",
  );
  assert.equal(fakeUiFail.listenerCount(), 0);
  assert.equal(fakeUiFail.state.escapeKeyCount > 0, true);
});

test("Stage 02 runtime: account switch clears old resetAt and offline cache preserves resetAt without launching browser", async (t) => {
  const { quotaToolDef, invokeRoute } = createRuntimeHarness(t, [
    {
      label: "SwitchSlot",
      status: ACCOUNT_STATUS.READY,
      identity: {
        email: "old-user@example.test",
        source: "meta-accounts-center",
        confirmed: true,
        confirmedAt: Date.now(),
      },
      quota: {
        usedPct: 45,
        reset: "12月19日",
        resetAt: 1797696000_000,
        at: Date.now() - 10_000,
      },
    },
  ]);

  const acc = (await invokeRoute("GET", "/plugins/dsh-muse-media/accounts")).json.accounts[0];
  let running = false;
  let launched = false;
  t.mock.method(MuseBrowser.prototype, "isRunning", () => running);
  t.mock.method(MuseBrowser.prototype, "withPage", async (_id, _opts, fn) => {
    launched = true;
    return fn({ closed: false, send: async () => ({}) }, undefined);
  });
  t.mock.method(MusePage.prototype, "waitReady", async () => "ready");
  t.mock.method(MusePage.prototype, "checkSession", async () => ({
    verdict: "signed-in",
    identity: { email: "new-user@example.test", source: "session" },
  }));

  // 1) Offline quota check preserves stored resetAt, marks stale+offline, and never launches Chrome
  const offlineQuota = await invokeRoute("GET", "/plugins/dsh-muse-media/quota", {
    query: { accountId: acc.id, force: "0" },
  });
  assert.equal(launched, false);
  assert.equal(offlineQuota.json.offline, true);
  assert.equal(offlineQuota.json.stale, true);
  assert.equal(offlineQuota.json.resetAt, 1797696000_000);
  const offlineTool = await quotaToolDef.execute({});
  assert.equal(offlineTool.usedPct, 45);
  assert.equal(offlineTool.stale, true);
  assert.equal(launched, false);

  // 2) Switching account on the same slot during verify clears old quota & old resetAt
  running = true;
  const verified = await invokeRoute("POST", "/plugins/dsh-muse-media/accounts/action", {
    body: { action: "verify", accountId: acc.id },
  });
  assert.equal(verified.statusCode, 200);
  const afterSwitch = verified.json.snapshot.accounts[0];
  assert.equal(afterSwitch.identity.email, "new-user@example.test");
  assert.equal(afterSwitch.quota, undefined);
  assert.equal(afterSwitch.quotaLive, undefined);
});

/* ---------------- 6. Stage 02B Regression Tests ---------------- */

test("Stage 02B #1: POST fired during menu entry click before clicking Settings is never admitted or body-read", async () => {
  const bodies = new Map([
    ["menu-post", { body: makeFlightPayload(syntheticSubscription({ usage: { percentUsed: 98, resetsAt: 1797696000 } })), base64Encoded: false }],
    ["menu-late-finish", { body: makeFlightPayload(syntheticSubscription({ usage: { percentUsed: 97, resetsAt: 1797696000 } })), base64Encoded: false }],
  ]);

  const fake = createFakeCdpPage({
    responseBodies: bodies,
    steps: {
      entry: { x: 10, y: 10 },
      item: { x: 20, y: 20 },
      menu: "",
      dialog: "使用情况\n免费版\n周限额重置时间：12月19日\n已使用 41%",
    },
    onSend(method, params, emit) {
      if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased" && params.x === 10) {
        // Complete during menu phase
        emit("Network.requestWillBeSent", { requestId: "menu-post", request: { method: "POST", url: "https://muse.ai/" } });
        emit("Network.responseReceived", {
          requestId: "menu-post",
          response: { url: "https://muse.ai/", status: 200, mimeType: "text/x-component" },
        });
        emit("Network.loadingFinished", { requestId: "menu-post", encodedDataLength: 300 });

        // Started during menu phase, finishes AFTER item click -> still must NOT be retroactively adopted!
        emit("Network.requestWillBeSent", { requestId: "menu-late-finish", request: { method: "POST", url: "https://muse.ai/" } });
      }
      if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased" && params.x === 20) {
        emit("Network.responseReceived", {
          requestId: "menu-late-finish",
          response: { url: "https://muse.ai/", status: 200, mimeType: "text/x-component" },
        });
        emit("Network.loadingFinished", { requestId: "menu-late-finish", encodedDataLength: 300 });
      }
      return undefined;
    },
  });

  const res = await new MusePage(fake.page).readQuota({ timeoutMs: 8_000 });
  assert.equal(res.source, "dom");
  assert.equal(res.usedPct, 41);
  const bodyReads = fake.calls.filter((c) => c.method === "Network.getResponseBody");
  assert.equal(bodyReads.length, 0);
  assert.equal(fake.listenerCount(), 0);
});

test("Stage 02B #2: redirects, same-origin disallowed paths, duplicate requestIds, and mismatched final URLs are discarded before body read", async () => {
  const poisonedBody = {
    body: makeFlightPayload(syntheticSubscription({ usage: { percentUsed: 99, resetsAt: 1797696000 } })),
    base64Encoded: false,
  };
  const bodies = new Map([
    ["redir-ext", poisonedBody],
    ["redir-same-origin-bad-path", poisonedBody],
    ["dup-id", poisonedBody],
    ["final-url-mismatch", poisonedBody],
    ["final-url-missing", poisonedBody],
  ]);

  const fake = createFakeCdpPage({
    responseBodies: bodies,
    steps: {
      entry: { x: 10, y: 10 },
      item: { x: 20, y: 20 },
      menu: "",
      dialog: "使用情况\n免费版\n周限额重置时间：12月19日\n已使用 41%",
    },
    onSend(method, params, emit) {
      if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased" && params.x === 20) {
        // 1) Cross-origin redirect reusing same requestId
        emit("Network.requestWillBeSent", { requestId: "redir-ext", request: { method: "POST", url: "https://muse.ai/" } });
        emit("Network.requestWillBeSent", {
          requestId: "redir-ext",
          redirectResponse: { url: "https://muse.ai/", status: 302 },
          request: { method: "GET", url: "https://example.invalid/landing" },
        });
        emit("Network.responseReceived", {
          requestId: "redir-ext",
          response: { url: "https://example.invalid/landing", status: 200, mimeType: "text/x-component" },
        });
        emit("Network.loadingFinished", { requestId: "redir-ext", encodedDataLength: 300 });

        // 2) Same-origin redirect to disallowed path
        emit("Network.requestWillBeSent", { requestId: "redir-same-origin-bad-path", request: { method: "POST", url: "https://muse.ai/" } });
        emit("Network.requestWillBeSent", {
          requestId: "redir-same-origin-bad-path",
          redirectResponse: { url: "https://muse.ai/", status: 302 },
          request: { method: "GET", url: "https://muse.ai/login" },
        });
        emit("Network.responseReceived", {
          requestId: "redir-same-origin-bad-path",
          response: { url: "https://muse.ai/login", status: 200, mimeType: "text/x-component" },
        });
        emit("Network.loadingFinished", { requestId: "redir-same-origin-bad-path", encodedDataLength: 300 });

        // 3) Duplicate requestId without redirectResponse
        emit("Network.requestWillBeSent", { requestId: "dup-id", request: { method: "POST", url: "https://muse.ai/" } });
        emit("Network.requestWillBeSent", { requestId: "dup-id", request: { method: "POST", url: "https://muse.ai/" } });
        emit("Network.responseReceived", {
          requestId: "dup-id",
          response: { url: "https://muse.ai/", status: 200, mimeType: "text/x-component" },
        });
        emit("Network.loadingFinished", { requestId: "dup-id", encodedDataLength: 300 });

        // 4) Final response URL changed to a different path on muse.ai
        emit("Network.requestWillBeSent", { requestId: "final-url-mismatch", request: { method: "POST", url: "https://muse.ai/" } });
        emit("Network.responseReceived", {
          requestId: "final-url-mismatch",
          response: { url: "https://muse.ai/api/chat", status: 200, mimeType: "application/json" },
        });
        emit("Network.loadingFinished", { requestId: "final-url-mismatch", encodedDataLength: 300 });

        // 5) Final response missing URL
        emit("Network.requestWillBeSent", { requestId: "final-url-missing", request: { method: "POST", url: "https://muse.ai/" } });
        emit("Network.responseReceived", {
          requestId: "final-url-missing",
          response: { status: 200, mimeType: "application/json" },
        });
        emit("Network.loadingFinished", { requestId: "final-url-missing", encodedDataLength: 300 });
      }
      return undefined;
    },
  });

  const res = await new MusePage(fake.page).readQuota({ timeoutMs: 8_000 });
  assert.equal(res.source, "dom");
  assert.equal(res.usedPct, 41);
  assert.equal(fake.calls.filter((c) => c.method === "Network.getResponseBody").length, 0);
  assert.equal(fake.listenerCount(), 0);
});

test("Stage 02B #3: provisional network values wait for other known candidates (forward, reverse, identical, hanging with/without DOM, and no cross-call leak)", async () => {
  const bodyFor = (pct) => ({
    body: makeFlightPayload(syntheticSubscription({ usage: { percentUsed: pct, resetsAt: 1797696000 } })),
    base64Encoded: false,
  });

  const runTwoCandidateCase = async ({ firstPct, secondPct, secondDelayMs, dialogText, hangSecond = false, timeoutMs = 8_000 }) => {
    const bodies = new Map([
      ["r1", bodyFor(firstPct)],
      [
        "r2",
        () =>
          hangSecond
            ? new Promise(() => {})
            : new Promise((resolve) => setTimeout(() => resolve(bodyFor(secondPct)), secondDelayMs)),
      ],
    ]);
    const fake = createFakeCdpPage({
      responseBodies: bodies,
      steps: {
        entry: { x: 10, y: 10 },
        item: { x: 20, y: 20 },
        menu: "",
        dialog: dialogText,
      },
      onSend(method, params, emit) {
        if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased" && params.x === 20) {
          for (const id of ["r1", "r2"]) {
            emit("Network.requestWillBeSent", { requestId: id, request: { method: "POST", url: "https://muse.ai/" } });
            emit("Network.responseReceived", {
              requestId: id,
              response: { url: "https://muse.ai/", status: 200, mimeType: "text/x-component" },
            });
            emit("Network.loadingFinished", { requestId: id, encodedDataLength: 350 });
          }
        }
        return undefined;
      },
    });
    const out = await new MusePage(fake.page).readQuota({ timeoutMs });
    assert.equal(fake.listenerCount(), 0);
    return out;
  };

  // Forward order conflict (24 immediate, 75 after 45ms) -> falls back to DOM 41
  const forward = await runTwoCandidateCase({
    firstPct: 24,
    secondPct: 75,
    secondDelayMs: 45,
    dialogText: "使用情况\n免费版\n周限额重置时间：12月19日\n已使用 41%",
  });
  assert.equal(forward.source, "dom");
  assert.equal(forward.usedPct, 41);

  // Reverse order conflict (75 immediate, 24 after 45ms) -> falls back to DOM 41
  const reverse = await runTwoCandidateCase({
    firstPct: 75,
    secondPct: 24,
    secondDelayMs: 45,
    dialogText: "使用情况\n免费版\n周限额重置时间：12月19日\n已使用 41%",
  });
  assert.equal(reverse.source, "dom");
  assert.equal(reverse.usedPct, 41);

  // Identical values (24 immediate, 24 after 45ms) -> settled network 24
  const identical = await runTwoCandidateCase({
    firstPct: 24,
    secondPct: 24,
    secondDelayMs: 45,
    dialogText: "使用情况\n免费版\n周限额重置时间：12月19日\n已使用 41%",
  });
  assert.equal(identical.source, "network");
  assert.equal(identical.usedPct, 24);

  // Second candidate hangs with trusted DOM -> must NOT return unconfirmed 24; falls back to DOM 41 quickly
  const t0 = Date.now();
  const hungWithDom = await runTwoCandidateCase({
    firstPct: 24,
    secondPct: 75,
    secondDelayMs: 0,
    hangSecond: true,
    dialogText: "使用情况\n免费版\n周限额重置时间：12月19日\n已使用 41%",
    timeoutMs: 15_000,
  });
  assert.equal(hungWithDom.source, "dom");
  assert.equal(hungWithDom.usedPct, 41);
  assert.ok(Date.now() - t0 < 2_500, "hanging candidate with DOM must fall back within short grace");

  // Second candidate hangs WITHOUT trusted DOM -> reports unconfirmed (QUOTA_UNREADABLE)
  await assert.rejects(
    () =>
      runTwoCandidateCase({
        firstPct: 24,
        secondPct: 75,
        secondDelayMs: 0,
        hangSecond: true,
        dialogText: "Unparseable panel",
        timeoutMs: 900,
      }),
    (err) => err?.code === "QUOTA_UNREADABLE",
  );

  // Repeated readQuota calls: late body from call #1 must not contaminate call #2
  let resolveCall1Late;
  let round = 0;
  const sharedBodies = new Map([
    ["call1-req", () => new Promise((resolve) => { resolveCall1Late = resolve; })],
    ["call2-req", bodyFor(52)],
  ]);
  const sharedFake = createFakeCdpPage({
    responseBodies: sharedBodies,
    steps: {
      entry: { x: 10, y: 10 },
      item: { x: 20, y: 20 },
      menu: "",
      dialog: () => (round === 1 ? "使用情况\n免费版\n周限额重置时间：12月19日\n已使用 11%" : "Unparseable panel"),
    },
    onSend(method, params, emit) {
      if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased" && params.x === 20) {
        const id = round === 1 ? "call1-req" : "call2-req";
        emit("Network.requestWillBeSent", { requestId: id, request: { method: "POST", url: "https://muse.ai/" } });
        emit("Network.responseReceived", {
          requestId: id,
          response: { url: "https://muse.ai/", status: 200, mimeType: "text/x-component" },
        });
        emit("Network.loadingFinished", { requestId: id, encodedDataLength: 350 });
      }
      return undefined;
    },
  });
  const sharedPage = new MusePage(sharedFake.page);
  round = 1;
  const r1 = await sharedPage.readQuota({ timeoutMs: 8_000 });
  assert.equal(r1.source, "dom");
  assert.equal(r1.usedPct, 11);

  round = 2;
  const call2Promise = sharedPage.readQuota({ timeoutMs: 8_000 });
  resolveCall1Late?.(bodyFor(99)); // late reply from call #1 resolves during call #2
  const r2 = await call2Promise;
  assert.equal(r2.source, "network");
  assert.equal(r2.usedPct, 52);
  assert.equal(sharedFake.listenerCount(), 0);
});

test("Stage 02B #4: failed outer envelopes reject nested cached subscription data across JSON and Flight", () => {
  const nestedSub = syntheticSubscription({ usage: { percentUsed: 24, resetsAt: 1797696000 } }).subscription;
  const failedPayloads = [
    // Flight line with outer success: false and nested data.subscription
    makeFlightPayload({ success: false, data: { success: true, subscription: nestedSub } }),
    // Direct JSON with outer success: false and nested data.subscription
    JSON.stringify({ success: false, data: { success: true, subscription: nestedSub } }),
    // Deeply nested failed envelope
    JSON.stringify({ ok: true, payload: { success: false, data: { subscription: nestedSub } } }),
    // Outer error object wrapping nested subscription
    JSON.stringify({ error: { code: "UPSTREAM_FAIL" }, data: { subscription: nestedSub } }),
    // Flight error string wrapping nested subscription
    makeFlightPayload({ error: "rate_limited", result: { subscription: nestedSub } }),
    // Outer ok: false / errors array / status: "error"
    JSON.stringify({ ok: false, result: { subscription: nestedSub } }),
    JSON.stringify({ errors: ["boom"], data: { subscription: nestedSub } }),
    JSON.stringify({ status: "error", data: { subscription: nestedSub } }),
  ];

  for (const payload of failedPayloads) {
    const parsed = parseQuotaFromSubscriptionPayload(payload);
    assert.equal(parsed.found, false, `must reject failed outer envelope: ${payload.slice(0, 90)}`);
  }

  // Control: non-error outer envelope with error: null still succeeds
  const validNested = parseQuotaFromSubscriptionPayload(
    makeFlightPayload({ success: true, error: null, data: { subscription: nestedSub } }),
  );
  assert.equal(validNested.found, true);
  assert.equal(validNested.usedPct, 24);
});

test("Stage 02B #5: cumulative 12-body lifetime budget and concurrency cap hold across 20 sequential/burst candidates and stop on close/conflict", async () => {
  // 1) 20 sequential candidates completing one-by-one -> strictly <= 12 body reads
  const bodiesSeq = new Map();
  for (let i = 1; i <= 20; i += 1) {
    bodiesSeq.set(`seq-${i}`, { body: JSON.stringify({ ok: true, seq: i }), base64Encoded: false });
  }
  const fakeSeq = createFakeCdpPage({
    responseBodies: bodiesSeq,
    steps: {
      entry: { x: 10, y: 10 },
      item: { x: 20, y: 20 },
      menu: "",
      dialog: "使用情况\n免费版\n周限额重置时间：12月19日\n已使用 41%",
    },
    onSend(method, params, emit) {
      if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased" && params.x === 20) {
        for (let i = 1; i <= 20; i += 1) {
          const id = `seq-${i}`;
          emit("Network.requestWillBeSent", { requestId: id, request: { method: "POST", url: "https://muse.ai/" } });
          emit("Network.responseReceived", {
            requestId: id,
            response: { url: "https://muse.ai/", status: 200, mimeType: "application/json" },
          });
          emit("Network.loadingFinished", { requestId: id, encodedDataLength: 64 });
        }
      }
      return undefined;
    },
  });

  const seqRes = await new MusePage(fakeSeq.page).readQuota({ timeoutMs: 8_000 });
  assert.equal(seqRes.source, "dom");
  assert.equal(seqRes.usedPct, 41);
  const seqReads = fakeSeq.calls.filter((c) => c.method === "Network.getResponseBody");
  assert.ok(seqReads.length <= 12, `expected <= 12 body reads, got ${seqReads.length}`);
  assert.equal(fakeSeq.listenerCount(), 0);

  // 2) Burst of 15 candidates: verify max simultaneous in-flight body reads <= 4 and cumulative <= 12
  let inFlight = 0;
  let maxInFlight = 0;
  const bodiesBurst = new Map();
  for (let i = 1; i <= 15; i += 1) {
    bodiesBurst.set(`burst-${i}`, async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight -= 1;
      return { body: JSON.stringify({ ok: true }), base64Encoded: false };
    });
  }
  const fakeBurst = createFakeCdpPage({
    responseBodies: bodiesBurst,
    steps: {
      entry: { x: 10, y: 10 },
      item: { x: 20, y: 20 },
      menu: "",
      dialog: "使用情况\n免费版\n周限额重置时间：12月19日\n已使用 41%",
    },
    onSend(method, params, emit) {
      if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased" && params.x === 20) {
        for (let i = 1; i <= 15; i += 1) {
          const id = `burst-${i}`;
          emit("Network.requestWillBeSent", { requestId: id, request: { method: "POST", url: "https://muse.ai/" } });
          emit("Network.responseReceived", {
            requestId: id,
            response: { url: "https://muse.ai/", status: 200, mimeType: "application/json" },
          });
          emit("Network.loadingFinished", { requestId: id, encodedDataLength: 64 });
        }
      }
      return undefined;
    },
  });

  const burstRes = await new MusePage(fakeBurst.page).readQuota({ timeoutMs: 8_000 });
  assert.equal(burstRes.source, "dom");
  assert.equal(burstRes.usedPct, 41);
  const burstReads = fakeBurst.calls.filter((c) => c.method === "Network.getResponseBody");
  assert.ok(burstReads.length <= 12, `expected <= 12 burst reads, got ${burstReads.length}`);
  assert.ok(maxInFlight <= 4, `expected <= 4 concurrent body reads, got ${maxInFlight}`);
  assert.equal(fakeBurst.listenerCount(), 0);
});

/* ---------------- 5. Isolated Real Chrome Local Page End-to-End Test ---------------- */

let chromeHome;
let chromeBrowser;
let chromePage;

before(async () => {
  const { MuseBrowser, MusePaths } = await import("../lib/browser.js");
  chromeHome = mkdtempSync(join(tmpdir(), "muse-s02-chrome-"));
  try {
    chromeBrowser = new MuseBrowser({
      paths: new MusePaths(chromeHome).ensure(),
      getConfig: () => ({
        chromePath: "",
        headlessAfterLogin: true,
        debugPortBase: 19_993,
        idleReapSeconds: 0,
      }),
      log: () => {},
    });
    const opened = await chromeBrowser.open("s02-page", { visible: false, url: "about:blank" });
    chromePage = opened.page;
  } catch {
    chromeBrowser = undefined;
    chromePage = undefined;
  }
});

after(async () => {
  try {
    await chromeBrowser?.closeAll("s02-page");
  } catch {
    /* disposable */
  }
  try {
    rmSync(chromeHome, { recursive: true, force: true });
  } catch {
    /* disposable */
  }
});

test("Stage 02 isolated Chrome (synthetic local page, NOT live upstream): real CDP Network observer captures Flight response and degrades cleanly to DOM on failure", async (t) => {
  if (!chromePage) return t.skip("no Chrome on this machine");

  const runLocalScenario = async ({ postStatus, postContentType, postBody, dialogHtml }) => {
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>
      #entry { position: fixed; left: 20px; bottom: 20px; width: 48px; height: 48px; }
      #menu { display: none; position: fixed; left: 20px; bottom: 80px; width: 160px; background: #fff; }
      #dlg { display: none; position: fixed; left: 220px; top: 40px; width: 320px; background: #fff; padding: 12px; }
    </style></head><body>
      <button id="entry" aria-label="设置">设置</button>
      <div id="menu" role="menu">
        <button id="open-settings" role="menuitem">设置</button>
      </div>
      <div id="dlg" role="dialog">${dialogHtml}</div>
      <script>
        const entry = document.getElementById("entry");
        const menu = document.getElementById("menu");
        const item = document.getElementById("open-settings");
        const dlg = document.getElementById("dlg");
        entry.addEventListener("click", () => {
          menu.style.display = "block";
        });
        item.addEventListener("click", () => {
          menu.style.display = "none";
          fetch("https://muse.ai/", {
            method: "POST",
            headers: { "Content-Type": "text/plain;charset=UTF-8" },
            body: "[]"
          }).catch(() => {});
          dlg.style.display = "block";
        });
        window.addEventListener("keydown", (e) => {
          if (e.key === "Escape") {
            menu.style.display = "none";
            dlg.style.display = "none";
          }
        });
      </script>
    </body></html>`;

    await chromePage.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
    const offFetch = chromePage.on("Fetch.requestPaused", (event) => {
      if (event.request.method === "POST" && event.request.url === "https://muse.ai/") {
        void chromePage.send("Fetch.fulfillRequest", {
          requestId: event.requestId,
          responseCode: postStatus,
          responseHeaders: [{ name: "Content-Type", value: postContentType }],
          body: Buffer.from(postBody, "utf8").toString("base64"),
        });
        return;
      }
      void chromePage.send("Fetch.fulfillRequest", {
        requestId: event.requestId,
        responseCode: 200,
        responseHeaders: [{ name: "Content-Type", value: "text/html; charset=utf-8" }],
        body: Buffer.from(html, "utf8").toString("base64"),
      });
    });

    try {
      await chromePage.navigate("https://muse.ai/");
      const musePage = new MusePage(chromePage);
      return await musePage.readQuota({ timeoutMs: 12_000 });
    } finally {
      offFetch();
      await chromePage.send("Fetch.disable").catch(() => {});
    }
  };

  // Scenario 1: Real Chrome CDP Network captures Flight payload even though dialog DOM text is unparseable
  const netResult = await runLocalScenario({
    postStatus: 200,
    postContentType: "text/x-component; charset=utf-8",
    postBody: makeFlightPayload(
      syntheticSubscription({
        usage: { state: "METERED", percentUsed: 37, resetsAt: 1797696000, quotaStatus: "SUFFICIENT" },
      }),
    ),
    dialogHtml: "<h2>Settings</h2><p>Unparseable UI wording without percentage</p>",
  });
  assert.equal(netResult.found, true);
  assert.equal(netResult.source, "network");
  assert.equal(netResult.usedPct, 37);
  assert.equal(netResult.resetAt, 1797696000_000);
  assert.equal(netResult.plan, "免费版");
  assert.equal(netResult.reset, "12月19日");
  assert.equal(netResult.extraUsedPct, 0);
  assert.equal(netResult.extraLeft, "剩余 10 亿个词元");

  // Scenario 2: Real Chrome POST returns 500 -> degrades cleanly to DOM parsing
  const domResult = await runLocalScenario({
    postStatus: 500,
    postContentType: "text/plain; charset=utf-8",
    postBody: "Internal Server Error",
    dialogHtml: "<div>使用情况</div><div>免费版</div><div>周限额重置时间：12月19日</div><div>已使用 61%</div>",
  });
  assert.equal(domResult.found, true);
  assert.equal(domResult.source, "dom");
  assert.equal(domResult.usedPct, 61);
  assert.equal(domResult.reset, "12月19日");
});
