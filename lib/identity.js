/**
 * Real Muse account identity parsing, normalization, privacy masking, and
 * duplicate-login detection.
 *
 * Pure and dependency-free. Nothing here ever touches cookies, session tokens,
 * or passwords: only non-secret human identifiers (email, display name, handle)
 * that let a user tell which Muse account lives inside each browser profile.
 */

import { createHash } from "node:crypto";
import { asRecord } from "./values.js";

const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const EMAIL_GLOBAL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const STANDALONE_EMAIL_PATTERN = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
const PHONE_HANDLE_PATTERN = /^\+?[0-9][0-9\s\-()]{6,20}$/;
const SERVICE_MAILBOX_PATTERN = /^(?:no-?reply|do-?not-?reply|mailer-daemon|postmaster|support|help|abuse)@/i;
const VALID_SOURCES = new Set(["session", "settings-dialog", "settings-menu", "meta-accounts-center", "page"]);
const RELIABLE_LEGACY_SOURCES = new Set(["session", "settings-dialog", "settings-menu", "meta-accounts-center"]);

/**
 * UI chrome labels that frequently appear right above an email address in a
 * settings dialog or account menu and must never be mistaken for a person's
 * display name.
 */
const GENERIC_CHROME_LINE =
  /^(?:settings?|account|profile|email|e-mail|user|username|usage|plan|billing|language|theme|appearance|preferences?|general|security|privacy|manage(?:\s+account)?|sign\s*(?:out|in)|log\s*(?:out|in)|upgrade|close|menu|free|pro|plus|team|enterprise|help(?:\s+center)?|support(?:\s+center)?|meta\s+account|accounts?\s+center|contact(?:\s+info(?:rmation)?)?|personal\s+details|设置|設定|账号|帳號|账户|帳戶|个人资料|個人資料|个人详情|個人詳情|邮箱|郵箱|电子邮件|電子郵件|用户名|用戶名|用量|使用量|使用情况|使用情況|计划|計劃|方案|语言|語言|外观|外觀|通用|安全|隐私|隱私|管理(?:账号|帳號|账户|帳戶)?|退出(?:登录|登入)?|登出|登录|登入|升级|升級|关闭|關閉|免费版|免費版|专业版|專業版|标准版|標準版|团队版|團隊版|企业版|企業版|帮助中心|幫助中心|客服|联系方式|联系信息|账户中心|帳戶中心|Meta\s*账户|Meta\s*帳戶)$/i;

const GENERIC_CHROME_PREFIX =
  /^(?:(?:(?:primary\s+)?(?:email|e-mail|mail)|account|user|username|name|display\s*name|邮箱|郵箱|电子邮件|電子郵件|账号|帳號|账户|帳戶|当前账号|當前帳號|用户名|用戶名|昵称|暱稱|姓名|名称|名稱)\s*[:：]\s*|(?:signed\s+in\s+as|logged\s+in\s+as)\s+)/i;

const ACCOUNT_EMAIL_LABEL_PREFIX =
  /^(?:(?:(?:primary\s+)?(?:email|e-mail|mail)|account|user|username|邮箱|郵箱|电子邮件|電子郵件|账号|帳號|账户|帳戶|当前账号|當前帳號)\s*[:：]\s*|(?:signed\s+in\s+as|logged\s+in\s+as)\s+)/i;

const META_ACCOUNTS_ORIGIN = "https://accountscenter.meta.com";
const META_ACCOUNTS_ALLOWED_PATHS = new Set([
  "/",
  "/home",
  "/profiles",
  "/personal_info",
  "/personal_info/contact_points",
  "/youraccount/contact_points",
]);

const META_REJECT_PAGE_PATTERNS = [
  /^(?:help\s*center|meta\s+help\s+center|support\s+center|帮助中心|幫助中心|支持中心)$/i,
  /^(?:log\s*in|sign\s*in|log\s+into\s+meta|continue\s+with\s+(?:facebook|email|instagram)|登录|登入)$/i,
  /\b(?:enter\s+your\s+password|forgot\s+password|create\s+new\s+account|two-?factor\s+authentication|enter\s+the\s+(?:6-digit\s+)?(?:login\s+|security\s+)?code|verify\s+your\s+identity|confirm\s+(?:your\s+identity|it'?s\s+you)|something\s+went\s+wrong|this\s+page\s+isn'?t\s+available|page\s+not\s+found|content\s+isn'?t\s+available|access\s+denied|temporarily\s+unavailable)\b/i,
  /(?:请输入密码|請輸入密碼|忘记密码|忘記密碼|输入验证码|輸入驗證碼|双重验证|雙重驗證|身份验证|身份驗證|安全验证|安全驗證|出错了|出錯了|此页面无法访问|此頁面無法訪問|页面不存在|頁面不存在|发生错误|發生錯誤)/,
];

const META_POSITIVE_ANCHOR_PATTERNS = [
  /^\d+\s*(?:profiles?|个主页|個個人檔案|個主頁)$/i,
  /^(?:meta\s+account|accounts?\s+center|contact\s+info(?:rmation)?|personal\s+details|Meta\s*账户|Meta\s*帳戶|账户中心|帳戶中心|联系方式|联系信息|个人详情|個人詳情)$/i,
];

const PROFILE_COUNT_PATTERN = /^\d+\s*(?:profiles?|个主页|個個人檔案|個主頁)$/i;
const HELP_OR_SUPPORT_LINE = /\b(?:help\s*center|contact\s+us|support|customer\s+service|feedback|report\s+a\s+problem|privacy\s+policy|terms\s+of\s+service)\b|(?:帮助中心|幫助中心|联系我们|聯繫我們|客服|反馈|反饋|隐私政策|隱私政策|服务条款|服務條款)/i;

function cleanText(value, maxLen) {
  if (typeof value !== "string") return undefined;
  const cleaned = value.normalize("NFKC").replace(/\s+/g, " ").trim();
  if (cleaned === "") return undefined;
  return cleaned.slice(0, maxLen);
}

function isValidPhoneHandle(value) {
  if (typeof value !== "string") return false;
  const text = value.normalize("NFKC").trim();
  if (!PHONE_HANDLE_PATTERN.test(text)) return false;
  const digits = text.replace(/\D/g, "");
  return digits.length >= 7 && digits.length <= 15;
}

/** Extract and validate one email address from a string, or `undefined`. */
export function extractEmail(value) {
  if (typeof value !== "string") return undefined;
  const match = EMAIL_PATTERN.exec(value.normalize("NFKC"));
  if (match === null) return undefined;
  const email = match[0].trim();
  // Reject malformed domains with consecutive dots or leading/trailing dots.
  const at = email.indexOf("@");
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  if (!local || !domain || domain.startsWith(".") || domain.endsWith(".") || domain.includes("..")) {
    return undefined;
  }
  return email.slice(0, 120);
}

/**
 * Parse a pure syntactic email address (for explicit tool arguments or
 * identity fields) without applying webpage prose/help credibility filters.
 *
 * Keeps addresses such as `alice+feedback@example.test` or
 * `support@mybrand.test` classified as exact email addresses rather than
 * falling back to plain slot labels.
 */
export function parseExactEmailAddress(value) {
  if (typeof value !== "string") return undefined;
  const trimmed = value.normalize("NFKC").trim();
  if (trimmed === "" || trimmed.length > 120) return undefined;
  if (!STANDALONE_EMAIL_PATTERN.test(trimmed)) return undefined;
  return extractEmail(trimmed);
}

/**
 * Normalize a standalone phone-like identifier by removing formatting
 * whitespace, hyphens, and parentheses while strictly preserving a leading `+`.
 *
 * Does NOT invent or strip country codes, so `+1 202-555-0147` (`+12025550147`)
 * and `202-555-0147` (`2025550147`) stay distinct and are never merged.
 */
export function normalizePhoneIdentifier(value) {
  if (typeof value !== "string") return undefined;
  const trimmed = value.normalize("NFKC").trim();
  if (!isValidPhoneHandle(trimmed)) return undefined;
  const hasPlus = trimmed.startsWith("+");
  const digits = trimmed.replace(/\D/g, "");
  return hasPlus ? `+${digits}` : digits;
}

/**
 * Derive a canonical identity key (`email:...` or `handle:...`) from a direct
 * user/tool input string when it is syntactically an email address or phone
 * number; returns `undefined` for ordinary slot IDs or custom labels.
 */
export function canonicalIdentityKeyForInput(value) {
  const email = parseExactEmailAddress(value);
  if (email) return `email:${email.toLowerCase()}`;
  const phone = normalizePhoneIdentifier(value);
  if (phone) return `handle:${phone}`;
  return undefined;
}

/**
 * Extract an email ONLY when the line itself is a standalone email address or
 * carries an explicit account/email field label (e.g. `Email: a@b.com`).
 *
 * Rejects prose sentences such as `"Discuss a draft for visitor@example.test"`
 * or `"Contact support@example.invalid"` as well as service mailboxes.
 */
export function extractStandaloneEmail(value, { rejectServiceMailbox = true } = {}) {
  if (typeof value !== "string") return undefined;
  const normalized = value.normalize("NFKC").replace(/\s+/g, " ").trim();
  if (normalized === "" || normalized.length > 160) return undefined;
  const stripped = normalized.replace(ACCOUNT_EMAIL_LABEL_PREFIX, "").trim();
  // Requiring the entire (prefix-stripped) line to match an email address
  // automatically rejects prose such as "Contact support@example.invalid" or
  // "Send feedback to ..." without rejecting legitimate plus-addressed emails
  // like "alice+feedback@example.test".
  if (!STANDALONE_EMAIL_PATTERN.test(stripped)) return undefined;
  const email = extractEmail(stripped);
  if (!email) return undefined;
  if (rejectServiceMailbox && SERVICE_MAILBOX_PATTERN.test(email)) return undefined;
  return email;
}

function cleanDisplayName(value, email, handle) {
  let text = cleanText(value, 80);
  if (text === undefined) return undefined;
  text = text.replace(GENERIC_CHROME_PREFIX, "").trim();
  if (text === "") return undefined;
  if (GENERIC_CHROME_LINE.test(text)) return undefined;
  if (EMAIL_PATTERN.test(text)) return undefined;
  if (HELP_OR_SUPPORT_LINE.test(text)) return undefined;
  // Reject full sentences / instructional copy so UI descriptions never become a name.
  if (text.length > 48 || /[.。?!？！]$/.test(text)) return undefined;
  // Single ASCII letter or digit is almost always an avatar monogram, not a name.
  if (/^[A-Za-z0-9]$/.test(text)) return undefined;
  if (/\d+\s*%/.test(text)) return undefined;
  if (email && text.toLowerCase() === email.toLowerCase()) return undefined;
  if (handle && text.toLowerCase() === handle.toLowerCase()) return undefined;
  return text;
}

function cleanHandle(value, email) {
  let text = cleanText(value, 80);
  if (text === undefined) return undefined;
  text = text.replace(GENERIC_CHROME_PREFIX, "").trim();
  if (text === "" || GENERIC_CHROME_LINE.test(text)) return undefined;
  if (email && text.toLowerCase() === email.toLowerCase()) return undefined;
  // A handle should not be an arbitrary multi-word sentence.
  if (/\s{2,}/.test(text) || text.split(" ").length > 3) return undefined;
  return text;
}

/**
 * Coerce a stored or newly observed identity record into a validated shape.
 * Returns `undefined` when no usable human identifier is present.
 */
export function normalizeIdentity(raw) {
  const record = asRecord(raw);
  const email = extractEmail(record.email);
  const handle = cleanHandle(record.handle, email);
  const displayName = cleanDisplayName(record.displayName, email, handle);
  if (email === undefined && handle === undefined && displayName === undefined) {
    return undefined;
  }
  const source = VALID_SOURCES.has(record.source) ? record.source : undefined;
  const observedAt =
    typeof record.observedAt === "number" && Number.isFinite(record.observedAt) && record.observedAt > 0
      ? record.observedAt
      : undefined;
  const confirmed = typeof record.confirmed === "boolean" ? record.confirmed : undefined;
  const confirmedAt =
    typeof record.confirmedAt === "number" && Number.isFinite(record.confirmedAt) && record.confirmedAt > 0
      ? record.confirmedAt
      : undefined;
  const out = {};
  if (email !== undefined) out.email = email;
  if (displayName !== undefined) out.displayName = displayName;
  if (handle !== undefined) out.handle = handle;
  if (source !== undefined) out.source = source;
  if (observedAt !== undefined) out.observedAt = observedAt;
  if (confirmed !== undefined) out.confirmed = confirmed;
  if (confirmedAt !== undefined && confirmed !== false) out.confirmedAt = confirmedAt;
  return out;
}

/**
 * Canonical deduplication key for comparing whether two browser profiles hold
 * the same real Muse account.
 *
 * Intentionally excludes bare `displayName`, because two distinct accounts can
 * share a common name.
 */
export function identityKey(identity) {
  const normalized = normalizeIdentity(identity);
  if (normalized === undefined) return undefined;
  if (normalized.email) return `email:${normalized.email.toLowerCase()}`;
  if (normalized.handle) {
    const phone = normalizePhoneIdentifier(normalized.handle);
    return `handle:${phone ?? normalized.handle.toLowerCase()}`;
  }
  return undefined;
}

/**
 * Non-reversible short fingerprint of an account's canonical real identity key.
 *
 * Used in `tasks.json` so historical task attribution stays bound to the real
 * account that actually ran the task without duplicating plaintext email
 * addresses across task journal entries.
 */
export function identityFingerprint(identity) {
  const key = identityKey(identity);
  if (key === undefined) return undefined;
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

/**
 * Whether an account's stored identity can be trusted as the currently active
 * signed-in identity (for account selection, duplicate alerts, and task
 * attribution), as opposed to a merely last-observed historical hint.
 */
export function isIdentityConfirmed(account) {
  if (!account || typeof account !== "object") return false;
  const identity = normalizeIdentity(account.identity);
  if (identity === undefined) return false;
  if (account.status === "needs-login" || account.status === "new" || account.status === "disabled") {
    return false;
  }
  if (identity.confirmed === false) return false;
  if (identity.confirmed === true) return true;
  // Backward compatibility for existing `state.json` records written before
  // `confirmed` existed: only trust explicitly recorded reliable sources on
  // active accounts. Legacy `"page"` scrapes, missing sources, or unknown
  // sources are treated as display-only hints until re-confirmed.
  return RELIABLE_LEGACY_SOURCES.has(identity.source);
}

/**
 * Merge a newly observed identity onto a previously stored one.
 *
 * - If the new observation names a *different* account (different email,
 *   different handle, email <-> phone switch, or a fresh observation replacing
 *   an unconfirmed stale identity with a different key), replace cleanly
 *   instead of mixing fields across two accounts.
 * - If it names the same account (or complements a currently confirmed
 *   observation without contradicting it), combine them cleanly.
 */
export function mergeIdentity(previousRaw, incomingRaw, now = Date.now()) {
  const previous = normalizeIdentity(previousRaw);
  const incoming = normalizeIdentity(incomingRaw);
  if (incoming === undefined) return previous;
  const stamped = {
    ...incoming,
    observedAt: incoming.observedAt ?? now,
    ...(incoming.confirmed === true ? { confirmedAt: incoming.confirmedAt ?? now } : {}),
  };
  if (previous === undefined) return normalizeIdentity(stamped);

  const prevEmail = previous.email?.toLowerCase();
  const nextEmail = stamped.email?.toLowerCase();
  if (prevEmail && nextEmail && prevEmail !== nextEmail) {
    return normalizeIdentity(stamped);
  }

  const prevHandle = normalizePhoneIdentifier(previous.handle) ?? previous.handle?.toLowerCase();
  const nextHandle = normalizePhoneIdentifier(stamped.handle) ?? stamped.handle?.toLowerCase();
  if (prevHandle && nextHandle && prevHandle !== nextHandle) {
    return normalizeIdentity(stamped);
  }

  const prevKey = identityKey(previous);
  const nextKey = identityKey(stamped);
  const crossKindSwitch =
    (prevEmail && !nextEmail && nextHandle) ||
    (!prevEmail && prevHandle && nextEmail);
  if (
    crossKindSwitch &&
    (previous.confirmed === false ||
      previous.source === "meta-accounts-center" ||
      stamped.source === "meta-accounts-center" ||
      isValidPhoneHandle(previous.handle) ||
      isValidPhoneHandle(stamped.handle))
  ) {
    return normalizeIdentity(stamped);
  }

  // Never inherit stale identifiers from an unconfirmed previous identity when
  // the incoming observation does not confirm the exact same key.
  if (previous.confirmed === false && (!nextKey || (prevKey && prevKey !== nextKey))) {
    return normalizeIdentity(stamped);
  }

  const confirmed = stamped.confirmed ?? previous.confirmed;
  const confirmedAt =
    confirmed === true
      ? (stamped.confirmedAt ?? (stamped.confirmed === true ? now : previous.confirmedAt))
      : undefined;

  return normalizeIdentity({
    email: stamped.email ?? previous.email,
    displayName: stamped.displayName ?? previous.displayName,
    handle: stamped.handle ?? previous.handle,
    source: stamped.source ?? previous.source,
    observedAt: stamped.observedAt ?? previous.observedAt,
    ...(confirmed !== undefined ? { confirmed } : {}),
    ...(confirmedAt !== undefined ? { confirmedAt } : {}),
  });
}

/**
 * Classify a URL observed in the temporary Meta Accounts Center tab.
 *
 * Uses strict `URL` parsing and an exact HTTPS origin + path allowlist.
 * Returns `"allowed"` only for confirmed Meta Accounts Center account pages,
 * `"pending"` for initial blank/empty loads, and `"rejected"` for anything else
 * (including external hosts, HTTP, auth/login redirects, help, or error routes).
 */
export function classifyMetaAccountsUrl(rawHref) {
  if (typeof rawHref !== "string") return "pending";
  const trimmed = rawHref.trim();
  if (trimmed === "" || trimmed === "about:blank") return "pending";
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    return "rejected";
  }
  if (url.protocol !== "https:") return "rejected";
  if (url.username || url.password || url.port !== "") return "rejected";
  if (url.origin !== META_ACCOUNTS_ORIGIN) return "rejected";
  const path = (url.pathname.replace(/\/+$/, "") || "/").toLowerCase();
  if (META_ACCOUNTS_ALLOWED_PATHS.has(path)) return "allowed";
  return "rejected";
}

/** Whether `rawHref` is a confirmed Meta Accounts Center account page URL. */
export function isAllowedMetaAccountsUrl(rawHref) {
  return classifyMetaAccountsUrl(rawHref) === "allowed";
}

/**
 * Extract safe non-secret identity fields from an authenticated JSON payload
 * such as `/api/session`. Never inspects or returns tokens or cookies.
 */
export function extractIdentityFromSessionBody(body, { source = "session", observedAt } = {}) {
  const root = asRecord(body);
  const userScoped = [
    asRecord(root.user),
    asRecord(root.account),
    asRecord(root.profile),
    asRecord(root.member),
    asRecord(asRecord(root.data).user),
    asRecord(asRecord(root.data).account),
    asRecord(asRecord(root.session).user),
  ];
  const allCandidates = [...userScoped, root, asRecord(root.data), asRecord(root.session)];

  const emailKeys = ["email", "user_email", "userEmail", "mail", "primary_email", "primaryEmail"];
  const strictNameKeys = ["displayName", "display_name", "fullName", "full_name", "nickname", "nick_name"];
  const userNameKeys = [...strictNameKeys, "name"];
  const handleKeys = ["handle", "username", "user_name", "preferred_username", "login", "phone", "phone_number", "phoneNumber"];

  let email;
  let displayName;
  let handle;

  for (const obj of allCandidates) {
    if (!email) {
      for (const key of emailKeys) {
        const found = extractEmail(obj[key]);
        if (found) {
          email = found;
          break;
        }
      }
    }
    if (!handle) {
      for (const key of handleKeys) {
        if (typeof obj[key] === "string" && obj[key].trim() !== "") {
          const asEmail = extractEmail(obj[key]);
          if (asEmail && !email) email = asEmail;
          else if (!asEmail) handle = obj[key];
          break;
        }
      }
    }
  }

  for (const obj of userScoped) {
    if (displayName) break;
    for (const key of userNameKeys) {
      if (typeof obj[key] === "string" && obj[key].trim() !== "") {
        displayName = obj[key];
        break;
      }
    }
  }
  if (!displayName) {
    for (const obj of [root, asRecord(root.data), asRecord(root.session)]) {
      if (displayName) break;
      // Avoid mistaking a bare root `name` (e.g., workspace name) for a person unless paired with email.
      const keys = email ? userNameKeys : strictNameKeys;
      for (const key of keys) {
        if (typeof obj[key] === "string" && obj[key].trim() !== "") {
          displayName = obj[key];
          break;
        }
      }
    }
  }

  return normalizeIdentity({ email, displayName, handle, source, observedAt });
}

/**
 * Extract account identity from the Muse settings dialog or dock menu text.
 *
 * Strictly requires settings/account context, accepts only standalone or
 * explicitly labelled email lines (never emails buried in prose or thread
 * titles), and refuses to guess when multiple distinct emails appear.
 */
export function parseIdentityFromDialog(rawText, { source = "settings-dialog", observedAt } = {}) {
  const text = String(rawText ?? "").normalize("NFKC");
  const all = text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (all.length === 0) return undefined;

  const usageIndex = all.findIndex((line) => /^(?:usage|用量|使用量|使用情况|使用情況)$/i.test(line));
  if (source === "settings-menu") {
    const looksLikeSettingsMenu = all.some((line) =>
      /^(?:settings?|account|profile|sign\s*out|log\s*out|manage\s+account|设置|設定|账号|帳號|账户|帳戶|退出(?:登录|登入)?|登出)$/i.test(
        line,
      ),
    );
    if (!looksLikeSettingsMenu) return undefined;
  } else {
    const looksLikeSettingsDialog =
      usageIndex >= 0 ||
      all.slice(0, 8).some((line) => /^(?:settings?|account|profile|设置|設定|账号|帳號|账户|帳戶)$/i.test(line));
    if (!looksLikeSettingsDialog) return undefined;
  }

  const header = usageIndex >= 0 ? all.slice(0, usageIndex) : all.slice(0, 15);

  const uniqueEmails = new Map();
  let emailIndex = -1;
  for (let i = 0; i < header.length; i += 1) {
    const found = extractStandaloneEmail(header[i]);
    if (found) {
      const lower = found.toLowerCase();
      if (!uniqueEmails.has(lower)) {
        uniqueEmails.set(lower, found);
        if (emailIndex === -1) emailIndex = i;
      }
    }
  }
  if (uniqueEmails.size !== 1) return undefined;
  const [email] = uniqueEmails.values();

  let displayName;
  if (emailIndex > 0) {
    const above = cleanDisplayName(header[emailIndex - 1], email, undefined);
    if (above) displayName = above;
  }
  if (!displayName) {
    for (const line of header) {
      const labelled = /^(?:name|display\s*name|昵称|暱稱|姓名)\s*[:：]\s*(.+)$/i.exec(line);
      if (labelled) {
        displayName = cleanDisplayName(labelled[1], email, undefined);
        if (displayName) break;
      }
    }
  }

  return normalizeIdentity({ email, displayName, source, observedAt });
}

/**
 * Inspect text from a Meta Accounts Center page and classify it as:
 *   - `"ok"`        -> confirmed unambiguous single identity
 *   - `"rejected"`  -> invalid URL, login/verification/error/help page
 *   - `"ambiguous"` -> multiple distinct candidate emails/phones found
 *   - `"pending"`   -> page still loading or no account anchor rendered yet
 */
export function inspectMetaAccountsCenterPage(rawText, { observedAt, url } = {}) {
  if (url !== undefined && !isAllowedMetaAccountsUrl(url)) {
    return { status: "rejected", identity: undefined };
  }
  const text = String(rawText ?? "").normalize("NFKC");
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return { status: "pending", identity: undefined };

  for (const line of lines) {
    if (META_REJECT_PAGE_PATTERNS.some((pattern) => pattern.test(line))) {
      return { status: "rejected", identity: undefined };
    }
  }

  const hasPositiveAnchor = lines.some((line) => META_POSITIVE_ANCHOR_PATTERNS.some((pattern) => pattern.test(line)));
  if (!hasPositiveAnchor) return { status: "pending", identity: undefined };

  const uniqueEmails = new Map();
  for (const line of lines) {
    const email = extractStandaloneEmail(line);
    if (email) {
      const lower = email.toLowerCase();
      if (!uniqueEmails.has(lower)) uniqueEmails.set(lower, email);
    }
  }
  if (uniqueEmails.size > 1) return { status: "ambiguous", identity: undefined };
  if (uniqueEmails.size === 1) {
    const [email] = uniqueEmails.values();
    return {
      status: "ok",
      identity: normalizeIdentity({ email, source: "meta-accounts-center", observedAt }),
    };
  }

  // Phone-only Meta account fallback: look for a single unambiguous phone line
  // directly above a `"1 profile"` / `"1 个主页"` line.
  const uniquePhones = new Map();
  for (let i = 1; i < lines.length; i += 1) {
    if (!PROFILE_COUNT_PATTERN.test(lines[i])) continue;
    const candidate = lines[i - 1];
    if (isValidPhoneHandle(candidate)) {
      const normalizedKey = candidate.replace(/[\s\-()]/g, "");
      if (!uniquePhones.has(normalizedKey)) uniquePhones.set(normalizedKey, candidate);
    }
  }
  if (uniquePhones.size > 1) return { status: "ambiguous", identity: undefined };
  if (uniquePhones.size === 1) {
    const [handle] = uniquePhones.values();
    return {
      status: "ok",
      identity: normalizeIdentity({ handle, source: "meta-accounts-center", observedAt }),
    };
  }

  return { status: "pending", identity: undefined };
}

/**
 * Extract the signed-in Meta Account identifier from `accountscenter.meta.com`.
 *
 * Enforces:
 *   1. Optional URL allowlist check (`https://accountscenter.meta.com/...`).
 *   2. Rejection of login, verification, help-center, and error pages.
 *   3. Positive Meta Accounts Center account-area anchors (`N profile(s)` or
 *      account/contact headings).
 *   4. Standalone/labelled email matching only (never prose sentences like
 *      `"Contact support@example.invalid"`).
 *   5. Refusal to guess when multiple distinct candidate emails or phones exist.
 */
export function parseIdentityFromMetaAccountsCenter(rawText, { observedAt, url } = {}) {
  return inspectMetaAccountsCenterPage(rawText, { observedAt, url }).identity;
}

/** Mask an email address, phone number, or handle for logs and privacy mode. */
export function maskIdentityText(value) {
  if (typeof value !== "string") return "";
  const text = value.trim();
  if (text === "") return "";
  const at = text.indexOf("@");
  if (at > 0 && at < text.length - 1) {
    const local = text.slice(0, at);
    const domain = text.slice(at + 1);
    const prefix = local.length >= 3 ? local.slice(0, 2) : local.length === 2 ? local[0] : "";
    return `${prefix || "*"}***@${domain}`;
  }
  if (text.length <= 2) return `${text[0]}*`;
  return `${text.slice(0, text.length >= 5 ? 2 : 1)}***`;
}

/** One-line masked identity string safe for diagnostic logs. */
export function maskIdentity(identity) {
  const normalized = normalizeIdentity(identity);
  if (normalized === undefined) return "";
  const primary = normalized.email || normalized.handle || normalized.displayName || "";
  return maskIdentityText(primary);
}

/**
 * Redact email or phone identifiers inside an explicit account-label context
 * (such as `accountLabel`, tool account receipts, or error messages).
 *
 * Unlike free-form `redactSensitiveText`, this knows the entire value is an
 * account label so even an unformatted 7–15 digit phone number (e.g.
 * `2025550147`) is masked, without touching normal labels (`Studio`, `主力号`)
 * or blindly masking bare timestamps in free-form logs.
 */
export function redactAccountLabel(value) {
  const text = String(value ?? "");
  if (text === "") return "";
  const trimmed = text.trim();
  if (parseExactEmailAddress(trimmed) || normalizePhoneIdentifier(trimmed)) {
    return maskIdentityText(trimmed);
  }
  return redactSensitiveText(text);
}

/**
 * Redact raw email addresses and phone numbers inside free-form log or error
 * strings so runtime and exception logs never persist unmasked PII.
 */
export function redactSensitiveText(value) {
  const text = String(value ?? "");
  if (text === "") return "";
  let out = text.replace(EMAIL_GLOBAL_PATTERN, (match) => maskIdentityText(match));
  // International phone numbers (e.g. +86 138-0013-8000, +1 (555) 123-4567)
  out = out.replace(/(^|[^\w])(\+[1-9]\d{0,2}[\s\-()]?(?:\d[\s\-()]?){6,14}\d)(?!\w)/g, (_, lead, phone) => {
    const digits = phone.replace(/\D/g, "");
    if (digits.length < 7 || digits.length > 15) return `${lead}${phone}`;
    return `${lead}${maskIdentityText(phone)}`;
  });
  // Formatted phone numbers (e.g. 138-0013-8000, (555) 123-4567, 138 0013 8000)
  out = out.replace(
    /(^|[^\d])((?:\(\d{2,4}\)\s*\d{3,4}[-\s]\d{4}|\d{3}[-\s]\d{4}[-\s]\d{4}|\d{3}[-\s]\d{3}[-\s]\d{4}))(?!\d)/g,
    (_, lead, phone) => `${lead}${maskIdentityText(phone)}`,
  );
  // Unformatted 11-digit mainland mobile numbers (avoids 10-digit Unix seconds and 13-digit ms timestamps)
  out = out.replace(/(^|[^\d])(1[3-9]\d{9})(?!\d)/g, (_, lead, phone) => `${lead}${maskIdentityText(phone)}`);
  return out;
}

/**
 * Find accounts that share the exact same canonical real account identity.
 * Returns a Map from `account.id` to the list of other `{ id, label }` accounts
 * signed into the same Muse account.
 *
 * Excludes accounts whose identity is unconfirmed (e.g. signed-out / stale
 * last-observed hints) so expired slots do not falsely flag active ones.
 */
export function findDuplicateIdentities(accounts) {
  const byKey = new Map();
  for (const account of accounts ?? []) {
    if (!isIdentityConfirmed(account)) continue;
    const key = identityKey(account?.identity);
    if (!key) continue;
    let group = byKey.get(key);
    if (group === undefined) {
      group = [];
      byKey.set(key, group);
    }
    group.push({ id: account.id, label: account.label || account.id });
  }

  const duplicates = new Map();
  for (const group of byKey.values()) {
    if (group.length < 2) continue;
    for (const entry of group) {
      duplicates.set(
        entry.id,
        group.filter((other) => other.id !== entry.id),
      );
    }
  }
  return duplicates;
}
