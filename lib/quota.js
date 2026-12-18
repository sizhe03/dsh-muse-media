/**
 * Usage-panel parsing and Meta Accounts Center identity reading.
 *
 * Extracted from `lib/muse.js` so quota text parsing and the temporary-tab
 * Meta Accounts Center lookup stay isolated from chat/media automation.
 */

import { CdpPage, delay } from "./cdp.js";
import {
  classifyMetaAccountsUrl,
  inspectMetaAccountsCenterPage,
  parseIdentityFromDialog,
} from "./identity.js";
import { parseResetInstant } from "./pool.js";

/** Meta Accounts Center home page, where Muse links for account details. */
export const META_ACCOUNTS_HOME_URL = "https://accountscenter.meta.com/home/";

/** Hard bounds for passive structured subscription payload parsing. */
export const MAX_SUBSCRIPTION_BODY_BYTES = 256 * 1024;
const MAX_SUBSCRIPTION_LINES = 512;
const MAX_WALK_DEPTH = 12;
const MAX_WALK_NODES = 2_000;

/** Calendar epoch bounds for trusted quota reset timestamps (epoch ms). */
export const MIN_RESET_AT_MS = Date.UTC(2020, 0, 1);
export const MAX_RESET_AT_MS = Date.UTC(2100, 0, 1);
const MIN_RESET_AT_SEC = Math.floor(MIN_RESET_AT_MS / 1000);
const MAX_RESET_AT_SEC = Math.floor(MAX_RESET_AT_MS / 1000);

const ALLOWED_QUOTA_RESPONSE_MIMES = new Set([
  "text/x-component",
  "application/json",
  "text/plain",
  "text/x-flight",
]);

const KNOWN_PLAN_NAMES = [
  "免费版", "免費版", "免费计划", "免費計劃", "免费方案",
  "基础版", "基礎版", "标准版", "標準版", "个人版", "個人版",
  "专业版", "專業版", "进阶版", "進階版", "高级版", "高級版",
  "团队版", "團隊版", "企业版", "企業版", "旗舰版", "旗艦版",
  "Free", "Free plan", "Free Plan",
  "Pro", "Pro plan", "Pro Plan",
  "Plus", "Plus plan", "Plus Plan",
  "Team", "Team plan", "Team Plan",
  "Enterprise", "Enterprise plan", "Enterprise Plan",
];

const KNOWN_PLAN_BY_LOWER = new Map(KNOWN_PLAN_NAMES.map((name) => [name.toLowerCase(), name]));

const CP1252_REVERSE = new Map([
  [0x20ac, 0x80], [0x201a, 0x82], [0x0192, 0x83], [0x201e, 0x84],
  [0x2026, 0x85], [0x2020, 0x86], [0x2021, 0x87], [0x02c6, 0x88],
  [0x2030, 0x89], [0x0160, 0x8a], [0x2039, 0x8b], [0x0152, 0x8c],
  [0x017d, 0x8e], [0x2018, 0x91], [0x2019, 0x92], [0x201c, 0x93],
  [0x201d, 0x94], [0x2022, 0x95], [0x2013, 0x96], [0x2014, 0x97],
  [0x02dc, 0x98], [0x2122, 0x99], [0x0161, 0x9a], [0x203a, 0x9b],
  [0x0153, 0x9c], [0x017e, 0x9e], [0x0178, 0x9f],
]);

const UTF8_FATAL_DECODER = new TextDecoder("utf-8", { fatal: true });

const GB18030_PLAN_MOJIBAKE = (() => {
  const map = new Map();
  let decoder;
  try {
    decoder = new TextDecoder("gb18030");
  } catch {
    return map;
  }
  const addUnique = (key, value) => {
    if (!key) return;
    if (map.has(key) && map.get(key) !== value) map.set(key, null);
    else map.set(key, value);
  };
  for (const name of KNOWN_PLAN_NAMES) {
    if (/^[\x20-\x7e]+$/.test(name)) continue;
    const garbled = decoder.decode(Buffer.from(name, "utf8"));
    if (garbled === name) continue;
    addUnique(garbled, name);
    if (garbled.endsWith("\ufffd")) {
      const prefix = garbled.slice(0, -1);
      addUnique(prefix, name);
      addUnique(prefix + "?", name);
    }
  }
  for (const [key, value] of [...map.entries()]) {
    if (value === null) map.delete(key);
  }
  return map;
})();

function decodeLatin1OrCp1252AsUtf8(text) {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0xff) {
      bytes[i] = code;
    } else {
      const mapped = CP1252_REVERSE.get(code);
      if (mapped === undefined) return undefined;
      bytes[i] = mapped;
    }
  }
  try {
    return UTF8_FATAL_DECODER.decode(bytes);
  } catch {
    return undefined;
  }
}

function isGarbledPlanText(text) {
  return (
    text.includes("\ufffd") ||
    /[\u0000-\u001f\u0080-\u009f]/.test(text) ||
    /[\u00c2-\u00f4][\u0080-\u00bf]/.test(text)
  );
}

/**
 * Conservatively normalize a Muse subscription `plan` label.
 *
 * Scoped strictly to `plan` (never performs global transcoding):
 * - Restores lossless Latin-1/CP1252 or exact GB18030 mojibake ONLY when it
 *   matches a known canonical Muse plan name (e.g. `免费版`, `免費版`, `Pro`).
 * - Leaves clean ASCII and normal non-ASCII plan names untouched.
 * - Drops unknown unrecoverable control-char/replacement-char garbage so a
 *   clean fallback candidate can take over (or display omits the broken label).
 */
export function normalizePlanLabel(raw) {
  if (typeof raw !== "string") return undefined;
  const text = raw.trim();
  if (text === "") return undefined;

  const fromGb = GB18030_PLAN_MOJIBAKE.get(text);
  if (fromGb !== undefined) return fromGb;

  // Check lossless Latin-1 / Windows-1252 -> UTF-8 reversal ONLY against known plan names.
  if (!/^[\x20-\x7e]+$/.test(text)) {
    const decoded = decodeLatin1OrCp1252AsUtf8(text);
    if (decoded !== undefined) {
      const known = KNOWN_PLAN_BY_LOWER.get(decoded.trim().toLowerCase());
      if (known !== undefined) return known;
    }
  }

  if (isGarbledPlanText(text)) return undefined;
  return text;
}

/** Pick the first clean or conservatively restored `plan` label among candidates. */
export function pickTrustedPlan(...candidates) {
  for (const candidate of candidates) {
    const normalized = normalizePlanLabel(candidate);
    if (normalized !== undefined) return normalized;
  }
  return undefined;
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function extractResetLabel(rawText) {
  if (typeof rawText !== "string") return undefined;
  const text = rawText.normalize("NFKC").trim();
  if (!text) return undefined;
  const match =
    /Weekly limit resets? on\s*([^\n]+)/i.exec(text) ??
    /(?:每(?:週|周|星期)|週|周)(?:限额|限額|上限|額度|额度)(?:重置|重設|恢复|恢復)(?:时间|時間|日期)?\s*[:：]?\s*([^\n]+)/.exec(
      text,
    ) ??
    /(?:限额|限額|上限|額度|额度)(?:重置|重設)(?:时间|時間|日期)?\s*[:：]\s*([^\n]+)/.exec(text);
  const value = match?.[1]?.trim();
  return value || undefined;
}

function parsePercentageFromLabel(line) {
  if (typeof line !== "string") return undefined;
  const normalized = line.normalize("NFKC");
  let match = /(?<![-\d.])(\d+(?:\.\d+)?)\s*%\s*(?:used(?![a-zA-Z0-9_-])|已(?:使)?用)/i.exec(normalized);
  if (match === null) {
    match = /(?:已(?:使)?用|(?<![a-zA-Z0-9_-])used)\s*[:：]?\s*(\d+(?:\.\d+)?)\s*%(?!\d)/i.exec(normalized);
  }
  if (match === null) return undefined;
  const beforeMatch = normalized.slice(0, match.index);
  if (/(?:\bnot\s+|\bno\s+|未)$/i.test(beforeMatch)) return undefined;
  const numOffset = match[0].indexOf(match[1]);
  const beforeNum = normalized.slice(0, match.index + numOffset);
  if (/[-\d.]$/.test(beforeNum)) return undefined;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value < 0 || value > 100) return undefined;
  return value;
}

function extractExtraLeftLabel(line) {
  if (typeof line !== "string") return undefined;
  const normalized = line.normalize("NFKC");
  const match = /[（(]([^）)]+)[）)]/.exec(normalized);
  const value = match?.[1]?.trim();
  return value || undefined;
}

/**
 * Validate and normalize an upstream quota reset timestamp into epoch **ms**.
 *
 * Observed Muse subscription payloads emit `usage.resetsAt` in Unix **seconds**
 * (10-digit integers such as `1797696000`). Millisecond epoch integers and
 * ISO-8601 instants with an explicit offset are also accepted. Ambiguous units,
 * non-integers, booleans, bare dates, and out-of-range numbers are rejected.
 */
export function normalizeResetTimestamp(raw, options = {}) {
  let ms;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || !Number.isInteger(raw)) return undefined;
    if (raw >= MIN_RESET_AT_SEC && raw <= MAX_RESET_AT_SEC) {
      ms = raw * 1000;
    } else if (raw >= MIN_RESET_AT_MS && raw <= MAX_RESET_AT_MS) {
      ms = raw;
    } else {
      return undefined;
    }
  } else if (typeof raw === "string") {
    const parsed = parseResetInstant(raw);
    if (parsed === undefined) return undefined;
    ms = parsed;
  } else {
    return undefined;
  }

  if (!Number.isFinite(ms) || ms < MIN_RESET_AT_MS || ms > MAX_RESET_AT_MS) return undefined;
  if (typeof options.nowMs === "number" && Number.isFinite(options.nowMs)) {
    if (typeof options.maxPastMs === "number" && Number.isFinite(options.maxPastMs)) {
      if (ms < options.nowMs - options.maxPastMs) return undefined;
    }
    if (typeof options.maxFutureMs === "number" && Number.isFinite(options.maxFutureMs)) {
      if (ms > options.nowMs + options.maxFutureMs) return undefined;
    }
  }
  return ms;
}

/**
 * Strict URL allowlist for Muse settings / subscription requests and final responses.
 *
 * Only HTTPS `https://muse.ai` on `/` , `/thread`, `/thread/*`, or explicit
 * `/api/(subscription|usage|quota|billing)(/*)` endpoints are accepted.
 */
export function isQuotaCandidateUrl(url) {
  if (typeof url !== "string" || !URL.canParse(url)) return false;
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || parsed.origin !== "https://muse.ai") return false;
  if (parsed.username || parsed.password) return false;
  const path = parsed.pathname.replace(/\/+$/, "") || "/";
  if (path === "/" || path === "/thread" || path.startsWith("/thread/")) return true;
  if (/^\/api\/(?:subscription|usage|quota|billing)(?:\/.*)?$/i.test(path)) return true;
  return false;
}

/**
 * Canonical origin + normalized pathname key for verifying that a final
 * response belongs to the same Muse endpoint that was requested.
 */
export function quotaCandidateTargetKey(url) {
  if (!isQuotaCandidateUrl(url)) return undefined;
  const parsed = new URL(url);
  const path = parsed.pathname.replace(/\/+$/, "") || "/";
  return `${parsed.origin}${path}`;
}

/**
 * Check whether an observed browser request is a plausible Muse settings /
 * subscription request worth correlating by `requestId`.
 *
 * Intentionally checks ONLY method + parsed HTTPS origin/pathname — never
 * inspects cookies, authorization headers, Next-Action hashes, or request bodies.
 */
export function isQuotaCandidateRequest({ method, url } = {}) {
  if (typeof method !== "string" || method.toUpperCase() !== "POST") return false;
  return isQuotaCandidateUrl(url);
}

function headerValue(headers, name) {
  if (!headers || typeof headers !== "object") return undefined;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target && typeof value === "string") return value;
  }
  return undefined;
}

/**
 * Check whether an observed response metadata frame is eligible for body read.
 *
 * Re-validates the final response URL against the strict Muse origin/path
 * allowlist and reads ONLY HTTP status, MIME / `content-type`, and
 * `content-length` / `encodedDataLength`; never reads cookies or auth headers.
 */
export function isQuotaCandidateResponse({ url, status, mimeType, headers, encodedDataLength } = {}) {
  if (!isQuotaCandidateUrl(url)) return false;
  if (typeof status !== "number" || !Number.isInteger(status) || status < 200 || status >= 300) {
    return false;
  }
  if (
    typeof encodedDataLength === "number" &&
    Number.isFinite(encodedDataLength) &&
    encodedDataLength > MAX_SUBSCRIPTION_BODY_BYTES
  ) {
    return false;
  }
  const contentLengthRaw = headerValue(headers, "content-length");
  if (contentLengthRaw !== undefined) {
    const contentLength = Number(contentLengthRaw.trim());
    if (Number.isFinite(contentLength) && contentLength > MAX_SUBSCRIPTION_BODY_BYTES) {
      return false;
    }
  }
  const rawMime =
    (typeof mimeType === "string" && mimeType.trim() !== "" ? mimeType : headerValue(headers, "content-type")) ??
    "";
  const normalizedMime = rawMime.split(";")[0].trim().toLowerCase();
  if (!ALLOWED_QUOTA_RESPONSE_MIMES.has(normalizedMime)) return false;
  return true;
}

function isFailedEnvelope(node) {
  if (!isPlainObject(node)) return false;
  if (node.success === false || node.ok === false) return true;
  if (
    node.error !== undefined &&
    node.error !== null &&
    node.error !== false &&
    node.error !== ""
  ) {
    return true;
  }
  if (Array.isArray(node.errors) && node.errors.length > 0) return true;
  if (
    typeof node.status === "string" &&
    /^(?:error|failed|failure|denied|unauthorized|forbidden)$/i.test(node.status.trim())
  ) {
    return true;
  }
  return false;
}

function hasSubscriptionContext(obj) {
  return (
    typeof obj.subscriptionType === "string" ||
    isPlainObject(obj.tier) ||
    typeof obj.statusSubtitle === "string" ||
    typeof obj.usageRowLabel === "string" ||
    typeof obj.usageRowValueLabel === "string" ||
    typeof obj.topupRowLabel === "string" ||
    typeof obj.topupRowValueLabel === "string" ||
    typeof obj.topupBalance === "number" ||
    typeof obj.topupTotal === "number"
  );
}

function extractSubscriptionCandidate(sub, options = {}) {
  if (!isPlainObject(sub)) return { status: "invalid" };
  if (isFailedEnvelope(sub)) return { status: "error" };

  const usage = sub.usage;
  if (!isPlainObject(usage)) return { status: "invalid" };
  if (isFailedEnvelope(usage)) return { status: "error" };

  const percentUsed = usage.percentUsed;
  if (typeof percentUsed !== "number" || !Number.isFinite(percentUsed) || percentUsed < 0 || percentUsed > 100) {
    return { status: "invalid" };
  }

  let resetAt;
  if (usage.resetsAt !== undefined && usage.resetsAt !== null) {
    resetAt = normalizeResetTimestamp(usage.resetsAt, options);
  }

  const plan = pickTrustedPlan(
    sub.usageRowLabel,
    isPlainObject(sub.tier) ? sub.tier.name : undefined,
  );

  const reset = typeof sub.statusSubtitle === "string" ? extractResetLabel(sub.statusSubtitle) : undefined;

  // Keep top-up / extra allowance strictly separate from weekly `usedPct`.
  // Never treat null/undefined as 0 and never convert opaque raw top-up units
  // (`topupBalance` / `topupTotal`) into token counts.
  let extraUsedPct;
  let extraLeft;
  if (typeof sub.topupRowValueLabel === "string" && sub.topupRowValueLabel.trim() !== "") {
    extraUsedPct = parsePercentageFromLabel(sub.topupRowValueLabel);
    extraLeft = extractExtraLeftLabel(sub.topupRowValueLabel);
  }
  if (
    extraUsedPct === undefined &&
    typeof sub.topupTotal === "number" &&
    Number.isFinite(sub.topupTotal) &&
    sub.topupTotal > 0 &&
    typeof sub.topupBalance === "number" &&
    Number.isFinite(sub.topupBalance) &&
    sub.topupBalance >= 0 &&
    sub.topupBalance <= sub.topupTotal
  ) {
    extraUsedPct = Math.round(((sub.topupTotal - sub.topupBalance) / sub.topupTotal) * 1000) / 10;
  }

  const candidate = {
    found: true,
    source: "network",
    scope: "weekly",
    usedPct: percentUsed,
    ...(resetAt !== undefined ? { resetAt } : {}),
    ...(plan !== undefined ? { plan } : {}),
    ...(reset !== undefined ? { reset } : {}),
    ...(extraUsedPct !== undefined ? { extraUsedPct } : {}),
    ...(extraLeft !== undefined ? { extraLeft } : {}),
  };
  return { status: "ok", candidate };
}

function parseFlightJsonValues(text, maxLines) {
  const bytes = Buffer.from(text, "utf8");
  const values = [];
  let pos = 0;
  let lineCount = 0;
  let sawErrorRow = false;

  while (pos < bytes.length) {
    // Skip blank lines / CR / LF between rows.
    while (pos < bytes.length && (bytes[pos] === 0x0a || bytes[pos] === 0x0d)) pos += 1;
    if (pos >= bytes.length) break;

    lineCount += 1;
    if (lineCount > maxLines) return { ok: false, reason: "too-many-lines", values: [], sawErrorRow };

    const colon = bytes.indexOf(0x3a, pos); // ':'
    const nl = bytes.indexOf(0x0a, pos);
    const lineEnd = nl === -1 ? bytes.length : nl;
    if (colon === -1 || colon > lineEnd) {
      pos = lineEnd + 1;
      continue;
    }

    const rowId = bytes.subarray(pos, colon).toString("utf8");
    if (!/^[0-9a-fA-F]{1,16}$/.test(rowId)) {
      pos = lineEnd + 1;
      continue;
    }

    const payloadStart = colon + 1;
    if (payloadStart >= bytes.length) break;
    const tag = bytes[payloadStart];

    // Flight raw text/binary chunks: `<id>:T<hexByteLen>,<bytes>` (or `B`).
    // Advance by the declared byte count (clamped to EOF if truncated) so
    // arbitrary user text inside a `T` chunk cannot spoof a subsequent row.
    if (tag === 0x54 || tag === 0x42) {
      const comma = bytes.indexOf(0x2c, payloadStart + 1);
      if (comma !== -1 && comma <= lineEnd) {
        const hexLen = bytes.subarray(payloadStart + 1, comma).toString("utf8");
        if (/^[0-9a-fA-F]{1,8}$/.test(hexLen)) {
          const byteLen = Number.parseInt(hexLen, 16);
          if (Number.isFinite(byteLen) && byteLen >= 0) {
            pos = Math.min(bytes.length, comma + 1 + byteLen);
            continue;
          }
        }
      }
      pos = lineEnd + 1;
      continue;
    }

    if (tag === 0x45) {
      // Flight error row: `E{...}`
      sawErrorRow = true;
      pos = lineEnd + 1;
      continue;
    }

    if (tag === 0x7b || tag === 0x5b) {
      // '{' or '['
      let end = lineEnd;
      if (end > payloadStart && bytes[end - 1] === 0x0d) end -= 1;
      const jsonText = bytes.subarray(payloadStart, end).toString("utf8");
      try {
        values.push(JSON.parse(jsonText));
      } catch {
        /* ignore malformed non-JSON line */
      }
    }

    pos = lineEnd + 1;
  }

  return { ok: true, values, sawErrorRow };
}

function collectSubscriptionCandidates(roots, options) {
  const candidates = [];
  let errorResponses = 0;
  let invalidCandidates = 0;
  let visited = 0;

  const visit = (node, depth) => {
    if (visited >= MAX_WALK_NODES || depth > MAX_WALK_DEPTH) return;
    if (node === null || typeof node !== "object") return;
    visited += 1;

    if (Array.isArray(node)) {
      for (const item of node) {
        if (visited >= MAX_WALK_NODES) break;
        visit(item, depth + 1);
      }
      return;
    }

    if (!isPlainObject(node)) return;

    // Preserve enclosing parent failure semantics across JSON, Flight rows,
    // nested `data` / `result` / `payload`, and `error` wrappers: stale or
    // cached subscription objects nested inside a failed envelope must NEVER
    // be extracted as a valid current reading.
    if (isFailedEnvelope(node)) {
      errorResponses += 1;
      return;
    }

    // Shape 1: explicit wrapper `{ success?, subscription: { ... } }`
    if (Object.prototype.hasOwnProperty.call(node, "subscription")) {
      if (isPlainObject(node.subscription)) {
        const extracted = extractSubscriptionCandidate(node.subscription, options);
        if (extracted.status === "ok") candidates.push(extracted.candidate);
        else if (extracted.status === "error") errorResponses += 1;
        else invalidCandidates += 1;
      } else if (node.subscription !== null && node.subscription !== undefined) {
        invalidCandidates += 1;
      }
      // Do not re-visit `node.subscription` as a second candidate, but still
      // inspect sibling keys if any exist.
      for (const [key, value] of Object.entries(node)) {
        if (key === "subscription") continue;
        if (visited >= MAX_WALK_NODES) break;
        visit(value, depth + 1);
      }
      return;
    }

    // Shape 2: direct subscription object with `usage` + subscription context
    if (Object.prototype.hasOwnProperty.call(node, "usage") && hasSubscriptionContext(node)) {
      const extracted = extractSubscriptionCandidate(node, options);
      if (extracted.status === "ok") candidates.push(extracted.candidate);
      else if (extracted.status === "error") errorResponses += 1;
      else invalidCandidates += 1;
      return;
    }

    for (const value of Object.values(node)) {
      if (visited >= MAX_WALK_NODES) break;
      visit(value, depth + 1);
    }
  };

  for (const root of roots) visit(root, 0);
  return { candidates, errorResponses, invalidCandidates };
}

function candidatesConflict(a, b) {
  if (a.usedPct !== b.usedPct) return true;
  if (a.resetAt !== b.resetAt) return true;
  if (a.extraUsedPct !== undefined && b.extraUsedPct !== undefined && a.extraUsedPct !== b.extraUsedPct) {
    return true;
  }
  return false;
}

/**
 * Safely parse a structured Muse subscription payload (direct JSON or Next.js
 * Flight line format) into weekly + extra quota figures.
 *
 * Strictly bounded by byte size, line count, and walk depth/nodes. Never
 * executes code, never extracts identity, and rejects error payloads,
 * out-of-range/wrong-type values, and conflicting candidates.
 */
export function parseQuotaFromSubscriptionPayload(
  rawBody,
  { maxBytes = MAX_SUBSCRIPTION_BODY_BYTES, maxLines = MAX_SUBSCRIPTION_LINES, nowMs, maxPastMs, maxFutureMs } = {},
) {
  if (typeof rawBody !== "string") return { found: false, reason: "invalid-input" };
  if (Buffer.byteLength(rawBody, "utf8") > maxBytes) return { found: false, reason: "too-large" };

  const rawNoBom = rawBody.replace(/^\uFEFF/, "");
  const text = rawNoBom.trim();
  if (text === "") return { found: false, reason: "empty" };

  let roots = [];
  let sawErrorRow = false;

  if (text.startsWith("{") || text.startsWith("[")) {
    try {
      const parsed = JSON.parse(text);
      if (isFailedEnvelope(parsed)) {
        return { found: false, reason: "error-response" };
      }
      roots = [parsed];
    } catch {
      return { found: false, reason: "invalid-json" };
    }
  } else {
    const flight = parseFlightJsonValues(rawNoBom, maxLines);
    if (!flight.ok) return { found: false, reason: flight.reason };
    roots = flight.values;
    sawErrorRow = flight.sawErrorRow;
  }

  if (sawErrorRow) {
    return { found: false, reason: "error-response" };
  }
  if (roots.length === 0) {
    return { found: false, reason: "no-subscription" };
  }

  const { candidates, errorResponses } = collectSubscriptionCandidates(roots, {
    nowMs,
    maxPastMs,
    maxFutureMs,
  });

  if (errorResponses > 0) {
    return { found: false, reason: "error-response" };
  }
  if (candidates.length === 0) {
    return { found: false, reason: "no-subscription" };
  }

  const chosen = { ...candidates[0] };
  for (let i = 1; i < candidates.length; i += 1) {
    if (candidatesConflict(chosen, candidates[i])) {
      return { found: false, conflict: true, reason: "conflicting-candidates" };
    }
    if (chosen.plan === undefined && candidates[i].plan !== undefined) chosen.plan = candidates[i].plan;
    if (chosen.reset === undefined && candidates[i].reset !== undefined) chosen.reset = candidates[i].reset;
    if (chosen.extraUsedPct === undefined && candidates[i].extraUsedPct !== undefined) {
      chosen.extraUsedPct = candidates[i].extraUsedPct;
    }
    if (chosen.extraLeft === undefined && candidates[i].extraLeft !== undefined) {
      chosen.extraLeft = candidates[i].extraLeft;
    }
  }

  return chosen;
}

/**
 * Merge a structured network quota reading (preferred) with a DOM reading
 * (fallback, optional display fields, and identity).
 *
 * Network readings never supply or verify account identity; missing optional
 * fields fall back to DOM without ever turning null/undefined into 0.
 */
export function mergeQuotaReadings(networkReading, domReading) {
  if (networkReading?.found === true) {
    const merged = {
      found: true,
      source: "network",
      scope: "weekly",
      usedPct: networkReading.usedPct,
      ...(networkReading.resetAt !== undefined ? { resetAt: networkReading.resetAt } : {}),
      plan: pickTrustedPlan(networkReading.plan, domReading?.plan),
      reset: networkReading.reset ?? domReading?.reset,
      extraUsedPct:
        networkReading.extraUsedPct !== undefined ? networkReading.extraUsedPct : domReading?.extraUsedPct,
      extraLeft: networkReading.extraLeft ?? domReading?.extraLeft,
      extraExpires: networkReading.extraExpires ?? domReading?.extraExpires,
    };
    if (domReading?.identity) merged.identity = domReading.identity;
    return merged;
  }
  if (domReading?.found === true) {
    return { ...domReading, source: "dom" };
  }
  return { found: false };
}

/**
 * Project a quota object onto the strict allowlist of fields safe to expose
 * over HTTP, in `snapshot()`, and to the settings/pill UI.
 *
 * Strips internal fields (`raw`, `identity`, `identityVerified`,
 * `verifiedIdentityKey`, response headers/bodies, etc.) so object spreads can
 * never leak upstream text or verification keys.
 */
export function pickPublicQuota(quota) {
  if (!quota || typeof quota !== "object") return undefined;
  const out = {};
  if (typeof quota.ok === "boolean") out.ok = quota.ok;
  if (typeof quota.status === "string") out.status = quota.status;
  if (typeof quota.code === "string") out.code = quota.code;
  if (typeof quota.cached === "boolean") out.cached = quota.cached;
  if (typeof quota.offline === "boolean") out.offline = quota.offline;
  if (typeof quota.usedPct === "number" && Number.isFinite(quota.usedPct)) out.usedPct = quota.usedPct;
  if (typeof quota.scope === "string" && quota.scope !== "") out.scope = quota.scope;
  const safePlan = normalizePlanLabel(quota.plan);
  if (safePlan !== undefined) out.plan = safePlan;
  if (typeof quota.reset === "string" && quota.reset !== "") out.reset = quota.reset;
  if (
    typeof quota.resetAt === "number" &&
    Number.isFinite(quota.resetAt) &&
    quota.resetAt >= MIN_RESET_AT_MS &&
    quota.resetAt <= MAX_RESET_AT_MS
  ) {
    out.resetAt = quota.resetAt;
  }
  if (typeof quota.extraUsedPct === "number" && Number.isFinite(quota.extraUsedPct)) {
    out.extraUsedPct = quota.extraUsedPct;
  }
  if (typeof quota.extraLeft === "string" && quota.extraLeft !== "") out.extraLeft = quota.extraLeft;
  if (typeof quota.extraExpires === "string" && quota.extraExpires !== "") out.extraExpires = quota.extraExpires;
  if (typeof quota.at === "number" && Number.isFinite(quota.at)) out.at = quota.at;
  if (typeof quota.stale === "boolean") out.stale = quota.stale;
  if (typeof quota.error === "string" && quota.error !== "") out.error = quota.error;
  if (typeof quota.reason === "string" && quota.reason !== "") out.reason = quota.reason;
  if (typeof quota.text === "string" && quota.text !== "") out.text = quota.text;
  return out;
}

/**
 * Format a validated epoch-ms `resetAt` timestamp into an unambiguous local
 * date+time string (including year, month, day, hour, and minute) for the
 * active locale and display timezone.
 *
 * Pure display helper: returns `undefined` for missing/invalid/out-of-range
 * values and never writes formatted text back to storage.
 */
export function formatResetAt(resetAt, { locale = "zh-CN", timeZone } = {}) {
  if (
    typeof resetAt !== "number" ||
    !Number.isFinite(resetAt) ||
    resetAt < MIN_RESET_AT_MS ||
    resetAt > MAX_RESET_AT_MS
  ) {
    return undefined;
  }
  const rawLocale = typeof locale === "string" && locale.trim() !== "" ? locale.trim() : "zh-CN";
  const tag = rawLocale.toLowerCase() === "zh"
    ? "zh-CN"
    : rawLocale.toLowerCase() === "en"
      ? "en-US"
      : rawLocale;
  const options = {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    ...(typeof timeZone === "string" && timeZone.trim() !== "" ? { timeZone: timeZone.trim() } : {}),
  };
  try {
    return new Intl.DateTimeFormat(tag, options).format(new Date(resetAt));
  } catch {
    try {
      const fallbackTag = rawLocale.toLowerCase().startsWith("zh") ? "zh-CN" : "en-US";
      return new Intl.DateTimeFormat(fallbackTag, options).format(new Date(resetAt));
    } catch {
      return undefined;
    }
  }
}

/**
 * Resolve the display string for a quota object's reset time.
 *
 * Use the same instant as account selection. A date-only panel label may
 * refer to the previous day in another timezone. Keep it as a fallback.
 */
export function formatQuotaReset(quota, options = {}) {
  const local = formatResetAt(quota?.resetAt, options);
  if (local) return local;
  return typeof quota?.reset === "string" ? quota.reset.trim() || undefined : undefined;
}

/**
 * Page-side snapshot for Meta Accounts Center.
 *
 * Strictly scopes text extraction to an explicit main account container
 * (`main` / `[role="main"]`) and skips hidden nodes, footer, help/support
 * links, and `mailto:` anchors. Never falls back to unfiltered `document.body`
 * text when the main container is absent, empty, or throws.
 */
export function pageMetaAccountsSnapshot() {
  const root = document.querySelector('main,[role="main"]');
  let accountText = "";
  if (root) {
    try {
      const excluded = 'footer,[role="contentinfo"],script,style,noscript,a[href*="help"],a[href*="support"],a[href^="mailto:"],[hidden],[inert],[aria-hidden="true"]';
      const chunks = [];
      const lines = value => value.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      // Meta can hide a card's presentation subtree from screen readers
      // and put the two visible lines on the accessible link instead. Never
      // read arbitrary hidden text or unrelated links to infer an account.
      for (const link of root.querySelectorAll('[role="listitem"] a[role="link"][aria-label][href]')) {
        if (link.closest(excluded) || !link.getClientRects().length || getComputedStyle(link).visibility !== "visible") continue;
        const target = new URL(link.href, location.href);
        if (target.origin !== "https://accountscenter.meta.com" || target.username || target.password) continue;
        const label = lines(link.getAttribute("aria-label"));
        const visible = lines(link.innerText);
        if (label.length !== 2 || visible.length !== 2 || label.some((line, i) => line !== visible[i])) continue;
        if (!/^\S+@\S+\.\S+$/.test(label[0]) || !/^\d+\s*(?:profiles?|个主页|個個人檔案|個主頁)$/i.test(label[1])) continue;
        chunks.push(...label);
        if (chunks.length > 250) break;
      }
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        const text = (node.nodeValue || "").trim();
        if (!text) continue;
        const el = node.parentElement;
        if (!el) continue;
        if (el.closest(excluded)) continue;
        if (el.getClientRects().length === 0 || getComputedStyle(el).visibility === "hidden") continue;
        chunks.push(text);
        if (chunks.length > 250) break;
      }
      // Truncation could discard a second identity or a challenge notice.
      const text = chunks.length <= 250 ? chunks.join("\n") : "";
      if (text.length <= 4000) accountText = text;
    } catch {
      accountText = "";
    }
  }
  return {
    href: location.href,
    readyState: document.readyState,
    hasAccountArea: Boolean(root),
    accountText,
  };
}

/**
 * Parse the Muse usage dialog text into structured weekly + extra allowance
 * numbers (plus any account header identity if present).
 *
 * Wording measured on the live panel (simplified Chinese):
 *
 *   使用情况 / 免费版 / 周限额重置时间:11月22日 / 已使用 24%
 *   额外的使用额度 / 从不过期 / 已使用 0%(剩余 10 亿个口令) / 升级
 */
export function parseQuota(rawText) {
  // NFKC expands characters such as the CP1252 ellipsis. Keep the original
  // lines for lossless plan-name repair, and normalize the numeric UI as usual.
  const original = String(rawText ?? "").split("\n").map(line => line.trim()).filter(Boolean);
  const all = original.map(line => line.normalize("NFKC"));

  // The panel is a settings dialog: start after the usage heading, stop before
  // whatever follows, so account text above cannot be read as usage.
  const start = all.findIndex((line) => /^(?:usage|用量|使用量|使用情况|使用情況)$/i.test(line));
  let lines = start >= 0 ? all.slice(start + 1) : all;
  const end = lines.findIndex((line) =>
    /^(?:language|语言|語言|升级|升級|退出|upgrade)$/i.test(line),
  );
  if (end >= 0) lines = lines.slice(0, end);

  const out = { found: false, raw: lines.slice(0, 40).join("\n") };

  for (const [index, line] of lines.entries()) {
    const label = original[start + 1 + index];
    const cleaned = normalizePlanLabel(label)?.normalize("NFKC") ?? normalizePlanLabel(line);
    if (cleaned && /^.{1,60}?(?:\s+plan|計劃|计划|方案)$/i.test(cleaned)) {
      out.plan = cleaned;
      break;
    }
    if (
      cleaned &&
      /^(?:免费版|免費版|免费计划|免費計劃|专业版|專業版|标准版|標準版|团队版|團隊版|企业版|企業版|free|pro|plus|team)$/i.test(
        cleaned,
      )
    ) {
      out.plan = cleaned;
      break;
    }
  }

  const joined = lines.join("\n");

  const reset =
    /Weekly limit resets? on\s*([^\n]+)/i.exec(joined) ??
    /(?:每(?:週|周|星期)|週|周)(?:限额|限額|上限|額度|额度)(?:重置|重設|恢复|恢復)(?:时间|時間|日期)?\s*[:：]?\s*([^\n]+)/.exec(
      joined,
    ) ??
    /(?:限额|限額|上限|額度|额度)(?:重置|重設)(?:时间|時間|日期)?\s*[:：]\s*([^\n]+)/.exec(joined);
  if (reset !== null) out.reset = reset[1].trim();

  const extraAt = lines.findIndex((line) =>
    /^(?:(?:Additional|Extra)\s+(?:tokens|usage|allowance|credits)|(?:額外|额外)(?:的)?[^\n]{0,12}(?:使用額度|使用额度|額度|额度|符元|符記|代幣|代币|令牌|憑證|凭证|tokens))/i.test(
      line,
    ),
  );

  // The weekly percentage is the first one *before* the extra section — or the
  // first overall when the panel shows no extra allowance at all.
  const weeklyLines = extraAt >= 0 ? lines.slice(0, extraAt) : lines;
  for (const line of weeklyLines) {
    const value = parsePercentageFromLabel(line);
    if (value !== undefined) {
      out.usedPct = value;
      break;
    }
  }

  if (extraAt >= 0) {
    for (const line of lines.slice(extraAt)) {
      const value = parsePercentageFromLabel(line);
      if (value !== undefined) {
        out.extraUsedPct = value;
        const left = /[（(]([^）)]+)[）)]/.exec(line);
        if (left !== null) out.extraLeft = left[1].trim();
        break;
      }
    }
  }
  out.extraExpires = /Never expires|永不過期|永不过期|从不过期|從不過期/i.test(joined)
    ? "never"
    : undefined;

  out.found = out.usedPct !== undefined;
  out.scope = "weekly";
  const identity = parseIdentityFromDialog(rawText, { source: "settings-dialog" });
  if (identity) out.identity = identity;
  return out;
}

/**
 * Read the signed-in Meta Account identifier in a temporary background tab.
 *
 * Muse itself does not render or return the signed-in email on `muse.ai`; its
 * "Meta Account" button links to `accountscenter.meta.com`, which shares the
 * same authenticated browser profile. Opening and closing a dedicated CDP
 * target keeps the main `muse.ai` chat tab completely untouched.
 */
export async function readMetaAccountIdentity(connection, { timeoutMs = 15_000 } = {}) {
  if (!connection || typeof connection.send !== "function") return undefined;
  let targetId;
  let sessionId;
  let aux;
  try {
    const created = await connection.send(
      "Target.createTarget",
      { url: META_ACCOUNTS_HOME_URL },
      { timeoutMs: Math.min(timeoutMs, 10_000) },
    );
    targetId = created?.targetId;
    if (!targetId) return undefined;
    const attached = await connection.send(
      "Target.attachToTarget",
      { targetId, flatten: true },
      { timeoutMs: Math.min(timeoutMs, 10_000) },
    );
    sessionId = attached?.sessionId;
    if (!sessionId) return undefined;
    aux = new CdpPage(connection, sessionId, targetId);
    const expr = `((${pageMetaAccountsSnapshot.toString()})())`;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const remaining = Math.max(500, deadline - Date.now());
      const snap = await aux
        .js(expr, { timeoutMs: Math.min(remaining, 4_000) })
        .catch(() => undefined);
      if (snap && typeof snap === "object") {
        const href = String(snap.href || "");
        const urlKind = classifyMetaAccountsUrl(href);
        if (urlKind === "rejected") {
          return undefined;
        }
        if (urlKind === "allowed") {
          // Only parse filtered `accountText` from the confirmed account area.
          // Never fall back to unfiltered full-page `text` when `accountText`
          // is empty or missing.
          const content = typeof snap.accountText === "string" ? snap.accountText : "";
          if (content.trim() !== "") {
            const inspected = inspectMetaAccountsCenterPage(content, { url: href });
            if (inspected.status === "ok") return inspected.identity;
            if (inspected.status === "rejected" || inspected.status === "ambiguous") {
              return undefined;
            }
          }
        }
      }
      const left = deadline - Date.now();
      if (left <= 0) break;
      await delay(Math.min(300, left));
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    if (aux) {
      await aux.detach().catch(() => {});
    } else if (sessionId) {
      await connection
        .send("Target.detachFromTarget", { sessionId }, { timeoutMs: 3_000 })
        .catch(() => {});
    }
    if (targetId) {
      await connection.send("Target.closeTarget", { targetId }, { timeoutMs: 3_000 }).catch(() => {});
    }
  }
}
