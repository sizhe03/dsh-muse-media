/**
 * Muse page automation.
 *
 * Everything here runs against a live muse.ai page over CDP; nothing in this
 * file knows about accounts, queues or DSH. The rule that shapes it: **one send
 * action per task**. `sendOnce` fires exactly one click *or* one Enter and then
 * reports which one it used — it never retries, never presses Enter after a
 * click, and never clicks again later. The reference implementation's
 * "click again if the composer still holds text" fallback is deliberately gone:
 * a task that cannot prove it was delivered has to surface that, not gamble a
 * second request against someone's quota.
 *
 * The page-side functions are written as real JavaScript functions and shipped
 * with `fn.toString()`, so the file is syntax-checked at import time and the
 * selectors stay readable instead of living inside escaped strings.
 */

import { CdpError } from "./cdp.js";
import {
  extractIdentityFromSessionBody,
  mergeIdentity,
  normalizeIdentity,
  parseIdentityFromDialog,
} from "./identity.js";
import {
  MAX_SUBSCRIPTION_BODY_BYTES,
  META_ACCOUNTS_HOME_URL,
  isQuotaCandidateRequest,
  isQuotaCandidateResponse,
  isQuotaCandidateUrl,
  mergeQuotaReadings,
  normalizeResetTimestamp,
  parseQuota,
  parseQuotaFromSubscriptionPayload,
  quotaCandidateTargetKey,
  readMetaAccountIdentity,
} from "./quota.js";
import {
  MuseFailure,
  FAILURE,
  looksLikeQuotaText,
  looksLikeRateLimit,
  looksLikeSignInWall,
  parseRetryInstant,
  looksLikeContentRefusal,
  looksLikeRegionRefusal,
} from "./pool.js";

/** The thread a generation or probe runs in. */
export const THREAD_URL = "https://muse.ai/thread/new";

export function museThreadUrl(value) {
  if (typeof value !== "string" || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  if (url.origin !== "https://muse.ai" || url.username || url.password) return undefined;
  const path = url.pathname.replace(/\/$/, "");
  if (!/^\/thread\/[\w-]+$/.test(path) || path === "/thread/new") return undefined;
  return url.origin + path;
}

/**
 * Whether a URL can be confirmed as a Muse chat page (main chat or a thread).
 *
 * This is the gate for the forced reload in `waitReady`. A page that is not
 * confirmable — an external identity provider mid-verification, say — must
 * be left exactly as it is: navigating it back to a new thread would destroy
 * a sign-in the user is in the middle of, for the sake of a wait that can
 * simply time out instead. Origin alone is not confirmation either: the
 * muse.ai origin also serves its landing/auth pages, so the path must be
 * the main chat (`/`) or under `/thread/`.
 */
export function isMuseChatPageUrl(value) {
  if (typeof value !== "string" || !URL.canParse(value)) return false;
  const url = new URL(value);
  if (url.origin !== "https://muse.ai" || url.username || url.password) return false;
  const path = url.pathname.replace(/\/$/, "") || "/";
  return path === "/" || path === "/thread" || path.startsWith("/thread/");
}

/** Sampling interval for the delivery and media polls, in ms. */
const SAMPLE_MS = 700;

// A completed first attachment can precede the rest of the same gallery.
// Observe the existing reply only, within the original media deadline.
const PARTIAL_GALLERY_GRACE_MS = 12_000;

/**
 * How many times one media source may be fetched before it is written off.
 *
 * An attachment node that exists but cannot be read yet is the *normal* state for
 * a moment after it appears (poster loading, video metadata, a re-issued blob
 * URL). One attempt is not enough — a result was lost that way. Three covers the
 * transient cases while still letting a genuinely unrelated node be excluded
 * within a few seconds at `SAMPLE_MS`.
 */
const MAX_FETCH_ATTEMPTS = 3;

/**
 * How much of the deadline to leave for delivering a preview as a last resort.
 *
 * The previous version capped preview rejections at two polls — about 1.4 seconds — while the task has 300 seconds available. Muse's
 * swap took longer than that, so the fallback fired almost immediately and the preview was delivered. The count was the bug; what
 * matters is the time left, not how many times the check ran.
 *
 * So previews are rejected until this much time remains. Only then is the last one delivered: an image that exists beats an image
 * that timed out waiting to become larger, but that concession belongs at the end of the budget, not the start.
 */
const PREVIEW_GRACE_MS = 20_000;

/**
 * How many times the thread page may be reloaded while hunting for the original image.
 *
 * Muse leaves its preview mounted until the page is reloaded — verified by sampling a live thread for 90 seconds and then loading the
 * same url fresh. Each reload is a full page load, so this is bounded: enough to outlast a slow server-side render, few enough that a
 * genuinely small result is not punished.
 */
const MAX_PREVIEW_RELOADS = 4;

/** Time to let a reloaded page settle before reading it. */
const PREVIEW_RELOAD_DELAY_MS = 2_500;

/**
 * How long `no-composer` may persist before a pre-send `waitReady` reloads once.
 *
 * Measured locally (2026-12-04): one reload of `/thread/new` left the shell
 * with `readyState === "complete"` and no textarea at all, and it never
 * recovered on its own — that visit sat on the page for 874 s. A healthy
 * shell renders its pre-hydration textarea within about a second and
 * hydrates a few seconds later, so eight seconds of *continuous*
 * `no-composer` is far outside the normal shape while still leaving most of
 * the caller's budget for the reloaded page. Opt-in per call (`reloadIfStuck`)
 * and at most once per wait: post-send waits never reload, so the one-send
 * rule cannot be re-entered through this path.
 */
const NO_COMPOSER_RELOAD_AFTER_MS = 8_000;

/** Minimum budget that must remain after the forced reload for it to be worth firing. */
const NO_COMPOSER_RELOAD_MIN_REMAINING_MS = 8_000;

/**
 * How long `no-composer` must persist *after* the forced reload before the
 * page counts as unrecovered (the marker a browser recycle keys on).
 *
 * A page that has just loaded gets this much settle time: a wait that spent
 * most of its budget in `loading` and only samples `no-composer` at the very
 * end has proven nothing about the shell, so it reports a timeout and keeps
 * the browser. Recycling requires the full sequence — sustained missing
 * composer on a confirmed Muse chat page, one reload, and still missing
 * after this grace. Same order of magnitude as the preview reload's settle
 * delay, kept as its own constant because the two can drift apart.
 */
const NO_COMPOSER_POST_RELOAD_GRACE_MS = 2_500;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Whether the Stop control is actually showing — the rule, stated once.
 *
 * Every page helper here is shipped into the browser through `fn.toString()` on
 * its own, so a page-side function cannot call a sibling: the callee's name is
 * simply not defined in that evaluation. The check is therefore inlined at each
 * use site (`pageSnapshot`, `pageBubbles`), and `_check-pagefns` asserts no page
 * function references another.
 *
 * The rule itself: `querySelector` is not enough. The composer keeps the Stop
 * node mounted and toggles its visibility, so a presence check reports "still
 * generating" forever; in the probe that is fatal, because no baseline could
 * ever be taken and every test would time out. A zero-sized node in a collapsed
 * toolbar and a hidden overlay are the same trap, so geometry, visibility and
 * opacity are all required.
 */

/* ------------------------------------------------------------------ */
/* Page-side helpers (shipped into the page as source)                 */
/* ------------------------------------------------------------------ */

/**
 * Report whether the shell is ready, and why not.
 *
 * Mirrors the reference implementation's hydration gate: `readyState`,
 * the textarea, the shell's hydration marker, and the gateway banner each mean
 * a different failure, and the caller reports the specific one.
 */
export function pageReady() {
  if (document.readyState !== "complete") return "loading";
  const textarea = document.querySelector("textarea");
  if (!textarea) return "no-composer";
  const shell = document.querySelector("[data-hatch-shell-hydration-state]");
  if (shell && shell.getAttribute("data-hatch-shell-hydration-state") !== "hydrated") return "hydrating";
  /**
   * "Connecting..." only counts where a status notice can live.
   *
   * Scanning `document.body.innerText` matched the chat transcript too, so a message that merely mentions
   * the phrase — a user quoting it, or an earlier reply containing it — pinned the account at "connecting"
   * for the rest of the session. The status line is not in the transcript; it is chrome around it.
   *
   * Without a way to verify the exact element from here, the scan is limited to nodes that are not part of a
   * message bubble. A miss leaves the state as it was, which is the safe direction: readiness falls back to
   * the composer and hydration checks rather than to a string match.
   */
  const statusText = (() => {
    if (!document.body) return "";
    const scopes = [...document.querySelectorAll('[role="status"],[aria-live],[class*="status"],[class*="notice"]')];
    return scopes
      .filter((node) => !node.closest('[class*="groupable-bubble"],[class*="chat-user-bubble"],[class*="agent-bubble"]'))
      .map((node) => node.innerText || "")
      .join(" ");
  })();
  if (statusText.indexOf("Connecting...") !== -1) return "connecting";
  if (textarea.disabled) return "input-disabled";
  return "ready";
}

/**
 * Run the page's own authenticated session check.
 *
 * This is the only thing that marks an account usable. It is a same-origin
 * `fetch` with the browser's cookies, so it proves the *browser profile* is
 * signed in — a credential the plugin never reads. A 401 means the session is
 * genuinely gone; anything else (network error, 5xx) is reported as an
 * unknown state and must not mark the account as signed out.
 */
async function pageSessionCheck() {
  const pickIdentity = (body) => {
    const emailRe = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
    const asObj = (value) => (value && typeof value === "object" && !Array.isArray(value) ? value : {});
    const root = asObj(body);
    const data = asObj(root.data);
    const session = asObj(root.session);
    const userScoped = [
      asObj(root.user),
      asObj(root.account),
      asObj(root.profile),
      asObj(root.member),
      asObj(data.user),
      asObj(data.account),
      asObj(session.user),
    ];
    const allCandidates = [...userScoped, root, data, session];
    let email;
    let displayName;
    let handle;
    let source;
    for (const obj of allCandidates) {
      if (!email) {
        for (const k of ["email", "user_email", "userEmail", "mail", "primary_email", "primaryEmail"]) {
          if (typeof obj[k] === "string" && emailRe.test(obj[k])) {
            email = emailRe.exec(obj[k])[0];
            source = "session";
            break;
          }
        }
      }
      if (!handle) {
        for (const k of ["handle", "username", "user_name", "preferred_username", "login", "phone", "phone_number", "phoneNumber"]) {
          if (typeof obj[k] === "string" && obj[k].trim()) {
            if (!email && emailRe.test(obj[k])) {
              email = emailRe.exec(obj[k])[0];
              source = "session";
            } else if (!emailRe.test(obj[k])) {
              handle = obj[k].trim().slice(0, 80);
              source = source || "session";
            }
            break;
          }
        }
      }
    }
    for (const obj of userScoped) {
      if (displayName) break;
      for (const k of ["displayName", "display_name", "fullName", "full_name", "nickname", "nick_name", "name"]) {
        if (typeof obj[k] === "string" && obj[k].trim()) {
          displayName = obj[k].trim().slice(0, 80);
          source = source || "session";
          break;
        }
      }
    }
    if (!displayName) {
      const rootKeys = email
        ? ["displayName", "display_name", "fullName", "full_name", "nickname", "nick_name", "name"]
        : ["displayName", "display_name", "fullName", "full_name", "nickname", "nick_name"];
      for (const obj of [root, data, session]) {
        if (displayName) break;
        for (const k of rootKeys) {
          if (typeof obj[k] === "string" && obj[k].trim()) {
            displayName = obj[k].trim().slice(0, 80);
            source = source || "session";
            break;
          }
        }
      }
    }
    // Fallback: inspect ONLY explicit, isolated account/profile controls —
    // never broad containers (`nav`, `aside`, `header`, `dock`, `menu`),
    // never chat transcripts, sidebar thread titles, history search results,
    // or inputs. When identity cannot be unambiguously attributed to a single
    // signed-in account control, return `undefined` so the Meta Accounts
    // Center path can take over reliably.
    if (!email) {
      try {
        const standaloneEmailRe = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
        const labelPrefixRe =
          /^(?:(?:(?:primary\s+)?(?:email|e-mail|mail)|account|user|username|邮箱|郵箱|电子邮件|電子郵件|账号|帳號|账户|帳戶|当前账号|當前帳號)\s*[:：]\s*|(?:signed\s+in\s+as|logged\s+in\s+as)\s+)/i;
        const serviceMailboxRe = /^(?:no-?reply|do-?not-?reply|mailer-daemon|postmaster|support|help|abuse)@/i;
        const excludedAncestors =
          'main,[data-message-item],[data-message-role],[class*="groupable-bubble"],[class*="chat-user-bubble"],[class*="agent-bubble"],textarea,input,[contenteditable],[role="textbox"],[role="search"],[role="listbox"],[role="option"],[data-testid*="thread"],[data-testid*="history"],[data-testid*="search"],[data-testid*="message"],[data-testid*="chat"],a[href*="/thread"]';
        const excludedDescendants =
          'a[href*="/thread"],[data-message-item],[data-message-role],textarea,input,[contenteditable],[role="textbox"],[role="search"],[role="listbox"],[role="option"]';
        const excludedTestIdRe = /(?:thread|history|search|message|chat|prompt|composer|bubble|sidebar|list)/i;
        const visible = (node) =>
          node.getClientRects().length > 0 &&
          getComputedStyle(node).visibility !== "hidden" &&
          !node.closest('[hidden],[inert],[aria-hidden="true"]');
        const extractAccountEmail = (raw) => {
          if (typeof raw !== "string") return undefined;
          const cleaned = raw.normalize("NFKC").replace(/\s+/g, " ").trim();
          if (!cleaned || cleaned.length > 160) return undefined;
          const stripped = cleaned.replace(labelPrefixRe, "").trim();
          if (!standaloneEmailRe.test(stripped)) return undefined;
          if (serviceMailboxRe.test(stripped)) return undefined;
          return stripped;
        };
        const controls = document.querySelectorAll(
          '[data-account-email],[data-user-email],[data-testid*="account"],[data-testid*="profile"],[data-testid*="current-user"],[data-testid*="user-email"],[data-testid*="user-info"]',
        );
        const foundEmails = new Map();
        let matchedControlName;
        for (const control of controls) {
          const testId = control.getAttribute("data-testid") || "";
          if (excludedTestIdRe.test(testId)) continue;
          if (control.closest(excludedAncestors)) continue;
          if (control.querySelector(excludedDescendants)) continue;
          if (!visible(control)) continue;
          const directAttrs = [
            control.getAttribute("data-account-email"),
            control.getAttribute("data-user-email"),
            control.getAttribute("aria-label"),
            control.getAttribute("title"),
          ];
          for (const raw of directAttrs) {
            const candidate = extractAccountEmail(raw);
            if (candidate) foundEmails.set(candidate.toLowerCase(), candidate);
          }
          const text = typeof control.innerText === "string" ? control.innerText : "";
          const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
          // An account control is compact; skip huge multi-section blocks.
          if (lines.length <= 6) {
            for (let i = 0; i < lines.length; i += 1) {
              const candidate = extractAccountEmail(lines[i]);
              if (candidate) {
                foundEmails.set(candidate.toLowerCase(), candidate);
                if (!matchedControlName && i > 0) {
                  matchedControlName = lines[i - 1].slice(0, 80);
                }
              }
            }
          }
        }
        if (foundEmails.size === 1) {
          email = [...foundEmails.values()][0];
          if (!displayName && matchedControlName) displayName = matchedControlName;
          source = source || "page";
        }
      } catch {
        /* ignore DOM inspection errors */
      }
    }
    return email || displayName || handle ? { email, displayName, handle, source: source || "page" } : undefined;
  };
  try {
    const response = await fetch("/api/session", {
      credentials: "include",
      headers: { accept: "application/json" },
    });
    const text = await response.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
    const status = body && typeof body.status === "string" ? body.status : undefined;
    const identity = response.ok ? pickIdentity(body) : undefined;
    return {
      ok: response.ok,
      httpStatus: response.status,
      status,
      hasWorkspace: Boolean(body && (body.workspace_id || body.workspace || body.vm_id)),
      identity,
      text: text.slice(0, 300),
    };
  } catch (error) {
    return { ok: false, httpStatus: 0, status: undefined, hasWorkspace: false, text: String(error) };
  }
}

/** Snapshot the parts of the page the polls need. */
function pageRevealRound(url, id) {
  if (location.origin + location.pathname.replace(/\/$/, "") !== url) return false;
  const items = [...document.querySelectorAll("[data-message-item]")];
  const start = items.findIndex(node => node.getAttribute("data-message-role") === "user" &&
    node.getAttribute("data-message-id") === id);
  if (start < 0) return false;
  let end = start;
  while (end + 1 < items.length && items[end + 1].getAttribute("data-message-role") !== "user") end++;
  items[end].scrollIntoView({ block: "center" });
  return true;
}

// Open only the media button for this exact assistant attachment. The lightbox
// also paints a blurred background image; only its foreground is the output.
async function pageViewerSource(url, userId, source, previewWidth, until, replyId) {
  if (location.origin + location.pathname.replace(/\/$/, "") !== url ||
      document.querySelector('[role="dialog"],dialog[open]')) return { reason: "viewer-not-ready" };
  const items = [...document.querySelectorAll("[data-message-item]")];
  const buttons = [];
  let owner;
  for (const item of items) {
    const role = item.getAttribute("data-message-role");
    if (role === "user") owner = item.getAttribute("data-message-id");
    if (role !== "assistant" || owner !== userId) continue;
    if (replyId && item.getAttribute("data-message-id") !== replyId) continue;
    for (const button of item.querySelectorAll('[data-testid="hatch-chat-attachment-presentation-image"] button[data-pel-click="chat_media_click"]')) {
      // Hidden variants can reuse the same preview URL as the visible reply.
      if (button.closest('[hidden],[inert],[aria-hidden="true"]') ||
          !button.getClientRects().length || getComputedStyle(button).visibility !== "visible") continue;
      const img = button.querySelector("img");
      if (button.closest("[data-message-item]") === item && (img?.currentSrc || img?.src) === source) buttons.push(button);
    }
  }
  if (buttons.length !== 1 || buttons[0].disabled) return { reason: "no-button" };
  buttons[0].click();
  let dialog;
  do {
    if (location.origin + location.pathname.replace(/\/$/, "") !== url) return { reason: "viewer-not-ready" };
    dialog ??= document.querySelector('[data-hatch-media-lightbox="true"][role="dialog"]');
    if (dialog && (!dialog.isConnected || dialog.dataset.state === "closed")) return { reason: "viewer-not-ready" };
    const image = dialog?.querySelector("img.object-contain");
    if (dialog?.id && image?.complete && image.naturalWidth > previewWidth) {
      return { id: dialog.id, source: image.currentSrc || image.src, width: image.naturalWidth };
    }
    await new Promise(resolve => setTimeout(resolve, 150));
  } while (Date.now() < until);
  // Even a timed-out lightbox needs the same close barrier as a successful one.
  if (dialog?.id) return { id: dialog.id, reason: "viewer-not-ready" };
  dialog?.querySelector('button[data-pel-click="media_close"]')?.click();
  return { reason: "viewer-not-ready" };
}

// Run the same ownership checks before clicking and after transferring bytes.
// Markers contain only a per-attempt nonce. Replacing any node, even with an
// identical clone and the same public id, invalidates the original selection.
async function pageVideoViewerSource(round, until, finish) {
  const { threadUrl, messageId, replyId, attachmentId, cardToken } = round;
  const mark = Symbol.for("dsh-muse.video-attempt");
  const changed = { changed: true };
  const active = node => {
    if (!node || !node.isConnected || !node.getClientRects().length) return false;
    for (let el = node; el && el !== document.body; el = el.parentElement) {
      const style = getComputedStyle(el);
      if (el.matches('[hidden],[inert],[aria-hidden="true"]') || style.display === "none" ||
          style.visibility === "hidden" || style.visibility === "collapse" || style.contentVisibility === "hidden") return false;
    }
    return true;
  };
  const dialogs = () => [...document.querySelectorAll('[role="dialog"],[role="alertdialog"],dialog[open],[aria-modal="true"]')]
    .filter(el => el.dataset.state !== "closed" && active(el));
  const locate = () => {
    if (location.origin + location.pathname.replace(/\/$/, "") !== threadUrl) return;
    let owner;
    const cards = [];
    for (const item of document.querySelectorAll("[data-message-item]")) {
      if (!active(item)) continue;
      const role = item.getAttribute("data-message-role");
      if (role === "user") owner = item;
      if (role !== "assistant" || owner?.getAttribute("data-message-id") !== messageId) continue;
      for (const pres of item.querySelectorAll('[data-testid="hatch-chat-attachment-presentation-video"]')) {
        if (pres.closest("[data-message-item]") !== item || !active(pres)) continue;
        if (pres.querySelector('[data-testid="chat-video-placeholder"],[data-testid="chat-video-loading"],.chat-video-placeholder,.chat-video-loading')) return;
        for (const card of pres.querySelectorAll('div[role="button"][data-hatch-video-wrapper][data-hatch-thread-media]')) {
          if (card.closest('[data-testid="hatch-chat-attachment-presentation-video"]') !== pres || !active(card)) continue;
          cards.push({ owner, item, pres, card });
        }
      }
    }
    if (cards.length !== 1) return;
    const { owner: user, item, pres, card } = cards[0];
    const id = pres.closest("[data-attachment-id]")?.getAttribute("data-attachment-id") ||
      card.closest("[data-attachment-id]")?.getAttribute("data-attachment-id");
    if ((item.getAttribute("data-message-id") ?? undefined) !== replyId || id !== attachmentId ||
        !cardToken || card[Symbol.for("dsh-muse.video-card")] !== cardToken) return;
    return [user, item, pres, card];
  };
  const nodes = locate();
  if (!nodes) return changed;
  const players = dialog => [...dialog.querySelectorAll("[data-hatch-video-wrapper] video")].filter(active);
  const source = player => player?.currentSrc || player?.src || "";
  const owned = token => nodes.every(node => node[mark] === token);
  if (finish) {
    const opened = dialogs();
    const dialog = opened[0];
    if (!owned(finish.token) || opened.length !== 1 || dialog[mark] !== finish.token ||
        dialog.id !== finish.id || !dialog.matches('[data-hatch-media-lightbox="true"][data-state="open"]')) return changed;
    const videos = players(dialog);
    if (finish.source) {
      if (videos.length !== 1 || videos[0][mark] !== finish.token || videos[0].error ||
          source(videos[0]) !== finish.source || videos[0].src !== finish.srcAttribute) return changed;
    } else if (videos.length) return changed;
    // Verify and close in the same JS turn, so a later user selection cannot
    // be dismissed by an id-only cleanup in a separate CDP call.
    for (const el of [...nodes, dialog, ...videos]) delete el[mark];
    const close = dialog.querySelector('button[data-pel-click="media_close"]') ||
      dialog.querySelector('button[aria-label*="Close" i],button[aria-label*="关闭"]');
    close?.click();
    while (close && dialog.isConnected && Date.now() < until) {
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    return { verified: true };
  }
  if (dialogs().length) return { reason: "dialog-open" };
  const card = nodes[3];
  const poster = card.querySelector("img");
  if (!poster?.complete || !poster.naturalWidth || card.getAttribute("aria-disabled") === "true") return { reason: "poster-not-ready" };
  const token = crypto.randomUUID();
  for (const node of nodes) node[mark] = token;
  card.click();
  let dialog;
  let id;
  do {
    const opened = dialogs();
    if (opened.length > 1 || (dialog && (opened[0] !== dialog || dialog.id !== id))) return changed;
    if (opened.length) {
      if (!opened[0].matches('[role="dialog"][data-hatch-media-lightbox="true"]')) return changed;
      if (!dialog && opened[0].dataset.state === "open" && opened[0].id) {
        dialog = opened[0];
        id = dialog.id;
        dialog[mark] = token;
      }
      if (dialog) {
        const videos = players(dialog);
        if (videos.length > 1) return changed;
        const video = videos[0];
        if (source(video) && !video.error) {
          const current = locate();
          if (!current || !current.every(node => node[mark] === token) || dialog.dataset.state !== "open") return changed;
          video[mark] = token;
          return { id, token, source: source(video), srcAttribute: video.src };
        }
      }
    }
    await new Promise(resolve => setTimeout(resolve, 150));
  } while (Date.now() < until);
  return dialog ? { id, token, reason: "viewer-no-video" } : { reason: "viewer-not-ready" };
}

async function pageCloseViewer(id, until) {
  const dialog = document.getElementById(id);
  if (dialog?.matches('[role="dialog"][data-hatch-media-lightbox="true"]')) {
    const closeBtn = dialog.querySelector('button[data-pel-click="media_close"]') ||
      dialog.querySelector('button[aria-label*="Close" i],button[aria-label*="关闭"]');
    closeBtn?.click();
    // Muse keeps the modal mounted during its exit animation. Opening the
    // next preview before removal trips the dialog guard for every sibling.
    while (dialog.isConnected && Date.now() < until) {
      await new Promise(resolve => setTimeout(resolve, 40));
    }
  }
}

export function pageSnapshot() {
  const textarea = document.querySelector("textarea");
  // Inlined, not delegated: this function is shipped into the page as its own
  // source, so it can only use what it declares itself.
  const stopCandidates = [
    document.querySelector('[data-testid="hatch-composer-stop-button"]'),
    ...document.querySelectorAll('button[aria-label*="Stop" i],button[aria-label*="停止"]'),
  ].filter(Boolean);
  let stop = false;
  for (const node of stopCandidates) {
    if (node.getClientRects().length === 0) continue;
    const style = getComputedStyle(node);
    if (style.visibility === "hidden" || style.display === "none") continue;
    if (Number(style.opacity) === 0) continue;
    stop = true;
    break;
  }
  const scope =
    document.querySelector('main,[class*="chat-scroll"],[class*="hatch-chat-scroll"]') || document.body;
  // Alternate replies may remain mounted under the very same user message.
  // Reject hidden branches, not offscreen messages or display:contents wrappers.
  const hidden = new WeakMap();
  const inactive = node => {
    if (!node || node === document.body) return false;
    if (!hidden.has(node)) {
      const style = getComputedStyle(node);
      hidden.set(node, node.matches('[hidden],[inert],[aria-hidden="true"]') ||
        style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse" ||
        style.contentVisibility === "hidden" || inactive(node.parentElement));
    }
    return hidden.get(node);
  };
  // Message items survive virtualization. Keep one DOM position per item,
  // and retain the bubble layout on shells that do not provide message items.
  const item = '[data-message-item][data-message-role="user"],[data-message-item][data-message-role="assistant"]';
  const bubble = 'div[class*="hatch-chat-groupable-bubble"]';
  const alert = '[data-message-item]:not([data-message-role="user"]) [role="alert"]';
  const bubbles = [...(scope?.querySelectorAll([item, bubble, alert].join(",")) ?? [])]
    .filter(node => node.matches(item) || (!node.closest(item) &&
      (!node.matches(alert) || !node.parentElement?.closest(bubble))))
    .filter(node => !inactive(node));
  const kinds = bubbles.map((bubble) => {
    const role = bubble.getAttribute("data-message-role");
    if (role === "user") return "user";
    if (role === "assistant") return "agent";
    if (bubble.matches(alert)) return "agent";
    const className = bubble.className || "";
    if (/hatch-agent-bubble-bg/.test(className)) return "agent";
    if (/chat-user-bubble/.test(className)) return "user";
    return "other";
  });
  const agents = [];
  const users = [];
  const userContainers = new Set();
  for (let index = 0; index < bubbles.length; index += 1) {
    const node = bubbles[index];
    const body = node.matches(bubble) ? node : [...node.querySelectorAll(bubble)].find(el => !inactive(el));
    const surrogate = node.querySelector("[data-message-accessibility-surrogate]");
    const notice = kinds[index] === "agent" && [...node.querySelectorAll('[role="alert"]')].find(el => !inactive(el))?.innerText;
    const text = (notice || body?.innerText || surrogate?.textContent || node.innerText || "").trim();
    const entry = { index, text, id: bubbles[index].closest("[data-message-item]")?.getAttribute?.("data-message-id") };
    if (kinds[index] === "agent") agents.push(entry);
    else if (kinds[index] === "user") {
      users.push(entry);
      const container = bubbles[index].closest('[class~="group/msg"]');
      if (container) userContainers.add(container);
    }
  }
  const attachments = [];
  const presentation = '[data-testid^="hatch-chat-attachment-presentation-"]';
  for (const node of document.querySelectorAll(presentation)) {
    if (inactive(node)) continue;
    const testId = node.getAttribute("data-testid") || "";
    const video = node.querySelector("video");
    const isVideoPresentation = Boolean(video) || testId.includes("video");
    // One presentation can contain a gallery. Nested presentations own their
    // own images. A video's poster is never a separate generated picture.
    const images = isVideoPresentation ? [] :
      [...node.querySelectorAll("img")].filter(img => img.closest(presentation) === node);
    if (!images.length && node.querySelector(presentation) && !isVideoPresentation) continue;
    const userIndex = scope?.contains(node) ? users.findLast(({ index }) =>
      bubbles[index].compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING)?.index : undefined;
    const replyId = node.closest('[data-message-item][data-message-role="assistant"]')?.getAttribute("data-message-id");
    const inUser = Boolean(node.closest('[data-message-item][data-message-role="user"],div[class*="chat-user-bubble"]')) ||
      userContainers.has(node.closest('[class~="group/msg"]'));
    if (isVideoPresentation) {
      // Decorative video posters may carry aria-hidden="true" or CSS hiding;
      // never drop a visible video card because of its poster img, and never
      // expose the poster URL as a downloadable image or video output.
      const cardNodes = [...node.querySelectorAll('div[role="button"][data-hatch-video-wrapper][data-hatch-thread-media]')]
        .filter(el => el.closest(presentation) === node && !inactive(el) && el.getClientRects().length > 0);
      const isPlaceholder = Boolean(
        node.querySelector('[data-testid="chat-video-placeholder"],[data-testid="chat-video-loading"],.chat-video-placeholder,.chat-video-loading') ||
        cardNodes.some(el => el.matches('[data-testid="chat-video-placeholder"],[data-testid="chat-video-loading"],.chat-video-placeholder,.chat-video-loading')),
      );
      const cardButton = cardNodes.length === 1 && !isPlaceholder ? cardNodes[0] : null;
      const posterImg = (cardButton ?? node).querySelector("img");
      const posterReady = Boolean(cardButton && posterImg && posterImg.complete && posterImg.naturalWidth > 0);
      attachments.push({
        testId, userIndex, inUser, replyId,
        hasVideo: Boolean(video),
        hasVideoCard: Boolean(cardButton),
        cardToken: cardButton ? (cardButton[Symbol.for("dsh-muse.video-card")] ??= crypto.randomUUID()) : undefined,
        videoCardCount: isPlaceholder ? 0 : cardNodes.length,
        videoLoading: isPlaceholder,
        posterReady,
        attachmentId: node.closest("[data-attachment-id]")?.getAttribute("data-attachment-id") ||
          cardButton?.closest("[data-attachment-id]")?.getAttribute("data-attachment-id"),
        video: video ? video.currentSrc || video.src || "" : "",
        image: "",
        width: video?.videoWidth || posterImg?.naturalWidth || 0,
        height: video?.videoHeight || posterImg?.naturalHeight || 0,
      });
      continue;
    }
    for (const image of images.length ? images : [node.querySelector("img")]) {
      if (image && inactive(image)) continue;
      attachments.push({
        testId, userIndex, inUser, replyId,
        hasVideo: false,
        attachmentId: image?.closest("[data-attachment-id]")?.getAttribute("data-attachment-id"),
        video: "",
        image: image ? image.currentSrc || image.src || "" : "",
        width: image?.naturalWidth || 0,
        height: image?.naturalHeight || 0,
      });
    }
  }
  const profileGate = (() => {
    if (location.origin !== "https://muse.ai" || !/^\/(?:thread(?:\/[\w-]+)?\/?)?$/.test(location.pathname)) return false;
    const titleRx = /(?:添加你的全名|添加全名|填写你的全名|补全你的全名|补全你的姓名|完善你的全名|完善你的姓名|输入你的全名|请填写你的姓名|add\s+your\s+full\s+name|enter\s+your\s+full\s+name|complete\s+your\s+full\s+name|provide\s+your\s+full\s+name|what(?:'|’)?s\s+your\s+full\s+name)/i;
    const settingsRx = /^(?:设置|偏好设置|账号设置|编辑个人资料|个人资料设置|settings|account\s+settings|edit\s+profile|profile\s+settings|usage|用量|额度)$/i;
    for (const dialog of document.querySelectorAll('[role="dialog"],dialog[open]')) {
      if (dialog.matches('[data-hatch-media-lightbox="true"]')) continue;
      if (dialog.dataset?.state === "closed" || inactive(dialog) || !dialog.getClientRects().length) continue;
      if (dialog.closest("[data-message-item]")) continue;
      const headings = [...dialog.querySelectorAll('h1,h2,h3,h4,[role="heading"]')]
        .filter(el => !inactive(el))
        .map(el => (el.innerText || el.textContent || "").trim())
        .filter(Boolean);
      const ariaTitle = (dialog.getAttribute("aria-label") || "").trim();
      const allTitles = ariaTitle ? [...headings, ariaTitle] : headings;
      if (allTitles.some(t => settingsRx.test(t))) continue;
      if (!allTitles.some(t => titleRx.test(t))) continue;
      const textInputs = [...dialog.querySelectorAll("input")].filter(input => {
        if (inactive(input) || !input.getClientRects().length) return false;
        const type = (input.getAttribute("type") || "text").toLowerCase();
        return type === "text" || type === "" || type === "name";
      });
      if (textInputs.length > 0) return true;
    }
    return false;
  })();
  return {
    stop,
    kinds,
    agents,
    users,
    attachments,
    profileGate,
    composer: {
      text: textarea ? textarea.value || "" : "",
      attachments: (() => {
        // Count the composer's own remove buttons: a thumbnail in the composer
        // has one, and a sent message's bubble is explicitly excluded.
        const rx = /remove\s*attachment|移除附件|刪除附件|删除附件/i;
        const bubble = '[class*=chat-user-bubble], div[class*="hatch-chat-groupable-bubble"]';
        for (let node = textarea; node && node !== document.body; node = node.parentElement) {
          const count = [...node.querySelectorAll("button[aria-label]")].filter(
            (button) => rx.test(button.getAttribute("aria-label") || "") && !button.closest(bubble),
          ).length;
          if (count) return count;
        }
        return 0;
      })(),
    },
    tail: document.body ? (document.body.innerText || "").slice(-1200) : "",
    href: location.protocol === "https:" ? location.origin + location.pathname : "",
    path: location.pathname || "",
  };
}

/**
 * Count the attachments inside the user bubble that carries `prompt`.
 *
 * When more than one bubble carries the same text — the user sent the prompt twice, or retried — the **last**
 * one is used. It used to require exactly one match, on the reasoning that an ambiguous round is not evidence;
 * in practice a resend made every evidence lookup return nothing, so the task could not confirm its own upload.
 * The last match is the round the current task just created, which is the one being asked about.
 */
export function pageRoundAttachments(prompt, latestOnly = false, messageId) {
  const scope =
    document.querySelector('main,[class*="chat-scroll"],[class*="hatch-chat-scroll"]') || document.body;
  if (!scope) return null;

  /**
   * Read a user bubble's own words, ignoring whatever its media contributes.
   *
   * Two decorations have to go, and both were live bugs:
   *
   * 1. **The speaker label.** The shell renders `你：\n\n<message>`, so an exact
   *    comparison never matched and every A18/A19 evidence line came back
   *    undefined.
   * 2. **The attachments' text.** `innerText` of a bubble that carries an image
   *    includes that image's file name (or its alt text), so even after the label
   *    was handled the text still did not equal the prompt. Only the descendant
   *    text nodes that are *not* inside an attachment presentation node count.
   *
   * Inlined rather than shared because this function is shipped into the page as
   * its own source: a reference to a module-level helper would arrive in the
   * browser undefined. `_check-pagefns` asserts no page function calls another.
   */
  const ownText = (bubble) => {
    const parts = [];
    const walker = document.createTreeWalker(bubble, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        // Skip anything inside a rendered attachment: that text is the file's,
        // not the user's.
        if (node.parentElement?.closest('[data-testid^="hatch-chat-attachment-presentation-"]')) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      parts.push(node.nodeValue || "");
    }
    // Collapse whitespace FIRST, then strip the label: after `join(" ")` the
    // text starts with the indentation of the bubble's markup, so an anchored
    // `^你：` never matched and every evidence lookup returned undefined.
    return parts
      .join(" ")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^(?:用户消息|User message|你|您|我|You)\s*[:：]\s*/i, "")
      .trim();
  };

  const item = '[data-message-item][data-message-role="user"]';
  const legacy = 'div[class*="hatch-chat-groupable-bubble"][class*="chat-user-bubble"]';
  const users = [...scope.querySelectorAll(item + "," + legacy)]
    .filter(node => node.matches(item) || !node.closest(item));
  const wanted = String(prompt ?? "").replace(/\s+/g, " ").trim();
  if (wanted === "") return null;
  const matches = (latestOnly ? users.slice(-1) : users).filter(node => {
    if (messageId && node.closest("[data-message-item]")?.getAttribute("data-message-id") !== messageId) return false;
    const body = node.querySelector(legacy) || node.querySelector("[data-message-accessibility-surrogate]") || node;
    return ownText(body) === wanted;
  });
  if (matches.length === 0) return null;

  /**
   * The last match, not "the only one".
   *
   * This used to require exactly one, which meant a second message with the same prompt — a retry, or a
   * deliberate resend — made the lookup return nothing, so the attachment evidence for that round was never
   * found and the task could not confirm its own upload. The last match is the most recent round, which is
   * the one the current task just created; earlier identical prompts belong to earlier tasks.
   */
  const bubble = matches[matches.length - 1];

  /**
   * Count attachments in the bubble **and in its message container**.
   *
   * Measured on the live shell: for a two-image message the thumbnails live in
   * the outer `group/msg … flex-col ms-auto items-end` wrapper, *beside* the
   * bubble — the bubble itself contains none. Counting only inside the bubble
   * therefore reported `attachmentCount: 0` for a message that visibly carried
   * two named images (`red-square.png`, `blue-circle.png`), which is precisely the
   * evidence A18/A19 is supposed to provide.
   *
   * So the walk goes outward to the nearest message container and counts there.
   * A container is recognised structurally (the `group/msg` marker the shell
   * uses) rather than by a fixed depth, because the nesting differs between
   * message kinds. The count stays attributed: it comes from *this round's*
   * container, found by the prompt match, never from the thread at large.
   */
  const container = bubble.matches(item) ? bubble : bubble.closest('[class~="group/msg"]') ?? bubble;

  const collect = (root) => {
    const found = [...root.querySelectorAll('[data-testid^="hatch-chat-attachment-presentation-"]')];
    // Named thumbnails the shell renders without a presentation testid: an `img`
    // inside the message container whose `alt` is a file name is an upload, not
    // the model's output (`output` nodes carry no alt and live elsewhere).
    const namedImages = [...root.querySelectorAll("img[alt]")].filter((img) => {
      const alt = (img.getAttribute("alt") || "").trim();
      return alt !== "" && /\.(png|jpe?g|webp|gif|mp4|mov|webm)$/i.test(alt);
    });
    return { nodes: found, namedImages };
  };

  const inBubble = collect(bubble);
  const inContainer = container === bubble ? { nodes: [], namedImages: [] } : collect(container);

  /**
   * Count each node once.
   *
   * The container encloses the bubble, so a thumbnail rendered *inside* the bubble is found by
   * both `collect` calls. Merging the two lists without deduplication therefore reported one
   * image as two, and the attachment check then cited evidence that did not exist — a single
   * reference image would look like two confirmed uploads.
   *
   * `Set` identity is enough: these are live DOM nodes, and the same element reached by two
   * different `querySelectorAll` calls is the same object.
   */
  const unique = (list) => [...new Set(list)];

  // Prefer the presentation nodes when present; otherwise fall back to the named
  // thumbnails, which is the shape the live double-image message actually has.
  const attachments =
    inBubble.nodes.length + inContainer.nodes.length > 0
      ? unique([...inBubble.nodes, ...inContainer.nodes])
      : inContainer.namedImages.length > 0
        ? unique(inContainer.namedImages)
        : unique(inBubble.namedImages);

  const kinds = attachments.map((node) => {
    const testId = (node.getAttribute("data-testid") || "").toLowerCase();
    const alt = (node.getAttribute("alt") || "").toLowerCase();
    if (node.querySelector?.("video") || testId.includes("video") || /\.(mp4|mov|webm)$/.test(alt)) {
      return "video";
    }
    if (node.querySelector?.("img") || node.tagName === "IMG" || testId.includes("image")) return "image";
    return "other";
  });
  return {
    count: attachments.length,
    kinds,
    /** True when the count came from named thumbnails rather than presentation nodes. */
    viaNamedThumbnails: attachments.length > 0 && inBubble.nodes.length + inContainer.nodes.length === 0,
    containerFound: container !== bubble,
  };
}

/** Type the prompt into the composer so React sees it as user input. */
function pageSetPrompt(prompt) {
  const textarea = [...document.querySelectorAll("textarea")].find((node) => {
    return node.getClientRects().length > 0 && getComputedStyle(node).visibility !== "hidden";
  });
  if (!textarea) return { ok: false, reason: "no-composer" };
  textarea.scrollIntoView({ block: "center", inline: "nearest" });
  textarea.focus();
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
  setter.call(textarea, prompt);
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
  textarea.dispatchEvent(new Event("change", { bubbles: true }));
  return { ok: true, length: (textarea.value || "").length, text: textarea.value || "" };
}

/**
 * Locate the composer's send button.
 *
 * Same reasoning as the reference: an empty composer may not render Send at
 * all, so its presence is evidence the React state actually took the text. The
 * search walks up from the textarea and stops at the form/main boundary, which
 * keeps a history row that happens to say "Send" from being clicked.
 */
function pageSendButton() {
  function visible(node) {
    return node.getClientRects().length > 0 && getComputedStyle(node).visibility !== "hidden";
  }
  const focused = document.activeElement;
  let textarea = focused && focused.matches && focused.matches("textarea") && visible(focused) ? focused : undefined;
  if (textarea === undefined) textarea = [...document.querySelectorAll("textarea")].find(visible);
  if (textarea === undefined) return { state: "no-composer" };
  const label = /^(?:send(?:\s+message)?|发送(?:消息)?|發送(?:訊息)?|傳送(?:訊息)?|送出)$/i;
  const testId = /^(?:hatch-composer-send-button|composer-send-button|send-button)$/i;
  function isSend(node) {
    if (!visible(node)) return false;
    if (
      node.closest(
        'aside,nav,[role="navigation"],div[class*="chat-user-bubble"],div[class*="hatch-chat-groupable-bubble"]',
      )
    ) {
      return false;
    }
    return (
      label.test((node.getAttribute("aria-label") || "").trim()) ||
      testId.test((node.getAttribute("data-testid") || "").trim()) ||
      label.test((node.innerText || "").trim())
    );
  }
  // Walk up to and INCLUDING the body: a composer that is a direct child of
  // body (a stripped-down page, an older shell) must still be searched, and the
  // `isSend` filter is what keeps unrelated "Send" text out, not the stopping
  // point of the walk.
  for (let root = textarea.parentElement; root; root = root.parentElement) {
    const button = [...root.querySelectorAll('button,[role="button"]')].find(isSend);
    if (button) {
      const disabled =
        button.disabled ||
        button.matches(":disabled") ||
        button.getAttribute("aria-disabled") === "true" ||
        Boolean(button.closest("[inert]"));
      return { state: disabled ? "disabled" : "ready" };
    }
    if (root === document.body) break;
    if (root.matches('form,main,[role="main"]')) {
      // A form/main boundary normally ends the composer; keep going only when
      // nothing was found there, so a page that nests the composer oddly still
      // resolves.
      continue;
    }
  }
  return { state: "no-button" };
}

/** Click the composer's send button (never types, never re-clicks). */
function pageClickSend(expectedPrompt, revision) {
  if (revision) {
    const scope = document.querySelector('main,[class*="chat-scroll"],[class*="hatch-chat-scroll"]') || document.body;
    const item = '[data-message-item][data-message-role="user"]';
    const legacy = 'div[class*="hatch-chat-groupable-bubble"][class*="chat-user-bubble"]';
    const users = [...(scope?.querySelectorAll(item + "," + legacy) ?? [])]
      .filter(node => node.matches(item) || !node.closest(item));
    if (location.origin + location.pathname.replace(/\/$/, "") !== revision.threadUrl ||
        users.length !== revision.turn ||
        (revision.messageId && users.at(-1)?.closest("[data-message-item]")?.getAttribute("data-message-id") !== revision.messageId)) return "thread-changed";
  }
  function visible(node) {
    return node.getClientRects().length > 0 && getComputedStyle(node).visibility !== "hidden";
  }
  const textarea = [...document.querySelectorAll("textarea")].find(visible);
  if (textarea === undefined) return "no-composer";
  // A textarea normalizes CRLF and CR to LF. All other characters are significant.
  const matches = () => typeof expectedPrompt !== "string" || textarea.value === expectedPrompt;
  if (!matches()) return "prompt-mismatch";
  const label = /^(?:send(?:\s+message)?|发送(?:消息)?|發送(?:訊息)?|傳送(?:訊息)?|送出)$/i;
  const testId = /^(?:hatch-composer-send-button|composer-send-button|send-button)$/i;
  for (let root = textarea.parentElement; root; root = root.parentElement) {
    const button = [...root.querySelectorAll('button,[role="button"]')].find((node) => {
      if (!visible(node)) return false;
      if (
        node.closest(
          'aside,nav,[role="navigation"],div[class*="chat-user-bubble"],div[class*="hatch-chat-groupable-bubble"]',
        )
      ) {
        return false;
      }
      return (
        label.test((node.getAttribute("aria-label") || "").trim()) ||
        testId.test((node.getAttribute("data-testid") || "").trim()) ||
        label.test((node.innerText || "").trim())
      );
    });
    if (button) {
      const disabled =
        button.disabled ||
        button.matches(":disabled") ||
        button.getAttribute("aria-disabled") === "true" ||
        Boolean(button.closest("[inert]"));
      if (disabled) return "disabled";
      button.click();
      return "clicked";
    }
    if (root === document.body) break;
  }
  if (typeof expectedPrompt === "string") {
    textarea.focus();
    if (document.activeElement !== textarea || !matches()) return "prompt-mismatch";
  }
  return "no-button";
}

/**
 * Find the composer's upload control.
 *
 * The reference implementation learned that the composer container is the
 * second ancestor of the textarea in the current shell, with a legacy
 * placeholder-overlay path for older builds. Both shapes are tried, and the
 * input is only accepted when it lives inside one of those roots.
 */
function pageFileInput() {
  const overlay = document.querySelector('[data-testid="hatch-composer-placeholder-overlay"]');
  const legacy = overlay ? overlay.closest("form") || overlay.parentElement?.parentElement?.parentElement : null;
  const roots = [];
  if (legacy) roots.push(legacy);
  else {
    const textarea = document.querySelector("textarea");
    if (!textarea) return null;
    const form = textarea.closest("form");
    if (form) roots.push(form);
    else {
      let node = textarea.parentElement;
      for (let depth = 0; depth < 4 && node && node !== document.body; depth += 1) {
        roots.push(node);
        node = node.parentElement;
      }
    }
  }
  const inputs = [...document.querySelectorAll('input[type="file"]')];
  return inputs.find((input) => roots.some((root) => root.contains(input))) || null;
}

/** Clear composer attachments and reset any file input value. */
function pageClearAttachments() {
  const rx = /remove\s*attachment|移除附件|刪除附件|删除附件/i;
  const bubble = '[class*=chat-user-bubble], div[class*="hatch-chat-groupable-bubble"]';
  const buttons = [...document.querySelectorAll("button[aria-label]")].filter(
    (button) => rx.test(button.getAttribute("aria-label") || "") && !button.closest(bubble),
  );
  for (const button of buttons) button.click();
  for (const input of document.querySelectorAll('input[type="file"]')) input.value = "";
  return buttons.length;
}

/**
 * Open Settings → Settings and read the usage dialog.
 *
 * Muse renders the entry as a "more" dock button or a labelled button, the item
 * as a menuitem whose text may carry a keyboard-shortcut suffix, and the panel
 * as a dialog. All three are located by role/label rather than by class names,
 * because class names are what changed last time.
 */
function pageQuotaSteps(step) {
  function visible(node) {
    return node.getClientRects().length > 0 && getComputedStyle(node).visibility !== "hidden";
  }
  const labels = ["Settings", "設定", "设置", "設定"];
  const centre = (node) => {
    const rect = node.getBoundingClientRect();
    return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
  };
  if (step === "entry") {
    const button =
      [...document.querySelectorAll('[data-testid="hatch-dock-more"]')].find(visible) ||
      [...document.querySelectorAll('button,[role="button"]')].find(
        (node) => visible(node) && labels.includes((node.getAttribute("aria-label") || "").trim()),
      );
    return button ? centre(button) : null;
  }
  if (step === "item") {
    const exact = (node) => labels.includes((node.textContent || "").trim());
    const item =
      [...document.querySelectorAll("[role=menuitem]")].find(
        (node) => visible(node) && (exact(node) || [...node.querySelectorAll("span,div")].some(exact)),
      ) ||
      [...document.querySelectorAll("[role=menu] button,[role=menu] span,[role=menu] div")].find(
        (node) => visible(node) && exact(node),
      );
    return item ? centre(item) : null;
  }
  if (step === "menu") {
    const exact = (node) => labels.includes((node.textContent || "").trim());
    const menus = [...document.querySelectorAll("[role=menu]")].filter(visible);
    const settingsMenu = menus.find((menu) =>
      [...menu.querySelectorAll("[role=menuitem],button,span,div")].some((node) => visible(node) && exact(node)),
    );
    return settingsMenu ? settingsMenu.innerText || "" : "";
  }
  if (step === "dialog") {
    const dialog = [...document.querySelectorAll("[role=dialog],[aria-modal=true]")].find(visible);
    return dialog ? dialog.innerText || "" : "";
  }
  return null;
}

/**
 * Fetch one media source inside the page and cache it for chunked reads.
 *
 * The page already has the bytes: the attachment's `src` is a same-origin URL
 * or a `blob:` handle the renderer owns. Fetching there avoids re-playing the
 * signed-in session from Node, and chunking avoids one multi-megabyte CDP frame
 * for a video.
 */
async function pageMediaFetch(src, deadline, keepVideoBlob) {
  try {
    if (!src) return { ok: false, error: "no-src" };
    const response = await fetch(src, { signal: AbortSignal.timeout(Math.max(0, deadline - Date.now())) });
    if (!response.ok) return { ok: false, error: `http-${response.status}` };
    const blob = await response.blob();
    const buffer = await blob.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
      binary += String.fromCharCode.apply(null, bytes.subarray(offset, offset + 0x8000));
    }
    if (Date.now() >= deadline) return { ok: false, error: "deadline" };
    const cache = (window.__museMediaCache = window.__museMediaCache || {});
    cache.current = btoa(binary);
    cache.videoBlob = keepVideoBlob ? blob : undefined;
    return { ok: true, mime: blob.type || "", size: blob.size, url: src, length: cache.current.length };
  } catch (error) {
    return { ok: false, error: String(error) };
  }
}

/** Read one chunk of the cached media base64. */
function pageMediaChunk(offset, length) {
  const cache = window.__museMediaCache;
  if (!cache || typeof cache.current !== "string") return null;
  return cache.current.slice(offset, offset + length);
}

/** Drop the cache once the bytes are out of the page. */
function pageMediaClear() {
  try {
    delete window.__museMediaCache;
  } catch {
    window.__museMediaCache = undefined;
  }
  return true;
}

// Inspect exactly the blob whose bytes were transferred. A detached video
// reads presentation dimensions and playback duration without starting playback.
async function pageVideoMetadata() {
  const blob = window.__museMediaCache?.videoBlob;
  delete window.__museMediaCache;
  if (!blob) return {};
  const video = document.createElement("video");
  const url = URL.createObjectURL(blob);
  let timer;
  try {
    await new Promise(resolve => {
      timer = setTimeout(resolve, 1500);
      video.onloadedmetadata = video.onerror = resolve;
      video.preload = "metadata";
      video.src = url;
    });
    const info = {};
    if (video.videoWidth > 0 && video.videoHeight > 0) {
      info.width = video.videoWidth;
      info.height = video.videoHeight;
    }
    if (Number.isFinite(video.duration) && video.duration > 0) info.durationSeconds = video.duration;
    return info;
  } finally {
    clearTimeout(timer);
    video.onloadedmetadata = video.onerror = null;
    video.removeAttribute("src");
    video.load();
    URL.revokeObjectURL(url);
  }
}

/* ------------------------------------------------------------------ */
/* Node-side API                                                       */
/* ------------------------------------------------------------------ */

/**
 * Thin wrapper over one attached page.
 *
 * Constructed per task; holds no cross-task state so a crashed browser cannot
 * leave a half-configured automation object behind.
 */
export class MusePage {
  #page;
  #log;

  constructor(page, log = () => {}) {
    this.#page = page;
    this.#log = log;
    /**
     * The last readiness wait's diagnostic: `{ path, state, waitedMs, reloaded, pageStuck }`.
     *
     * Deliberately metadata only — no page text. `waitReady` returns just a
     * state string, so without this the caller turning `no-composer` into a
     * failure has nothing to attach, and the next diagnosis starts from zero
     * (which is how the 2026-12-04 wedged shell arrived with no scene kept).
     */
    this.lastReadyDiagnostic = undefined;
  }

  get raw() {
    return this.#page;
  }

  get closed() {
    return this.#page.closed;
  }

  /** Why the page stopped answering, when the transport knows. */
  get closeReason() {
    return this.#page.closeReason;
  }

  /** Run one page function with JSON arguments and get its value back. */
  async call(fn, ...args) {
    return this.#evaluate(fn, args);
  }

  async #evaluate(fn, args, deadline) {
    const remaining = deadline === undefined ? 30_000 : Math.min(30_000, deadline - Date.now());
    if (remaining <= 0) throw new MuseFailure("页面读取已到截止时间。", { code: "CDP_TIMEOUT", stage: "page" });
    const expression = `(${fn.toString()})(...${JSON.stringify(args)})`;
    try {
      return await this.#page.js(expression, { timeoutMs: remaining });
    } catch (error) {
      if (error instanceof CdpError && (error.code === "CDP_CLOSED" || error.code === "CDP_TIMEOUT")) {
        throw new MuseFailure(
          `页面已不可用（${error.message}）。`,
          { code: error.code, kind: FAILURE.SHARED, stage: "page" },
        );
      }
      throw new MuseFailure(
        `页面脚本出错：${error instanceof Error ? error.message : String(error)}`,
        { code: "PAGE_SCRIPT", kind: FAILURE.SHARED, stage: "page" },
      );
    }
  }

  /** Navigate to the requested thread and wait for the shell to be ready. */
  async openThread({ url = THREAD_URL, timeoutMs = 45_000, reloadIfStuck = false } = {}) {
    try {
      await this.#page.navigate(url, { timeoutMs: 20_000 });
    } catch (error) {
      if (error instanceof CdpError && error.code === "CDP_CLOSED") {
        throw new MuseFailure("浏览器在打开页面时关闭了。", {
          code: "CDP_CLOSED",
          kind: FAILURE.SHARED,
          stage: "navigate",
        });
      }
      // A load event that never arrives is not fatal on its own: a slow shell
      // still advertises readiness through the composer, so the ready loop is
      // the authority below.
    }
    const state = await this.waitReady({ timeoutMs, reloadIfStuck });
    if (state === "ready") return;
    throw new MuseFailure(describeReadyState(state), {
      code: `PAGE_${state.toUpperCase()}`,
      kind: state === "signed-out" ? FAILURE.SIGNED_OUT : FAILURE.SHARED,
      stage: "navigate",
      pageStuck: this.lastReadyDiagnostic?.pageStuck === true,
      diagnosticTail: formatReadyDiagnostic(this.lastReadyDiagnostic),
    });
  }

  /** Poll until the shell reports ready, reporting the last observed state. */
  async waitReady({ timeoutMs = 30_000, reloadIfStuck = false } = {}) {
    const startedAt = Date.now();
    const deadline = startedAt + timeoutMs;
    let last = "unknown";
    let stuckSince;
    let reloaded = false;
    let postReloadStuckSince;
    let confirmedChat = false;
    const isStuck = () =>
      last === "no-composer" &&
      confirmedChat &&
      reloaded &&
      postReloadStuckSince !== undefined &&
      Date.now() - postReloadStuckSince >= NO_COMPOSER_POST_RELOAD_GRACE_MS;
    const record = (path, state = last) => {
      this.lastReadyDiagnostic = {
        path: path || this.lastReadyDiagnostic?.path || "?",
        state,
        waitedMs: Date.now() - startedAt,
        reloaded,
        pageStuck: state === "no-composer" ? isStuck() : false,
      };
    };
    const finishTimeout = () => {
      record();
      if (last === "no-composer") {
        this.#log(`页面未就绪：${formatReadyDiagnostic(this.lastReadyDiagnostic)}`);
      }
      return last;
    };
    /**
     * One page read inside this wait's own budget.
     *
     * `call` would give every read a fresh 30 s: a reload that consumed the
     * remaining budget was then followed by a read on a *second* clock, and
     * the wait could report `ready` at 29 s on a 25 s budget. Reads here go
     * through `#evaluate` with the wait's deadline instead, and a sample
     * that only arrives after the deadline is discarded rather than
     * accepted — both checks are needed, because a read can start inside
     * the budget and still finish outside it.
     */
    const readBeforeDeadline = async (fn) => {
      try {
        return { ok: true, value: await this.#evaluate(fn, [], deadline) };
      } catch (error) {
        // Only a timeout *at* the deadline ends the wait quietly. A read
        // that hits #evaluate's own 30 s cap with budget still left keeps
        // its original failure — that page is unresponsive, not merely late.
        if (error?.code === "CDP_TIMEOUT" && Date.now() >= deadline) return { ok: false };
        throw error;
      }
    };
    for (;;) {
      if (Date.now() > deadline) return finishTimeout();
      const sample = await readBeforeDeadline(pageReady);
      if (!sample.ok || Date.now() > deadline) return finishTimeout();
      last = sample.value;
      if (last === "ready") {
        this.lastReadyDiagnostic = undefined;
        return "ready";
      }
      if (last === "no-composer") {
        // A sign-in wall has no composer either; tell them apart before blaming
        // the page, because the two need different handling (A7). The tail is
        // read for that check only — it is never logged or stored.
        const read = await readBeforeDeadline(pageSnapshot);
        if (!read.ok || Date.now() > deadline) return finishTimeout();
        const snapshot = read.value;
        const path =
          typeof snapshot.path === "string" && snapshot.path !== ""
            ? snapshot.path
            : typeof snapshot.href === "string"
              ? snapshot.href.replace(/^https:\/\/muse\.ai/, "")
              : "?";
        confirmedChat = isMuseChatPageUrl(snapshot.href);
        record(path);
        if (looksLikeSignInWall(snapshot.tail)) {
          record(path, "signed-out");
          return "signed-out";
        }
        if (!confirmedChat) {
          // Not confirmable as a Muse chat page — an external identity
          // verification in flight has no composer either, and its text may
          // not trip the sign-in check above. Leave it exactly as it is:
          // no reload, no stuck timer, just keep polling in case the user
          // finishes and lands back on the chat page within budget.
          stuckSince = undefined;
          postReloadStuckSince = undefined;
          record(path);
        } else if (!reloaded) {
          stuckSince ??= Date.now();
          // One forced reload, and only where the caller opted in. Pre-send
          // waits opt in; post-send waits (media hunting, delivery) never do,
          // so a task that already fired its one send cannot be re-entered
          // through here. Polling a wedged shell cannot fix it (see
          // NO_COMPOSER_RELOAD_AFTER_MS), and the browser layer deliberately
          // does not re-navigate a page already on this origin, so without
          // this reload every later attempt re-polls the same dead DOM. The
          // target is the confirmed chat page itself — never a fallback URL,
          // which is what used to drag foreign pages to a new thread.
          const now = Date.now();
          if (
            reloadIfStuck &&
            now - stuckSince >= NO_COMPOSER_RELOAD_AFTER_MS &&
            deadline - now > NO_COMPOSER_RELOAD_MIN_REMAINING_MS
          ) {
            reloaded = true;
            record(path);
            this.#log(`页面持续没有聊天输入框，强制重新加载一次：${formatReadyDiagnostic(this.lastReadyDiagnostic)}`);
            try {
              await this.#page.navigate(snapshot.href, { timeoutMs: Math.min(20_000, deadline - Date.now()) });
            } catch {
              /* a failed reload is judged by the polls that follow, like a load event */
            }
            stuckSince = undefined;
            postReloadStuckSince = undefined;
            continue;
          }
        } else {
          postReloadStuckSince ??= Date.now();
          record(path);
        }
      } else {
        stuckSince = undefined;
        postReloadStuckSince = undefined;
        record();
      }
      if (Date.now() > deadline) return finishTimeout();
      await delay(Math.min(250, Math.max(0, deadline - Date.now())));
    }
  }

  /** The authenticated session check. See `pageSessionCheck`. */
  async checkSession() {
    const result = await this.call(pageSessionCheck);
    const verdict =
      result.httpStatus === 401
        ? "signed-out"
        : result.ok && result.httpStatus >= 200 && result.httpStatus < 300
          ? "signed-in"
          : "unknown";
    let identity;
    if (verdict === "signed-in") {
      identity = normalizeIdentity(result.identity);
      if (!identity && typeof result.text === "string" && result.text.trim().startsWith("{")) {
        try {
          identity = extractIdentityFromSessionBody(JSON.parse(result.text));
        } catch {
          /* truncated or non-JSON text */
        }
      }
    }
    return {
      ...result,
      identity,
      verdict,
    };
  }

  snapshot(deadline) {
    return this.#evaluate(pageSnapshot, [], deadline);
  }

  /** Replace the composer text. Returns the length React accepted. */
  async setPrompt(prompt) {
    const result = await this.call(pageSetPrompt, prompt);
    if (!result?.ok) {
      throw new MuseFailure(`找不到聊天输入框（${result?.reason ?? "unknown"}）。`, {
        code: "NO_COMPOSER",
        kind: FAILURE.SHARED,
        stage: "composer",
      });
    }
    // The send button only renders once React holds text; that is the proof the
    // setter took, not the DOM property we just wrote ourselves.
    const deadline = Date.now() + 5_000;
    for (;;) {
      const button = await this.call(pageSendButton);
      if (button?.state === "ready" || button?.state === "disabled") {
        // `text` is what the textarea actually holds. The caller compares it against what it sent: a composer that took a
        // prefix is the failure this field exists to expose.
        return { length: result.length, text: result.text, button: button.state };
      }
      if (Date.now() > deadline) return { length: result.length, text: result.text, button: button?.state ?? "unknown" };
      await delay(120);
    }
  }

  /** A user-selected conversation follows its current last turn, including turns made on the Muse website. */
  async openSelectedThread(threadUrl) {
    // Pre-send: a wedged shell here may reload once like the generation wait.
    await this.openThread({ url: threadUrl, reloadIfStuck: true });
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const snapshot = await this.snapshot(deadline);
      const last = snapshot.users.at(-1);
      if (museThreadUrl(snapshot.href) === threadUrl && last && !snapshot.stop &&
          (snapshot.agents.some(entry => entry.index > last.index && entry.text.trim()) ||
           snapshot.attachments.some(entry => !entry.inUser && entry.userIndex === last.index))) {
        return snapshot.users.length;
      }
      await delay(200);
    }
    throw new MuseFailure("所选账号未能读取这条 Muse 对话的最后一轮，或回复仍在进行。此次没有发送。", {
      code: "REVISION_UNAVAILABLE", kind: FAILURE.INVALID, stage: "prepare",
    });
  }

  /** Wait for the saved turn and its media to finish loading in the original account. */
  async openRevision(revision, prompts) {
    // Pre-send, same opt-in as openSelectedThread.
    await this.openThread({ url: revision.threadUrl, reloadIfStuck: true });
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const snapshot = await this.snapshot(deadline);
      const latest = snapshot.users.at(-1);
      if (snapshot.users.length > revision.turn) break;
      if (museThreadUrl(snapshot.href) === revision.threadUrl && latest &&
          snapshot.users.length === revision.turn && (!revision.messageId || latest.id === revision.messageId) && !snapshot.stop &&
          snapshot.attachments.some(entry => !entry.inUser && entry.userIndex === latest.index)) {
        for (const prompt of prompts) {
          if (await this.#evaluate(pageRoundAttachments, [prompt, true, latest.id], deadline)) {
            if (latest.id) revision.messageId = latest.id;
            return;
          }
        }
      }
      await delay(200);
    }
    throw new MuseFailure("无法确认原作品仍是该 Muse 对话的最新一版，请核对作品或选择最近一次修改的结果。此次没有发送。", {
      code: "REVISION_UNAVAILABLE", kind: FAILURE.INVALID, stage: "prepare",
    });
  }

  /** Clear composer attachments, optionally after navigating to a fresh thread. */
  async clearComposer({ fresh = false } = {}) {
    if (fresh) {
      try {
        await this.#page.navigate(THREAD_URL, { timeoutMs: 20_000 });
      } catch {
        /* a missing load event is not the verdict; the ready check below is */
      }
      // Name the reset's outcome here, at the step that owns it. Discarding
      // it used to re-label a wedged shell as "找不到上传控件" in the attach
      // step (and, with no references, as a composer failure in setPrompt):
      // the message pointed at a control inside a shell that had never
      // rendered. Both fresh callers are pre-send prepare steps that cannot
      // proceed on an unready page, so failing here loses nothing.
      const state = await this.waitReady({ timeoutMs: 25_000, reloadIfStuck: true });
      if (state !== "ready") {
        throw new MuseFailure(describeReadyState(state), {
          code: "PAGE_NOT_READY",
          kind: state === "signed-out" ? FAILURE.SIGNED_OUT : FAILURE.SHARED,
          stage: "prepare",
          pageStuck: this.lastReadyDiagnostic?.pageStuck === true,
          diagnosticTail: formatReadyDiagnostic(this.lastReadyDiagnostic),
        });
      }
    }
    return this.call(pageClearAttachments);
  }

  /**
   * Attach local files and prove they landed.
   *
   * `DOM.setFileInputFiles` is used because it hands Chrome a real file from
   * disk — no base64 round-trip through the page for a large image. The
   * remove-button count is the readiness signal; it proves the attachment
   * reached the composer, and the caller must treat "fewer than expected" as a
   * hard stop rather than sending with a partial reference set (A18).
   */
  async attachFiles(paths, { timeoutMs = 90_000, expected = paths.length } = {}) {
    if (paths.length === 0) return { attached: 0 };
    await this.call(pageClearAttachments);
    await delay(300);

    for (const path of paths) {
      const handle = await this.#page.send("Runtime.evaluate", {
        expression: `(${pageFileInput.toString()})()`,
        returnByValue: false,
      });
      const objectId = handle?.result?.objectId;
      if (objectId === undefined) {
        throw new MuseFailure("找不到上传控件，已停止（不会在没有参考图的情况下提交）。", {
          code: "NO_UPLOAD_INPUT",
          kind: FAILURE.ATTACHMENT_INCOMPLETE,
          stage: "attach",
        });
      }
      try {
        await this.#page.send(
          "DOM.setFileInputFiles",
          { files: [path], objectId },
          { timeoutMs: 60_000 },
        );
      } catch (error) {
        throw new MuseFailure(
          `把文件交给上传控件失败：${error instanceof Error ? error.message : String(error)}`,
          { code: "UPLOAD_FAILED", kind: FAILURE.ATTACHMENT_INCOMPLETE, stage: "attach" },
        );
      }
      // One file per input assignment: the shell replaces the input's file list
      // on each change, so assigning a batch would upload only the last entry.
      await delay(400);
    }

    const deadline = Date.now() + timeoutMs;
    let seen = 0;
    for (;;) {
      const snapshot = await this.snapshot();

      seen = snapshot.composer.attachments;
      if (seen >= expected) return { attached: seen };
      if (Date.now() > deadline) break;
      await delay(300);
    }
    throw new MuseFailure(
      `参考素材上传未确认（${seen}/${expected}），已停止（没有提交）。`,
      { code: "ATTACHMENT_INCOMPLETE", kind: FAILURE.ATTACHMENT_INCOMPLETE, stage: "attach" },
    );
  }

  /**
   * Fire the one send action this account gets.
   *
   * A click is preferred; Enter is used only when no usable button exists, and
   * never after a click already went out. `action` in the result is what the
   * journal records, so "one action" is auditable after the fact.
   *
   * **A lost reply is not a lost action.** The click is dispatched over CDP and
   * then its result has to come back; if the connection dies in between, the
   * click may already have reached the page and the composer may already have
   * submitted. Throwing there let the caller journal `failed`, and a user who
   * reads "failed" resubmits — while upstream may have taken the request. So a
   * transport failure during the click is reported as `fired: true` with
   * `unconfirmed: true`, and the caller lands on `unknown`, which is exactly what
   * G5 and A16 ask for.
   *
   * A failure *before* any action was dispatched stays a hard stop: nothing was
   * sent, so there is nothing to be uncertain about.
   */
  async sendOnce({ deadlineAt, expectedPrompt, revision } = {}) {
    const expected = expectedPrompt?.replace(/\r\n?/g, "\n");
    let clicked;
    try {
      clicked = await this.call(pageClickSend, expected, revision);
    } catch (error) {
      // The evaluate may or may not have reached the page. Treat it as fired and
      // let the delivery window decide; refusing to report it would claim
      // knowledge the plugin does not have.
      return {
        action: "click",
        fired: true,
        unconfirmed: true,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
    if (clicked === "prompt-mismatch" || clicked === "no-composer" || clicked === "thread-changed") return { action: "none", fired: false, reason: clicked };
    if (clicked === "clicked") return { action: "click", fired: true };
    if (clicked === "disabled") {
      /**
       * Wait for the button to enable — but never past the caller's deadline.
       *
       * A disabled button means React has not accepted the text yet, and pressing Enter on a
       * not-yet-committed composer would lose the send, so waiting is right. Waiting *blindly*
       * for two seconds is not: a probe that reached this point at t=59.95s could click at
       * t=60.10s and then report a timeout for a message it had already sent.
       *
       * `deadlineAt` is the caller's own stop instant on the same clock. When the budget runs
       * out here, the answer is "did not fire" — the caller wanted no send after that instant.
       */
      const ownDeadline = Date.now() + 2_000;
      const latest = typeof deadlineAt === "number" ? Math.min(ownDeadline, deadlineAt) : ownDeadline;
      while (Date.now() < latest) {
        await delay(150);
        if (Date.now() >= latest) break;
        let retry;
        try {
          retry = await this.call(pageClickSend, expected, revision);
        } catch {
          // Same reasoning as above: a click attempt was already in flight.
          return { action: "click", fired: true, unconfirmed: true, reason: "click-reply-lost" };
        }
        if (retry === "prompt-mismatch" || retry === "no-composer" || retry === "thread-changed") return { action: "none", fired: false, reason: retry };
        if (retry === "clicked") {
          // A click that lands after the deadline still sent something; report it, because
          // denying it would be the wrong fact.
          if (typeof deadlineAt === "number" && Date.now() >= deadlineAt) {
            return { action: "click", fired: true, waited: true, late: true };
          }
          return { action: "click", fired: true, waited: true };
        }
      }
      return { action: "none", fired: false, reason: "send-disabled" };
    }
    /**
     * No button at all: dispatch exactly one Enter.
     *
     * The keydown **is** the send. Once that frame has been written to the socket
     * the page may have submitted, and a missing reply proves nothing about
     * whether it did. The earlier version treated a failed keydown as
     * `fired: false`, which the caller journaled as `failed / SEND_NOT_FIRED` — a
     * claim the plugin is not entitled to make, and the one outcome a user must
     * never see when a request may be upstream (A16).
     *
     * So the keydown is reported as `fired: true` unconditionally, with
     * `unconfirmed: true` when its reply did not arrive. The remaining keys
     * (char, keyUp) are best-effort: their absence cannot un-send anything.
     */
    // A CDP keypress would address whichever conversation is focused after this check.
    if (revision) return { action: "none", fired: false, reason: "no-send-button" };
    let unconfirmedEnter = false;
    let enterReason;
    try {
      await this.#page.send("Input.dispatchKeyEvent", {
        type: "keyDown",
        key: "Enter",
        code: "Enter",
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
      });
    } catch (error) {
      // The frame may have reached the page before the transport died.
      unconfirmedEnter = true;
      enterReason = error instanceof Error ? error.message : String(error);
    }
    try {
      await this.#page.send("Input.dispatchKeyEvent", {
        type: "char",
        key: "Enter",
        code: "Enter",
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
        text: "\r",
        unmodifiedText: "\r",
      });
      await this.#page.send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "Enter",
        code: "Enter",
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
      });
    } catch (error) {
      // The keydown already landed, so the submit may already have happened.
      unconfirmedEnter = true;
      enterReason ??= error instanceof Error ? error.message : String(error);
    }
    return unconfirmedEnter
      ? { action: "enter", fired: true, unconfirmed: true, reason: enterReason ?? "enter-reply-lost" }
      : { action: "enter", fired: true, reason: clicked };
  }

  /**
   * Wait for evidence that this round reached upstream.
   *
   * Evidence is any of: a new assistant bubble, changed assistant text, a new
   * attachment, or the Stop control appearing. Nothing weaker counts — the
   * composer still holding text and an empty composer are both consistent with
   * "sent" and "not sent", which is exactly why the goal forbids using either
   * one alone as proof.
   *
   * **A browser that dies here is not a failure.** Once the send action has
   * fired, the request may already be upstream; the honest report is "结果未知"
   * with the task and account named, which is what G5 asks for and what A16
   * checks. Throwing a shared fault instead would let the caller journal
   * `FAILED`, and a user reading "failed" would submit again — the exact
   * duplicate-charge the goal is built to prevent. So a closed page returns the
   * same shape as the timeout branch, tagged with where it happened.
   */
  async waitDelivery(baseline, { warnMs = 25_000, unknownMs = 60_000, revision, expectedPrompt } = {}) {
    const startedAt = Date.now();
    let warned = false;
    let last;
    const beforeIds = new Set(baseline.users.map(user => user.id).filter(Boolean));
    for (;;) {
      if (this.closed) {
        return {
          evidence: undefined,
          at: Date.now() - startedAt,
          warned,
          snapshot: last,
          residue: last === undefined ? "" : residueOf(last),
          unknown: true,
          reason: `浏览器在等待送达时关闭（${this.closeReason ?? "连接中断"}）`,
        };
      }
      let snapshot;
      try {
        snapshot = await this.snapshot();
      } catch (error) {
        // A page that stops answering is the same situation as one that closed:
        // the request may have gone out, so this is an unknown outcome, not a
        // failure the caller may retry.
        return {
          evidence: undefined,
          at: Date.now() - startedAt,
          warned,
          snapshot: last,
          residue: last === undefined ? "" : residueOf(last),
          unknown: true,
          reason: `等待送达时页面读取失败：${error instanceof Error ? error.message : String(error)}`,
        };
      }
      last = snapshot;
      let evidence = deliveryEvidence(baseline, last);
      let round;
      // In an existing conversation a late edit to an older reply can change all
      // the page-level counters. Match the new turn before using those signals.
      if (revision || (evidence === "user-bubble" && expectedPrompt !== undefined)) {
        const position = revision?.turn ?? (baseline.href === THREAD_URL ? 0 : baseline.users.length);
        const echo = revision ? revisionTip(last.users, revision, beforeIds) : last.users[position];
        const sameThread = !revision || museThreadUrl(last.href) === revision.threadUrl;
        const matches = sameThread && echo && echo === last.users.at(-1) && !beforeIds.has(echo.id) &&
          await this.matchesSubmission(last, echo, last.users.length - 1, expectedPrompt, startedAt + unknownMs).catch(() => false);
        evidence = matches ? evidence ?? "user-bubble" : undefined;
        const threadUrl = museThreadUrl(last.href);
        if (matches && threadUrl) round = { threadUrl, messageId: echo.id, turn: position + 1 };
      }
      if (evidence !== undefined) return { evidence, at: Date.now() - startedAt, snapshot: last, round };
      const elapsed = Date.now() - startedAt;
      if (elapsed >= unknownMs) {
        return {
          evidence: undefined,
          at: elapsed,
          warned,
          snapshot: last,
          residue: residueOf(last),
          unknown: true,
        };
      }
      if (!warned && elapsed >= warnMs) {
        warned = true;
        this.#log(
          `发送后 ${Math.round(elapsed / 1000)} 秒仍无本轮送达证据；输入框残留：${residueOf(last) || "无"}`,
        );
      }
      await delay(SAMPLE_MS);
    }
  }

  /**
   * Wait for this task's own media.
   *
   * A source counted before the send is a baseline; anything already present is
   * ignored, and an attachment whose bytes hash to one of the uploaded
   * references is skipped (Muse renders the upload as a preview, which is easy
   * to mistake for the result).
   *
   * **Quota attribution.** G5 is explicit that a quota verdict must come from
   * *this round's* assistant output: "用户提示词、历史消息或含义不明的 token
   * limit 只作诊断". So the scan runs over the assistant bubbles that appeared
   * after the baseline (`roundText`), never over the page tail — a prompt that
   * happens to contain the words "weekly limit", or a months-old thread message
   * still rendered above, would otherwise cool a perfectly healthy account and
   * send the next request to somebody else's quota.
   *
   * The page tail is still collected, but only as `diagnosticTail` on a failure,
   * which is what the goal asks for: it is evidence to show a human, not a
   * trigger.
   */

  async matchesSubmission(snapshot, user, position, expectedPrompt, deadline) {
    if (!user || (!user.id && snapshot.users.length !== position + 1)) return false;
    const normalize = value => value.replace(/\s+/g, " ").trim();
    const echo = normalize(user.text ?? "").replace(/^(?:用户消息|User message|你|您|我|You)\s*[:：]\s*/i, "");
    return echo === normalize(expectedPrompt) ||
      Boolean(await this.#evaluate(pageRoundAttachments, [expectedPrompt, !user.id, user.id], deadline));
  }

  async waitMedia(baseline, { kind, deadline, revision, expectedPrompt, expectedCount, savedRound, onRound,
    onProfileGate, uploadHashes = new Set(), referenceSources = new Set() }) {
    const baselineSources = new Set([
      ...baseline.attachments.map((entry) => entry.video || entry.image).filter(Boolean),
      ...referenceSources,
    ]);
    const previousUsers = baseline.users ?? [];
    const beforeIds = new Set(previousUsers.map(user => user.id).filter(Boolean));
    const fresh = !revision && baseline.href === THREAD_URL;
    const position = fresh ? 0 : revision?.turn ?? previousUsers.length;
    const absoluteTurn = savedRound?.turn ?? (revision ? revision.turn + 1 : undefined);
    let messageId = savedRound?.messageId;
    let anchoredThread = savedRound?.threadUrl ?? revision?.threadUrl;
    let checkpoint = savedRound;
    let revealed = false;
    const MAX_VIEWER_ATTEMPTS = 1 + MAX_PREVIEW_RELOADS;
    const viewerAttempts = new Map();
    const viewerDiag = { attempts: 0, recovered: 0, noButton: 0, viewerNotReady: 0, budgetShort: 0, fetchFailed: 0 };
    const images = new ImageResults();
    let partialSince;
    let anchorStatus;
    let unboundSince;
    let refreshedUnbound = false;
    let previousFailure;
    let lastReply = "";
    let profileGateBlocked = false;
    let sawProfileGate = false;
    let profileGateCount = 0;
    /**
     * How many times each source has been fetched.
     *
     * A source that exists but cannot be read yet is retried up to
     * `MAX_FETCH_ATTEMPTS` times before being written off. The count is per
     * source, so a genuinely unrelated node cannot monopolise the budget.
     */
    const fetchAttempts = new Map();
    const exhaustedSources = new Set();
    let polls = 0;
    let lastTurnPlayers = 0;
    let lastTurnWithSource = 0;
    let lastTurnVideoCards = 0;
    let lastForeignPlayers = 0;
    let lastUnsettled = 0;
    let fetchTried = 0;
    let fetchFailures = 0;
    let formatRejections = 0;
    let lastFetchCode;
    let videoCardAttempts = 0;
    let videoTargetChanged = false;
    let lastVideoCardKey;
    let videoCardStable = 0;
    /** How many times this wait has reloaded the thread to shake loose the original image. */
    let reloads = 0;
    const lastSize = new Map();
    let lastError;
    let lastSnapshot;
    const withViewerDiag = (res) => {
      const diag =
        viewerDiag.attempts > 0 || viewerDiag.budgetShort > 0 || reloads > 0 || profileGateCount > 0
          ? { ...viewerDiag, ...(profileGateCount > 0 ? { profileGate: profileGateCount } : {}), reloads }
          : undefined;
      return {
        ...res,
        ...(diag ? { viewerDiagnostic: diag } : {}),
        ...(profileGateBlocked || sawProfileGate ? { profileGateBlocked: true } : {}),
      };
    };
    while (Date.now() < deadline) {
      if (lastSnapshot) {
        const remaining = deadline - Date.now();
        await delay(Math.min(SAMPLE_MS, remaining));
        if (remaining <= SAMPLE_MS || Date.now() >= deadline) break;
      }
      if (this.closed) {
        if (images.available) return withViewerDiag(images.result());
        throw new MuseFailure("浏览器在等待生成结果时关闭了。", {
          code: "CDP_CLOSED",
          kind: FAILURE.SHARED,
          stage: "media",
        });
      }
      try {
        lastSnapshot = await this.snapshot(deadline);
        polls += 1;
      } catch (error) {
        if (images.available) return withViewerDiag(images.result());
        if (Date.now() < deadline) throw error;
        lastError = error;
        break;
      }
      if (Date.now() >= deadline) break;
      const snapshot = lastSnapshot;

      if (snapshot.profileGate === true) {
        sawProfileGate = true;
        profileGateCount += 1;
        if (typeof onProfileGate === "function" && !profileGateBlocked) {
          const gate = await onProfileGate({ deadline });
          if (gate?.resolved === true) {
            sawProfileGate = false;
            images.resetStability();
            lastVideoCardKey = undefined;
            videoCardStable = 0;
            continue;
          }
          profileGateBlocked = true;
          if (kind === "video") {
            const gateError = new MuseFailure(
              gate?.message || "原任务已保留，请勿重新生成。请在原账号处理 Muse 提示，然后回到生成记录找回成品。",
              { code: "PROFILE_NAME_REQUIRED", kind: FAILURE.TIMEOUT, stage: "media" },
            );
            gateError.mediaDiagnostic = {
              stage: "profile-gate",
              polls,
              turn: lastTurnPlayers + lastTurnVideoCards,
              foreign: lastForeignPlayers,
              unsettled: lastUnsettled,
              tries: fetchTried,
              failed: fetchFailures,
              format: formatRejections,
              exhausted: exhaustedSources.size,
            };
            throw gateError;
          }
        }
      }

      const thread = museThreadUrl(snapshot.href);
      if (fresh && thread) anchoredThread ??= thread;
      // A fresh thread sometimes keeps the draft view until it is reopened.
      // Refresh only an idle, saved thread; a draft, another user turn, or an
      // existing recovery anchor must never be displaced by this fallback.
      if (fresh && thread && !checkpoint && !savedRound && anchorStatus && !refreshedUnbound &&
          (!anchoredThread || thread === anchoredThread) && !snapshot.stop && snapshot.users?.length <= 1 &&
          snapshot.composer?.text === "" && !snapshot.composer.attachments) {
        unboundSince ??= Date.now();
        if (Date.now() - unboundSince >= 12_000 && deadline - Date.now() > 5000) {
          refreshedUnbound = true;
          anchoredThread = thread;
          await this.openThread({ url: thread, timeoutMs: Math.min(15_000, deadline - Date.now()) });
          continue;
        }
      } else {
        unboundSince = undefined;
      }
      if (anchoredThread && thread !== anchoredThread) {
        anchorStatus = "页面尚未回到已定位的对话";
        continue;
      }
      const users = snapshot.users ?? [];
      const tip = revision ? revisionTip(users, revision, beforeIds) : users[position];
      const anchored = messageId ? users.filter(row => row.id === messageId) : [];
      if (anchored.length > 1) {
        anchorStatus = "本轮用户消息编号在页面中重复";
        continue;
      }
      let user = messageId ? anchored[0] : tip;
      // Muse can replace an echoed user ID even on an already saved URL.
      // Only rebind at the same tip, with the same parent and full submission.
      if (messageId && !user && thread && thread === anchoredThread && expectedPrompt &&
          tip?.id && tip === users.at(-1) && (!checkpoint || checkpoint.turn === position + 1)) {
        const parentId = revision?.messageId ?? previousUsers[position - 1]?.id;
        const sameParent = position === 0 ? fresh : parentId && users.at(-2)?.id === parentId;
        const replacement = tip;
        if (sameParent && replacement?.id && !beforeIds.has(replacement.id) &&
            users.filter(row => row.id === replacement.id).length === 1 &&
            await this.matchesSubmission(snapshot, replacement, users.length - 1, expectedPrompt, deadline)) {
          user = replacement;
          messageId = user.id;
        }
      }
      if (savedRound && (!messageId || !user || !anchoredThread)) {
        anchorStatus = "未读到已保存编号的用户消息";
        continue;
      }
      if (expectedPrompt !== undefined) {
        if (!user || beforeIds.has(user.id)) {
          anchorStatus = `未定位到新增用户消息（页面 ${users.length} 轮，预期第 ${position + 1} 轮）`;
          continue;
        }
        if (!messageId) {
          if (!await this.matchesSubmission(snapshot, user, users.indexOf(user), expectedPrompt, deadline)) {
            anchorStatus = "用户消息正文尚未与本次提示词匹配";
            continue;
          }
          // The draft on /thread/new can use an optimistic ID that disappears
          // when the saved thread is mounted. Only bind IDs on its final URL.
          if (!thread && snapshot.href === THREAD_URL) {
            anchorStatus = "已看到本次提示词，等待 Muse 分配正式对话地址";
            continue;
          }
          messageId = user.id;
        }
        anchoredThread ??= thread;
        if (onRound && thread && (!checkpoint || checkpoint.messageId !== messageId)) {
          checkpoint = { threadUrl: thread, turn: absoluteTurn ?? users.indexOf(user) + 1, messageId };
          onRound(checkpoint);
        }
      }
      anchorStatus = undefined;
      const userIndex = user?.index;
      const nextIndex = users.find(row => row.index > userIndex)?.index ?? Infinity;
      const replies = user ? snapshot.agents.filter(row => row.index > userIndex && row.index < nextIndex)
        : snapshot.agents.slice(baseline.agents.length);
      const roundText = replies.findLast(row => row.text?.trim())?.text.trim() ?? "";
      if (user && roundText) lastReply = roundText;
      if (looksLikeQuotaText(roundText)) {
        const line = quotaLine(roundText);
        const rateLimited = looksLikeRateLimit(line ?? "");
        throw new MuseFailure(line ?? "本轮助手回复里出现了额度/限流提示。", {
          code: rateLimited ? "RATE_LIMITED" : "QUOTA_EXHAUSTED",
          kind: rateLimited ? FAILURE.RATE_LIMITED : FAILURE.QUOTA_EXHAUSTED,
          stage: "media",
          diagnosticTail: snapshot.tail.slice(-400),
          /**
           * A rate limit usually names its own recovery moment, and that moment
           * is not the weekly reset. Carrying it here is what lets the caller
           * schedule a re-check against the *limit that fired* instead of reading
           * the weekly panel later and mistaking a healthy percentage for a
           * recovery (A17).
           */
          retryAt: rateLimited ? parseRetryInstant(line ?? "") : undefined,
        });
      }
      // Stop belongs to the active (last) turn. A later request can keep it
      // visible while our own completed result is already downloadable.
      if (snapshot.stop === true && nextIndex === Infinity) {
        images.resetStability();
        previousFailure = undefined;
        continue;
      }
      const candidates = pickCandidates(snapshot, { kind, baselineSources, userIndex });
      const turnVideoCards = [];
      if (kind === "video") {
        let turnPlayers = 0;
        let turnWithSource = 0;
        let foreignPlayers = 0;
        for (const entry of snapshot.attachments ?? []) {
          const entryVideo = entry.video || (isVideoFile(entry.image || "") ? entry.image : "");
          const isVideoEntry = Boolean(entry.hasVideo || entry.hasVideoCard || entry.videoLoading || entryVideo || entry.testId?.includes("video"));
          if (!isVideoEntry) continue;
          const sameTurn = !entry.inUser && (userIndex === undefined || entry.userIndex === userIndex);
          if (!sameTurn) {
            foreignPlayers += 1;
            continue;
          }
          if (entryVideo && baselineSources.has(entryVideo)) {
            if (!exhaustedSources.has(entryVideo)) foreignPlayers += 1;
            continue;
          }
          if (entry.hasVideo || entryVideo) {
            turnPlayers += 1;
            if (entryVideo) turnWithSource += 1;
          } else {
            turnVideoCards.push(entry);
          }
        }
        lastTurnPlayers = turnPlayers;
        lastTurnWithSource = turnWithSource;
        lastTurnVideoCards = turnVideoCards.length;
        lastForeignPlayers = foreignPlayers;
        lastUnsettled = 0;
      }
      // Galleries can grow across several replies. A fork may share the
      // first reply, so matching just one ID is not enough. Wait for all
      // known replies to reappear after a partial re-render or branch switch.
      if (kind === "image" && user) {
        const known = [...(savedRound?.replyIds ?? []), ...images.owners(fetchAttempts)];
        const current = new Set(candidates.map(c => c.replyId).filter(Boolean));
        if (known.length && candidates.length && !known.every(id => current.has(id))) {
          images.resetStability();
          anchorStatus = "当前助手回复与原记录不符，请切回原回复后再取回";
          continue;
        }
      }
      if (savedRound && !baseline.href && !candidates.length && !turnVideoCards.length && !revealed) {
        revealed = await this.call(pageRevealRound, anchoredThread, messageId);
      }
      const failure = mediaReplyFailure(roundText);
      if (failure && !images.available && !candidates.some(c => c.width && c.height) &&
          !turnVideoCards.some(c => c.hasVideoCard || c.videoLoading) &&
          previousFailure === roundText) throw failure;
      previousFailure = failure ? roundText : undefined;
      if (kind === "image" && !images.observe(candidates)) continue;
      if (kind === "video" && !candidates.length) {
        const uniqueCard =
          !snapshot.profileGate && !profileGateBlocked &&
          lastTurnPlayers === 0 &&
          turnVideoCards.length === 1 &&
          turnVideoCards[0].hasVideoCard === true &&
          turnVideoCards[0].videoLoading !== true &&
          turnVideoCards[0].posterReady === true &&
          turnVideoCards[0].videoCardCount === 1
            ? turnVideoCards[0]
            : undefined;
        if (!uniqueCard) {
          lastVideoCardKey = undefined;
          videoCardStable = 0;
          continue;
        }
        const cardKey = `${uniqueCard.cardToken}|${uniqueCard.replyId ?? ""}|${uniqueCard.attachmentId ?? ""}|${uniqueCard.width}x${uniqueCard.height}`;
        videoCardStable = cardKey === lastVideoCardKey ? videoCardStable + 1 : 1;
        lastVideoCardKey = cardKey;
        const cardOwner = users.find(row => row.index === uniqueCard.userIndex) ?? user;
        const cardThread = cardOwner?.id ? thread : undefined;
        if (videoCardStable < 2 || !cardThread || (anchoredThread && cardThread !== anchoredThread) ||
            videoCardAttempts >= MAX_FETCH_ATTEMPTS || Date.now() + 1500 >= deadline) {
          continue;
        }
        videoCardAttempts += 1;
        videoCardStable = 0;
        const cardRound = {
          threadUrl: cardThread,
          turn: absoluteTurn ?? users.indexOf(cardOwner) + 1,
          messageId: cardOwner.id,
          replyId: uniqueCard.replyId,
          attachmentId: uniqueCard.attachmentId,
          cardToken: uniqueCard.cardToken,
        };
        const outcome = await this.#viewerVideoOriginal(cardRound, deadline, baselineSources);
        if (outcome?.media) return outcome.media;
        if (outcome?.changed) {
          videoTargetChanged = true;
          if (outcome.tried) fetchTried += 1;
          break;
        }
        if (outcome?.tried) fetchTried += 1;
        if (outcome?.formatRejected) formatRejections += 1;
        else if (outcome?.fetchFailed) {
          fetchFailures += 1;
          if (this.lastMediaFetchCode) lastFetchCode = this.lastMediaFetchCode;
        }
        if (outcome?.fatalError) throw outcome.fatalError;
        if (outcome?.error) lastError = outcome.error;
        continue;
      }
      if (!candidates.length) continue;

      // CDP transfers share a single in-page buffer. Read sequentially and
      // confirm the set again after transfer, including after a viewer visit.
      let fetched = false;
      for (const [index, candidate] of candidates.entries()) {
        const { source, size } = candidate;
        const previousSize = lastSize.get(source);
        lastSize.set(source, size);
        const previewRetrySlot = kind === "image" ? images.previewForViewerRetry(candidate) : undefined;
        if (!source || !isSizeSettled(size, previousSize) || (images.has(candidate) && !previewRetrySlot) ||
            (!previewRetrySlot && (fetchAttempts.get(source) ?? 0) >= MAX_FETCH_ATTEMPTS)) {
          if (kind === "video" && source && !isSizeSettled(size, previousSize)) lastUnsettled += 1;
          continue;
        }
        if (Date.now() >= deadline) break;
        const owner = users.find(row => row.index === candidate.userIndex);
        const threadUrl = owner ? thread : undefined;
        const round = {
          threadUrl, turn: threadUrl ? (absoluteTurn ?? users.indexOf(owner) + 1) : undefined,
          messageId: threadUrl ? owner.id : undefined,
        };
        if (previewRetrySlot) {
          // Consume this reload's bounded viewer retry opportunity while reusing
          // the already-fetched preview bytes instead of re-downloading them.
          previewRetrySlot.needsViewerRetry = false;
          const used = viewerAttempts.get(source) ?? 0;
          if (!threadUrl || !owner.id || used >= MAX_VIEWER_ATTEMPTS) continue;
          const now = Date.now();
          const itemDeadline = now + Math.ceil((deadline - now) / (candidates.length - index));
          if (itemDeadline - now <= 1500) {
            viewerDiag.budgetShort += 1;
            continue;
          }
          fetched = true;
          viewerAttempts.set(source, used + 1);
          try {
            const reused = { ...previewRetrySlot.media, ...round, source };
            const original = await this.#viewerOriginal(reused, itemDeadline, uploadHashes, candidate.replyId, viewerDiag);
            if (original) images.save(candidate, original);
          } catch (error) {
            lastError = error;
            viewerDiag.fetchFailed += 1;
          }
          continue;
        }
        fetched = true;
        if (kind === "video") fetchTried += 1;
        try {
          // One slow link must leave time for siblings. The last item and
          // single-file transfers retain the full remaining budget.
          const now = Date.now();
          const itemDeadline = now + Math.ceil((deadline - now) / (candidates.length - index));
          this.lastMediaFetchCode = undefined;
          const media = await this.fetchMedia(source, { deadline: itemDeadline, kind });
          if ((media?.receivedAt ?? Date.now()) >= deadline) break;
          if (media && mediaKindOf(media.mime, source) !== kind) {
            throw new MuseFailure("取回的文件类型与请求不一致。", {
              code: "WRONG_MEDIA_KIND", kind: FAILURE.SHARED, stage: "media",
            });
          }
          if (media && kind === "video") return { ...media, ...round, kind, source, previewOnly: false };
          if (media && uploadHashes.has(`size:${media.bytes.length}`)) {
            baselineSources.add(source);
            images.exclude(candidate);
            continue;
          }
          if (media) {
            const decodedSize = imagePixelSize(media.bytes) ?? candidate;
            const result = { ...media, ...round, kind, source, width: decodedSize?.width, height: decodedSize?.height,
              previewOnly: isIntermediateImage(media.bytes, candidate.width) };
            images.save(candidate, result);
            const used = viewerAttempts.get(source) ?? 0;
            if (result.previewOnly && !snapshot.profileGate && !profileGateBlocked && threadUrl && owner.id && used < MAX_VIEWER_ATTEMPTS) {
              if (itemDeadline - Date.now() > 1500) {
                viewerAttempts.set(source, used + 1);
                const original = await this.#viewerOriginal(result, itemDeadline, uploadHashes, candidate.replyId, viewerDiag);
                if (original) images.save(candidate, original);
              } else {
                viewerDiag.budgetShort += 1;
              }
            }
            continue;
          }
          if (kind === "video") {
            fetchFailures += 1;
            if (this.lastMediaFetchCode) lastFetchCode = this.lastMediaFetchCode;
          }
        } catch (error) {
          lastError = error;
          if (kind === "video") {
            if (error instanceof MuseFailure && error.code === "WRONG_MEDIA_KIND") formatRejections += 1;
            else fetchFailures += 1;
            if (error instanceof MuseFailure && error.kind !== FAILURE.SHARED) throw error;
          }
        }
        const attempts = (fetchAttempts.get(source) ?? 0) + 1;
        fetchAttempts.set(source, attempts);
        if (kind === "video" && attempts >= MAX_FETCH_ATTEMPTS) {
          exhaustedSources.add(source);
          baselineSources.add(source);
        }
      }
      if (kind !== "image" || fetched || !images.ready(fetchAttempts)) continue;
      if (images.hasPreview && !snapshot.profileGate && !profileGateBlocked && thread && Date.now() < deadline - PREVIEW_GRACE_MS && reloads < MAX_PREVIEW_RELOADS) {
        reloads += 1;
        images.resetStability();
        lastSize.clear();
        let reloadOk = false;
        try {
          await this.openThread({ url: snapshot.href, timeoutMs: Math.min(45_000, deadline - Date.now()) });
          reloadOk = true;
        } catch {
          // A failed reload need not discard pictures already read.
        }
        if (reloadOk) images.markPreviewsForViewerRetry();
        await delay(Math.max(0, Math.min(PREVIEW_RELOAD_DELAY_MS, deadline - Date.now())));
        continue;
      }
      // A request count is a target, never a limit on the files we collect.
      // Without a count, allow two extra polls for late attachments. Explicit
      // single images and complete galleries keep the three-poll fast path.
      if (images.slots.length < expectedCount) {
        partialSince ??= Date.now();
        if (Date.now() - partialSince < PARTIAL_GALLERY_GRACE_MS) continue;
        return withViewerDiag(images.result());
      }
      if (expectedCount === undefined && images.slots.length < 4 && images.stable < 5) continue;
      return withViewerDiag(images.result(true));
    }
    if (images.available) {
      return withViewerDiag(images.result());
    }
    if (sawProfileGate || profileGateBlocked) {
      const gateError = new MuseFailure(
        "原任务已保留，请勿重新生成。请在原账号处理 Muse 提示，然后回到生成记录找回成品。",
        { code: "PROFILE_NAME_REQUIRED", kind: FAILURE.TIMEOUT, stage: "media" },
      );
      if (kind === "video") {
        gateError.mediaDiagnostic = {
          stage: "profile-gate",
          polls,
          turn: lastTurnPlayers + lastTurnVideoCards,
          foreign: lastForeignPlayers,
          unsettled: lastUnsettled,
          tries: fetchTried,
          failed: fetchFailures,
          format: formatRejections,
          exhausted: exhaustedSources.size,
        };
      }
      throw gateError;
    }
    const tail = (lastReply || lastSnapshot?.tail || "").replace(/\s+/g, " ").trim().slice(-200);
    let timeoutReason = anchorStatus ?? lastError?.message ?? "没有出现新的成品";
    let diagSuffix = "";
    let mediaDiagnostic;
    if (kind === "video") {
      const stage = videoTargetChanged ? "attribution-mismatch" : anchorStatus
        ? "anchor-pending"
        : formatRejections > 0
          ? "unsupported-format"
          : fetchFailures > 0
            ? "fetch-failed"
            : lastUnsettled > 0
              ? "size-unsettled"
              : lastTurnPlayers > 0 && lastTurnWithSource === 0
                ? "player-no-source"
                : lastTurnVideoCards > 0
                  ? "video-card-no-player"
                  : lastForeignPlayers > 0
                    ? "attribution-mismatch"
                    : "no-player";
      const stageReason = {
        "anchor-pending": anchorStatus,
        "unsupported-format": "取回的文件类型与请求不一致",
        "fetch-failed": "视频候选读取未成功",
        "size-unsettled": "视频尺寸未稳定",
        "player-no-source": "已出现播放器但无可用视频源",
        "video-card-no-player": "已出现视频卡片但未能读取到可播放视频，请从原对话手动下载并关联本地文件",
        "attribution-mismatch": "页面存在视频但归属与本轮不符",
        "no-player": "未出现新的视频播放器",
      }[stage];
      timeoutReason = stageReason ?? timeoutReason;
      const turnCount = lastTurnPlayers + lastTurnVideoCards;
      mediaDiagnostic = {
        stage,
        polls,
        turn: turnCount,
        foreign: lastForeignPlayers,
        unsettled: lastUnsettled,
        tries: fetchTried,
        failed: fetchFailures,
        format: formatRejections,
        exhausted: exhaustedSources.size,
        ...(lastFetchCode ? { fetch: lastFetchCode } : {}),
      };
      const parts = [
        `stage=${stage}`,
        `polls=${polls}`,
        `turn=${turnCount}`,
        `foreign=${lastForeignPlayers}`,
        `unsettled=${lastUnsettled}`,
        `tries=${fetchTried}`,
        `failed=${fetchFailures}`,
        `format=${formatRejections}`,
        `exhausted=${exhaustedSources.size}`,
      ];
      if (lastFetchCode) parts.push(`fetch=${lastFetchCode}`);
      diagSuffix = ` [${parts.join("; ")}]`;
    }
    const timeoutError = new MuseFailure(
      `等待生成结果超时（${timeoutReason}）${diagSuffix}。任务可能仍在上游运行，不要重复提交。` +
        (tail === "" ? "" : (lastReply ? "本轮 Muse 回复：" : "页面末尾显示：") + tail),
      { code: "MEDIA_TIMEOUT", kind: FAILURE.TIMEOUT, stage: "media", diagnosticTail: tail },
    );
    if (mediaDiagnostic) timeoutError.mediaDiagnostic = mediaDiagnostic;
    throw timeoutError;
  }

  async #viewerVideoOriginal(round, deadline, baselineSources) {
    const waitUntil = Math.min(deadline - 600, Date.now() + 3000);
    if (waitUntil <= Date.now()) return undefined;
    const viewer = await this.#evaluate(pageVideoViewerSource, [round, waitUntil], deadline).catch(() => undefined);
    if (viewer?.changed) return { changed: true };
    if (!viewer?.id) return undefined;
    let media;
    let failure;
    try {
      if (viewer.source && !baselineSources.has(viewer.source)) {
        this.lastMediaFetchCode = undefined;
        media = await this.fetchMedia(viewer.source, {
          deadline: Math.min(deadline, Date.now() + 30_000),
          kind: "video",
        });
      }
    } catch (error) {
      failure = error;
    }
    const until = Math.min(deadline - 200, Date.now() + 1500);
    const check = await this.#evaluate(pageVideoViewerSource, [round, until, viewer], Math.min(deadline, until + 200))
      .catch(() => undefined);
    if (failure instanceof MuseFailure && failure.kind !== FAILURE.SHARED) return { tried: true, fatalError: failure };
    if (!check?.verified) return { changed: true, tried: Boolean(viewer.source) };
    if (!viewer.source || baselineSources.has(viewer.source)) return undefined;
    if (!media) return { tried: true, fetchFailed: true, error: failure };
    if ((media.receivedAt ?? Date.now()) >= deadline) return { tried: true };
    if (mediaKindOf(media.mime, viewer.source) !== "video") {
      return {
        tried: true,
        formatRejected: true,
        error: new MuseFailure("取回的文件类型与请求不一致。", {
          code: "WRONG_MEDIA_KIND", kind: FAILURE.SHARED, stage: "media",
        }),
      };
    }
    return {
      tried: true,
      media: {
        ...media,
        threadUrl: round.threadUrl,
        turn: round.turn,
        messageId: round.messageId,
        replyId: round.replyId,
        kind: "video",
        source: viewer.source,
        previewOnly: false,
      },
    };
  }

  async #viewerOriginal(result, deadline, uploadHashes, replyId, viewerDiag) {
    if (viewerDiag) viewerDiag.attempts += 1;
    const viewer = await this.#evaluate(pageViewerSource, [result.threadUrl, result.messageId, result.source,
      result.width, Math.min(deadline - 600, Date.now() + 8000), replyId], deadline);
    if (!viewer) {
      if (viewerDiag) viewerDiag.viewerNotReady += 1;
      return;
    }
    try {
      if (!viewer.source) {
        if (viewerDiag) {
          if (viewer.reason === "no-button") viewerDiag.noButton += 1;
          else viewerDiag.viewerNotReady += 1;
        }
        return;
      }
      const original = await this.fetchMedia(viewer.source, { deadline });
      const size = original && imagePixelSize(original.bytes);
      if (size && size.width > result.width && !isIntermediateImage(original.bytes, viewer.width) &&
          !uploadHashes.has(`size:${original.bytes.length}`) && Date.now() < deadline) {
        if (viewerDiag) viewerDiag.recovered += 1;
        return { ...result, ...original, ...size, previewOnly: false, source: viewer.source };
      }
      if (viewerDiag) viewerDiag.fetchFailed += 1;
    } finally {
      if (viewer.id) {
        const closeUntil = Math.min(deadline, Date.now() + 1500);
        await this.#evaluate(pageCloseViewer, [viewer.id, closeUntil], closeUntil + 500).catch(() => {});
      }
    }
  }

  /**
   * Read one media source out of the page, chunk by chunk.
   *
   * Returns `undefined` when the source cannot be fetched yet (a `blob:` URL
   * replaced by the renderer, a poster still loading) so the caller can retry
   * without treating it as a failure.
   */
  async fetchMedia(source, { kind, timeoutMs = 120_000, deadline = Date.now() + timeoutMs } = {}) {
    this.lastMediaFetchCode = undefined;
    const fetchDeadline = Math.min(deadline, Date.now() + 30_000);
    const head = await this.#evaluate(pageMediaFetch, [source, fetchDeadline, kind === "video"], fetchDeadline);
    if (!head?.ok) {
      this.lastMediaFetchCode = classifyFetchError(head?.error);
      if (head?.error === "no-src") return undefined;
      return undefined;
    }
    const chunks = [];
    const CHUNK = 1 << 20;
    for (let offset = 0; offset < head.length; offset += CHUNK) {
      const piece = await this.#evaluate(pageMediaChunk, [offset, CHUNK], deadline);
      if (typeof piece !== "string") {
        this.lastMediaFetchCode = "chunk-error";
        await this.#evaluate(pageMediaClear, [], deadline);
        return undefined;
      }
      chunks.push(piece);
    }
    const bytes = Buffer.from(chunks.join(""), "base64");
    if (kind === "video") {
      const receivedAt = Date.now();
      // Once the file is in hand, a codec error or closed page must not lose it.
      const info = await this.#evaluate(pageVideoMetadata, [], receivedAt + 2500).catch(() => ({}));
      return { bytes, mime: head.mime || "", size: head.size, receivedAt, ...info };
    }
    await this.#evaluate(pageMediaClear, [], deadline);
    return { bytes, mime: head.mime || "", size: head.size };
  }

  /**
   * Count the attachments in this round's own user message (A18/A19 evidence).
   *
   * The round is located the same way the probe does it — by the exact user
   * bubble text — and only that bubble's attachment nodes are counted. A19
   * requires the *submitted* image to be visible in the round's message, not
   * merely "an upload happened", so this is the number to record and compare
   * against the number of files handed to the composer.
   */
  async roundUserAttachments(prompt, latestOnly = false, deadline) {
    const result = await this.#evaluate(pageRoundAttachments, [prompt, latestOnly], deadline);
    return result ?? undefined;
  }

  /**
   * Read one account's usage panel.
   *
   * The panel is opened, read, and dismissed with Escape so a failed read
   * cannot leave a menu covering the composer for the next task. A plan label
   * without a percentage is not a successful read: the caller keeps the
   * previous value and greys it out (G2).
   */
  async readQuota({ timeoutMs = 45_000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    const clickAt = async (step, label) => {
      for (;;) {
        const point = await this.call(pageQuotaSteps, step);
        if (point !== null && point !== undefined && point !== "") return point;
        if (Date.now() > deadline) {
          throw new MuseFailure(`额度面板没打开：${label}。`, {
            code: "QUOTA_UI",
            kind: FAILURE.SHARED,
            stage: "quota",
          });
        }
        await delay(150);
      }
    };

    let observer;
    try {
      const entry = await clickAt("entry", "找不到设置入口");
      // Prepare the page-scoped CDP Network observer before clicking the menu
      // entry, but stay DISARMED during the menu step so requests fired by
      // opening the menu are recorded as pre-arm and never admitted or read.
      observer = await startQuotaNetworkObserver(this.#page, { deadline });
      await this.#page.send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: entry.x,
        y: entry.y,
        button: "left",
        clickCount: 1,
      });
      await this.#page.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: entry.x,
        y: entry.y,
        button: "left",
        clickCount: 1,
      });
      const item = await clickAt("item", "设置菜单没有出现可识别的条目");
      const menuText = await this.call(pageQuotaSteps, "menu").catch(() => "");
      const menuIdentity = parseIdentityFromDialog(menuText, { source: "settings-menu" });
      // Begin admitting new candidate requests ONLY when dispatching the click
      // on the Settings menu item; never retroactively adopt earlier requests.
      observer.arm();
      await this.#page.send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: item.x,
        y: item.y,
        button: "left",
        clickCount: 1,
      });
      await this.#page.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: item.x,
        y: item.y,
        button: "left",
        clickCount: 1,
      });

      const readDeadline = Math.min(deadline, Date.now() + 12_000);
      let domParsed = { found: false };
      let domReadyAt;
      let netSettledAt;
      let settleStartedAt;

      const finish = (net, dom) => {
        const merged = mergeQuotaReadings(net, dom);
        const identity = mergeIdentity(menuIdentity, merged.identity ?? dom?.identity);
        return identity ? { ...merged, identity } : merged;
      };

      for (;;) {
        const text = await this.call(pageQuotaSteps, "dialog").catch((error) => {
          if (this.#page?.closed || error?.code === "CDP_CLOSED") throw error;
          return "";
        });
        const currentDom = parseQuota(text);
        if (currentDom.found) {
          domParsed = currentDom;
          if (domReadyAt === undefined) domReadyAt = Date.now();
        } else if (currentDom.identity && !domParsed.identity) {
          domParsed = { ...domParsed, identity: currentDom.identity };
        }

        const settledNet = observer.getSettledResult();
        const provisionalNet = observer.getProvisionalResult();
        const pendingNet = observer.hasPendingWork();
        const now = Date.now();

        if (settledNet !== undefined && netSettledAt === undefined) {
          netSettledAt = now;
        }
        if ((domParsed.found || provisionalNet !== undefined) && pendingNet && settleStartedAt === undefined) {
          settleStartedAt = now;
        }

        // 1. Network reading is fully settled (all known candidates/bodies
        //    finished with no conflict) AND DOM also parsed -> merge immediately.
        if (settledNet !== undefined && domParsed.found) {
          return finish(settledNet, domParsed);
        }

        // 2. Network reading is fully settled, DOM not parseable -> short grace
        //    for optional dialog display/identity text, then return network.
        if (settledNet !== undefined) {
          if (now >= readDeadline || now - netSettledAt >= QUOTA_DOM_AFTER_NET_GRACE_MS) {
            return finish(settledNet, domParsed);
          }
        }

        // 3. DOM succeeded, network not settled:
        //    - If no candidate/body work is pending (or conflict already
        //      detected), return trusted DOM immediately.
        //    - If candidates/bodies are still in flight (including when one
        //      provisional network value arrived early), wait at most one short
        //      bounded grace to settle and check conflicts; if still unresolved
        //      when grace expires, fall back to trusted DOM rather than guessing.
        if (domParsed.found) {
          const graceAnchor = settleStartedAt ?? domReadyAt;
          if (!pendingNet || now >= readDeadline || now - graceAnchor >= QUOTA_NET_AFTER_DOM_GRACE_MS) {
            return finish(undefined, domParsed);
          }
        }

        if (now >= readDeadline) {
          const finalSettled = observer.getSettledResult();
          if (finalSettled !== undefined) return finish(finalSettled, domParsed);
          if (domParsed.found) return finish(undefined, domParsed);
          throw new MuseFailure(
            provisionalNet !== undefined
              ? "额度面板读数未确认：仍有网络候选未完成且无可用 DOM 兜底。"
              : "额度面板没有读到有效的已用百分比。",
            {
              code: "QUOTA_UNREADABLE",
              kind: FAILURE.SHARED,
              stage: "quota",
            },
          );
        }

        const waitBudget = Math.min(
          pendingNet ? 80 : 150,
          Math.max(10, readDeadline - now),
        );
        await observer.waitForUpdate(waitBudget);
      }
    } finally {
      observer?.close();
      await dismissOverlays(this.#page).catch(() => {});
    }
  }
}

const MAX_QUOTA_NET_CANDIDATES = 12;
const MAX_QUOTA_NET_BODY_READS = 12;
const MAX_QUOTA_NET_CONCURRENT_FETCHES = 4;
const QUOTA_NET_BODY_TIMEOUT_MS = 2_000;
const QUOTA_DOM_AFTER_NET_GRACE_MS = 800;
const QUOTA_NET_AFTER_DOM_GRACE_MS = 700;

/**
 * Passive, page-scoped short-lived CDP Network observer for one `readQuota` call.
 *
 * Lifecycle & safety guarantees:
 * - Prepared before clicking the menu entry, but stays disarmed until `arm()`
 *   is called right before clicking the Settings menu item (earlier requests
 *   are recorded as rejected and never retroactively admitted or read).
 * - Discards any redirect chain (`redirectResponse` or duplicate `requestId`)
 *   and re-validates the final `responseReceived` URL against the strict Muse
 *   allowlist and original request target before ever reading a response body.
 * - Enforces a cumulative lifetime budget (`MAX_QUOTA_NET_CANDIDATES = 12`,
 *   `MAX_QUOTA_NET_BODY_READS = 12`, never refunded on completion/removal) and
 *   bounded concurrency (`MAX_QUOTA_NET_CONCURRENT_FETCHES = 4`).
 * - Holds the first valid network reading as provisional until all already-known
 *   candidates and body fetches have settled so response arrival order cannot
 *   hide a conflict.
 * - Unsubscribes strictly its own listeners and clears wait timers on `close()`
 *   without calling `Network.disable` (preserving shared-session CDP users).
 */
async function startQuotaNetworkObserver(page, { deadline }) {
  const noop = {
    enabled: false,
    arm: () => {},
    getProvisionalResult: () => undefined,
    getSettledResult: () => undefined,
    hasPendingWork: () => false,
    waitForUpdate: (ms) => delay(ms),
    close: () => {},
  };
  if (!page || page.closed || typeof page.on !== "function" || typeof page.send !== "function") {
    return noop;
  }

  const remaining = deadline - Date.now();
  if (remaining <= 200) return noop;

  try {
    await page.send(
      "Network.enable",
      {
        maxResourceBufferSize: MAX_SUBSCRIPTION_BODY_BYTES,
        maxTotalBufferSize: MAX_SUBSCRIPTION_BODY_BYTES * 4,
      },
      { timeoutMs: Math.min(3_000, remaining) },
    );
  } catch {
    return noop;
  }

  if (page.closed) return noop;

  let armed = false;
  let closed = false;
  let conflict = false;
  let result;
  let acceptedCandidates = 0;
  let bodyReadsStarted = 0;
  let activeFetches = 0;
  const candidates = new Map();
  const rejectedIds = new Set();
  const pendingBodyQueue = [];
  const waiters = new Set();
  const unsubs = [];

  const notifyUpdate = () => {
    for (const wake of [...waiters]) wake();
  };

  const waitForUpdate = (maxMs) => {
    if (closed || maxMs <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      let timer;
      const done = () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        waiters.delete(done);
        resolve();
      };
      waiters.add(done);
      timer = setTimeout(done, maxMs);
    });
  };

  const abortPending = () => {
    candidates.clear();
    pendingBodyQueue.length = 0;
  };

  const close = () => {
    if (closed) return;
    closed = true;
    abortPending();
    for (const off of unsubs.splice(0)) {
      try {
        off();
      } catch {
        /* ignore */
      }
    }
    notifyUpdate();
  };

  const drainBodyQueue = () => {
    while (
      !closed &&
      !conflict &&
      !page.closed &&
      activeFetches < MAX_QUOTA_NET_CONCURRENT_FETCHES &&
      bodyReadsStarted < MAX_QUOTA_NET_BODY_READS &&
      pendingBodyQueue.length > 0
    ) {
      const left = deadline - Date.now();
      if (left <= 50) {
        pendingBodyQueue.length = 0;
        notifyUpdate();
        return;
      }
      const requestId = pendingBodyQueue.shift();
      if (!requestId || rejectedIds.has(requestId)) continue;
      bodyReadsStarted += 1;
      activeFetches += 1;

      void (async () => {
        try {
          const bodyReply = await page.send(
            "Network.getResponseBody",
            { requestId },
            { timeoutMs: Math.min(QUOTA_NET_BODY_TIMEOUT_MS, Math.max(200, left)) },
          );
          if (closed || conflict) return;
          if (!bodyReply || typeof bodyReply.body !== "string") return;

          let text;
          if (bodyReply.base64Encoded === true) {
            const decoded = Buffer.from(bodyReply.body, "base64");
            if (decoded.length > MAX_SUBSCRIPTION_BODY_BYTES) return;
            text = decoded.toString("utf8");
          } else {
            if (Buffer.byteLength(bodyReply.body, "utf8") > MAX_SUBSCRIPTION_BODY_BYTES) return;
            text = bodyReply.body;
          }

          const parsed = parseQuotaFromSubscriptionPayload(text, { nowMs: Date.now() });
          if (closed || conflict) return;
          if (parsed.conflict === true) {
            conflict = true;
            result = undefined;
            abortPending();
            return;
          }
          if (parsed.found !== true) return;
          if (result === undefined) {
            result = parsed;
          } else if (
            result.usedPct !== parsed.usedPct ||
            result.resetAt !== parsed.resetAt ||
            (result.extraUsedPct !== undefined &&
              parsed.extraUsedPct !== undefined &&
              result.extraUsedPct !== parsed.extraUsedPct)
          ) {
            conflict = true;
            result = undefined;
            abortPending();
          } else {
            result = {
              ...result,
              plan: result.plan ?? parsed.plan,
              reset: result.reset ?? parsed.reset,
              extraUsedPct:
                result.extraUsedPct !== undefined ? result.extraUsedPct : parsed.extraUsedPct,
              extraLeft: result.extraLeft ?? parsed.extraLeft,
            };
          }
        } catch {
          /* best-effort network observation; DOM remains fallback */
        } finally {
          activeFetches = Math.max(0, activeFetches - 1);
          drainBodyQueue();
          notifyUpdate();
        }
      })();
    }

    if (bodyReadsStarted >= MAX_QUOTA_NET_BODY_READS && pendingBodyQueue.length > 0) {
      pendingBodyQueue.length = 0;
      notifyUpdate();
    }
  };

  try {
    unsubs.push(
      page.on("Network.requestWillBeSent", (params) => {
        if (closed || conflict) return;
        const requestId = typeof params?.requestId === "string" ? params.requestId : "";
        if (!requestId) return;

        // Disarmed (menu-open stage): mark requestId rejected so it can never
        // be retroactively admitted or read after `arm()`.
        if (!armed) {
          rejectedIds.add(requestId);
          return;
        }

        // Discard redirect chains and duplicate requestIds unconditionally.
        if (
          (params?.redirectResponse !== undefined && params?.redirectResponse !== null) ||
          candidates.has(requestId) ||
          rejectedIds.has(requestId)
        ) {
          const had = candidates.delete(requestId);
          rejectedIds.add(requestId);
          if (had) notifyUpdate();
          return;
        }

        // Cumulative lifetime budget per `readQuota` call (never refunded).
        if (acceptedCandidates >= MAX_QUOTA_NET_CANDIDATES || bodyReadsStarted >= MAX_QUOTA_NET_BODY_READS) {
          rejectedIds.add(requestId);
          return;
        }

        const req = params?.request;
        if (!isQuotaCandidateRequest({ method: req?.method, url: req?.url })) {
          rejectedIds.add(requestId);
          return;
        }

        const targetKey = quotaCandidateTargetKey(req?.url);
        if (!targetKey) {
          rejectedIds.add(requestId);
          return;
        }

        acceptedCandidates += 1;
        candidates.set(requestId, { responseAccepted: false, targetKey });
      }),
    );

    unsubs.push(
      page.on("Network.responseReceived", (params) => {
        if (closed || conflict) return;
        const requestId = typeof params?.requestId === "string" ? params.requestId : "";
        if (!requestId || rejectedIds.has(requestId)) return;
        const entry = candidates.get(requestId);
        if (!entry) return;

        // Duplicate responseReceived for the same requestId is treated as anomalous.
        if (entry.responseAccepted === true) {
          candidates.delete(requestId);
          rejectedIds.add(requestId);
          notifyUpdate();
          return;
        }

        const res = params?.response;
        const responseTarget = isQuotaCandidateUrl(res?.url) ? quotaCandidateTargetKey(res?.url) : undefined;
        if (
          !responseTarget ||
          responseTarget !== entry.targetKey ||
          !isQuotaCandidateResponse({
            url: res?.url,
            status: res?.status,
            mimeType: res?.mimeType,
            headers: res?.headers,
            encodedDataLength: res?.encodedDataLength,
          })
        ) {
          candidates.delete(requestId);
          rejectedIds.add(requestId);
          notifyUpdate();
          return;
        }
        entry.responseAccepted = true;
      }),
    );

    unsubs.push(
      page.on("Network.loadingFailed", (params) => {
        const requestId = typeof params?.requestId === "string" ? params.requestId : "";
        if (!requestId) return;
        const had = candidates.delete(requestId);
        rejectedIds.add(requestId);
        if (had) notifyUpdate();
      }),
    );

    unsubs.push(
      page.on("Network.loadingFinished", (params) => {
        if (closed || conflict) return;
        const requestId = typeof params?.requestId === "string" ? params.requestId : "";
        if (!requestId || rejectedIds.has(requestId)) return;
        const entry = candidates.get(requestId);
        if (!entry) return;
        candidates.delete(requestId);
        if (entry.responseAccepted !== true) {
          rejectedIds.add(requestId);
          notifyUpdate();
          return;
        }
        const encoded = params?.encodedDataLength;
        if (typeof encoded === "number" && Number.isFinite(encoded) && encoded > MAX_SUBSCRIPTION_BODY_BYTES) {
          rejectedIds.add(requestId);
          notifyUpdate();
          return;
        }
        if (deadline - Date.now() <= 50 || page.closed) {
          rejectedIds.add(requestId);
          notifyUpdate();
          return;
        }
        if (bodyReadsStarted + pendingBodyQueue.length >= MAX_QUOTA_NET_BODY_READS) {
          rejectedIds.add(requestId);
          notifyUpdate();
          return;
        }

        pendingBodyQueue.push(requestId);
        drainBodyQueue();
      }),
    );
  } catch {
    close();
    return noop;
  }

  const hasPendingWork = () =>
    !closed && !conflict && (candidates.size > 0 || activeFetches > 0 || pendingBodyQueue.length > 0);

  return {
    enabled: true,
    arm: () => {
      if (!closed) armed = true;
    },
    getProvisionalResult: () => (closed || conflict ? undefined : result),
    getSettledResult: () => (!closed && !conflict && result !== undefined && !hasPendingWork() ? result : undefined),
    hasPendingWork,
    waitForUpdate,
    close,
  };
}

/** Close menus/dialogs a failed quota read may have left open. */
async function dismissOverlays(page) {
  for (let round = 0; round < 2; round += 1) {
    for (const type of ["keyDown", "keyUp"]) {
      await page.send("Input.dispatchKeyEvent", {
        type,
        key: "Escape",
        code: "Escape",
        windowsVirtualKeyCode: 27,
        nativeVirtualKeyCode: 27,
      });
    }
    await delay(120);
  }
}

/**
 * One-line rendering of a readiness diagnostic, safe to log and to store.
 *
 * Metadata only — path, state, wait and the reload outcome. Page text is
 * never part of it: a diagnostic that quotes the conversation would leak
 * user content into logs and task records for no diagnostic gain.
 */
export function formatReadyDiagnostic(diagnostic) {
  if (diagnostic === undefined || diagnostic === null) return undefined;
  return (
    `path=${diagnostic.path || "?"} state=${diagnostic.state || "unknown"} ` +
    `waitedMs=${Math.max(0, Math.round(diagnostic.waitedMs ?? 0))} reloaded=${diagnostic.reloaded === true} ` +
    `stuck=${diagnostic.pageStuck === true}`
  );
}

/** Human-readable reason for a shell state that is not `ready`. */
export function describeReadyState(state) {
  switch (state) {
    case "loading":
      return "页面还在加载。";
    case "no-composer":
      return "页面没有渲染聊天输入框。";
    case "hydrating":
      return "页面还在初始化（hydrating）。";
    case "connecting":
      return "页面显示正在连接上游（Connecting...）。";
    case "input-disabled":
      return "聊天输入框处于禁用状态。";
    case "signed-out":
      return "页面显示登录入口，这个账号的会话已失效（证书由浏览器持有，请重新登录）。";
    default:
      return `页面没有进入就绪状态（${state}）。`;
  }
}

// Muse can report a finished tool error as an ordinary assistant message.
// Ignore hypothetical errors and active retries; the caller also checks the
// turn, output attachments, streaming state and a second unchanged sample.
function mediaReplyFailure(text) {
  if (!text) return undefined;
  const retrying = /(?:正在|我会|我将|现在|我再)(?:自动|重新|再)?(?:重试|尝试|生成|试一次)|(?:retrying|trying again|will retry|trying another|regenerating)\b/i;
  const statements = text.split(/[。！？!?\n]+|(?<=\.)\s+/).map(line => line.trim()).filter(line =>
    line && !/如果|假如|若是|若.{0,12}失败|\b(?:if|in case|might|may fail)\b/i.test(line));
  if (retrying.test(statements.at(-1) ?? "") ||
      statements.some(line => /现已成功|重试成功|已成功生成|retry succeeded|successfully generated/i.test(line))) return undefined;
  const signals = [
    /(?:生成|渲染|导出|处理|提交|请求|任务|工具|服务|后台|模型|接口).{0,16}(?:失败|报错|出错|超时|不可用|暂不可用|未能完成|被拒绝)/,
    /(?:无法|未能|没能|不能|没法)(?:为你|帮你|继续|正常|成功)?(?:生成|完成|处理|制作|出图|渲染)|(?:没能|没有|没|未)(?:生出|生成出|生成成功|生成任何|生成图片|生成视频|出图)/,
    /(?:出了点问题|出错了|发生(?:了)?错误|服务器错误|内部错误|服务异常|返回.{0,6}错误|未能出片|没有生成结果|没有生成成功)|(?:图片|视频|成片|这次|这次的图).{0,8}(?:没(?:有)?(?:成功)?(?:生成|出来|出片)|没做出来)/,
    /(?:请先上传|需要你(?:先)?(?:上传|提供)).{0,12}(?:参考图|首帧|素材|图片|视频)/,
    /\b(?:generation|render(?:ing)?|request|backend|tool|service|job|export|model)\b.{0,40}\b(?:failed|timed out|unavailable|error|rejected)\b/i,
    /\b(?:failed to|could not|couldn['’]t|cannot|unable to|can['’]t)\s+(?:generate|create|render|complete|produce|process)/i,
    /\b(?:something went wrong|internal server error|an error occurred|error (?:while )?(?:generating|rendering)|generation is not available)\b/i,
  ];
  const generic = statements.find(line => !retrying.test(line) && signals.some(rx => rx.test(line)));
  const region = statements.find(line => /region|country|location|地区|国家|区域|所在地/i.test(line) &&
    looksLikeRegionRefusal(line));
  const policy = statements.find(line => looksLikeContentRefusal(line) &&
    (!generic || /polic(?:y|ies)|guideline|政策|违规|准则|规范/i.test(line)));
  if (!region && !policy && !generic) return undefined;
  const code = region ? "REGION_UNAVAILABLE" : policy ? "CONTENT_REFUSED" : "GENERATION_FAILED";
  const reason = region ? "Muse 提示当前地区不支持此请求" : policy ? "Muse 拒绝了本次请求" : "Muse 报告本次生成未完成";
  const detail = text.length <= 600 ? text : (region || policy || generic).trim().slice(0, 600);
  return new MuseFailure(reason + "：" + detail, {
    code, kind: FAILURE.INVALID, stage: "media", diagnosticTail: detail,
  });
}

// A revision was sent at the verified tip. Earlier DOM rows may unmount
// afterwards. Use the adjacent parent and child IDs when that shifts the tip.
function revisionTip(users, revision, beforeIds) {
  const position = users.length - 1;
  const child = users[position];
  if (!child || position > revision.turn || beforeIds.has(child.id)) return undefined;
  if (position < revision.turn && (!revision.messageId || !child.id)) return undefined;
  if (revision.messageId && (users[position - 1]?.id !== revision.messageId ||
      users.filter(row => row.id === revision.messageId).length !== 1)) return undefined;
  if (child.id && users.filter(row => row.id === child.id).length !== 1) return undefined;
  return child;
}

/** Detect evidence this round reached upstream, or `undefined`. */
function deliveryEvidence(baseline, current) {
  if (baseline.stop === false && current.stop === true) return "stop-visible";
  if (current.agents.length > baseline.agents.length) return "new-agent-bubble";
  const lastBaseline = baseline.agents.at(-1)?.text ?? "";
  const lastCurrent = current.agents.at(-1)?.text ?? "";
  if (lastCurrent !== lastBaseline && lastCurrent !== "") return "agent-text-changed";
  if (current.attachments.length > baseline.attachments.length) return "new-attachment";
  if (current.users.length > baseline.users.length) return "user-bubble";
  return undefined;
}

/** What the composer still holds, for the "尚未确认送达" diagnostic. */
function residueOf(snapshot) {
  const parts = [];
  if (snapshot.composer.attachments > 0) parts.push(`${snapshot.composer.attachments} 个附件`);
  if (snapshot.composer.text.length > 0) parts.push(`${snapshot.composer.text.length} 字提示词`);
  return parts.join("、");
}

/** Select a whole image gallery, or the latest playable video, in this user turn. */
function pickCandidates(snapshot, { kind, baselineSources, userIndex }) {
  const candidates = [];
  const seen = new Set();
  for (const entry of snapshot.attachments) {
    if (entry.inUser || (userIndex !== undefined && entry.userIndex !== userIndex)) continue;
    const video = entry.video || (isVideoFile(entry.image || "") ? entry.image : "");
    if (kind === "image" && (video || entry.hasVideo || entry.hasVideoCard || entry.videoLoading || entry.testId.includes("video"))) continue;
    const source = kind === "video" ? video : entry.image;
    if (!source && (kind === "video" || !entry.testId.includes("image"))) continue;
    if (source && (seen.has(source) || baselineSources.has(source))) continue;
    seen.add(source);
    candidates.push({ ...entry, source, size: `${entry.width}×${entry.height}` });
  }
  return kind === "video" ? candidates.slice(-1) : candidates;
}

/** Keep completed members across preview swaps and transiently incomplete reloads. */
class ImageResults {
  slots = [];
  stable = 0;

  resetStability() { this.stable = 0; }

  observe(candidates) {
    // The old gallery may briefly disappear or render only a subset after
    // reloading. Never let a shorter, incomplete snapshot erase saved slots.
    const previous = this.slots;
    if (candidates.length < previous.length) {
      this.resetStability();
      return false;
    }
    const same = candidates.length === previous.length &&
      candidates.every((c, i) => c.source === previous[i].source && c.size === previous[i].size &&
        c.replyId === previous[i].replyId);
    this.stable = same ? this.stable + 1 : 1;
    if (same) return true;
    const bySource = new Map(previous.map(slot => [slot.source, slot]));
    const byId = new Map();
    for (const slot of previous) {
      if (slot.attachmentId) byId.set(slot.attachmentId, byId.has(slot.attachmentId) ? null : slot);
    }
    const sources = new Set(candidates.map(c => c.source));
    this.slots = candidates.map((candidate, i) => {
      const old = bySource.get(candidate.source);
      const id = candidate.attachmentId;
      // Some galleries share one ID for all children. Only unique IDs
      // identify a picture. A changed URL must always be read again.
      const identified = byId.get(id) && candidates.filter(c => c.attachmentId === id).length === 1
        ? byId.get(id) : undefined;
      const prior = old || identified;
      const slot = previous[i];
      const samePosition = previous.length === candidates.length && !sources.has(slot.source) &&
        !slot.attachmentId && !id;
      const media = prior?.media ?? (samePosition ? slot.media : undefined);
      const keepRead = Boolean(old?.read && old.size === candidate.size);
      const needsViewerRetry = Boolean(keepRead && old?.needsViewerRetry && media?.previewOnly);
      return { ...candidate, media, read: keepRead, needsViewerRetry };
    });
    return true;
  }

  get available() { return this.slots.some(slot => slot.media); }
  owners(attempts) {
    // Temporary previews can move when the original loads. A failed download,
    // however, must stay tied to its original reply even during the first read.
    return [...new Set(this.slots.filter(slot => slot.replyId && !slot.media?.previewOnly &&
      (!attempts || slot.media || attempts.has(slot.source)))
      .map(slot => slot.replyId))];
  }
  get hasPreview() { return this.slots.some(slot => slot.media?.previewOnly); }
  has(candidate) { return this.slots.some(slot => slot.source === candidate.source && slot.read); }
  previewForViewerRetry(candidate) {
    return this.slots.find(slot => slot.source === candidate.source && slot.read && slot.needsViewerRetry && slot.media?.previewOnly);
  }
  markPreviewsForViewerRetry() {
    for (const slot of this.slots) {
      if (slot.read && slot.media?.previewOnly) slot.needsViewerRetry = true;
    }
  }
  exclude(candidate) { this.slots = this.slots.filter(slot => slot.source !== candidate.source); }

  save(candidate, media) {
    const slot = this.slots.find(row => row.source === candidate.source);
    if (!slot) return;
    slot.read = true;
    slot.needsViewerRetry = false;
    if (!slot.media || slot.media.previewOnly || !media.previewOnly) slot.media = media;
  }

  ready(attempts) {
    return this.available && this.stable >= 3 &&
      this.slots.every(slot => (slot.read && !slot.needsViewerRetry) || attempts.get(slot.source) >= MAX_FETCH_ATTEMPTS);
  }

  result(confirmed = false) {
    const outputs = this.slots.map(slot => slot.media ?? { error: "未能取回此图，可从原对话补取。" });
    const first = outputs.find(item => item.bytes && !item.previewOnly) ?? outputs.find(item => item.bytes);
    // Persist the owners of failed slots as well. A sibling branch can share
    // every successful picture and differ only in the one we need to recover.
    // Do this on return, when transient previews have had time to resolve.
    const replyIds = this.owners();
    return { ...first, outputs, incomplete: !confirmed, ...(replyIds.length ? { replyIds } : {}) };
  }
}

/**
 * Whether an attachment's reported size has settled.
 *
 * Muse paints an attachment twice: the node appears holding a small placeholder, then the original replaces it. "Settled" means
 * this poll reports the same non-zero size the previous poll recorded for that source.
 *
 * The check is deliberately not "is it large" — a 320 reference image is a legitimate result. What distinguishes a placeholder
 * is that its size *changes*.
 *
 * A zero or unparseable size is not a measurement: the image has not decoded, so nothing can be concluded and the caller must
 * keep waiting. Returning false there is what stops an undecoded node from being fetched on sight.
 *
 * Exported so the tests can exercise this rather than a copy of it. A predicate that lives only inside a loop body can only be
 * tested by reading the source text, and a test that reads source text passes when the condition is broken.
 */
export function isSizeSettled(size, previousSize) {
  const match = /^(\d+)×(\d+)$/.exec(typeof size === "string" ? size : "");
  if (match === null) return false;
  if (Number(match[1]) <= 0 || Number(match[2]) <= 0) return false;
  return size === previousSize;
}

/**
 * Whether the composer holds everything that was sent to it.
 *
 * Compared on length, head and tail, because each catches a different loss: length catches truncation, the head catches a
 * wholesale replacement, and the tail catches the case that actually happened — the opening intact, the delivery spec at the end
 * gone.
 *
 * Whitespace is normalised on both sides: the page collapses runs of it, and that must not read as a difference.
 *
 * Exported for the same reason as `isSizeSettled`.
 */
export function isPromptComplete(expected, held) {
  const normalise = (text) => String(text ?? "").replace(/\s+/g, " ").trim();
  const wanted = normalise(expected);
  const got = normalise(held);
  if (wanted.length === 0) return got.length === 0;
  return wanted.length === got.length && got.startsWith(wanted.slice(0, 40)) && got.endsWith(wanted.slice(-40));
}

/**
 * Decode the pixel dimensions of an image from its bytes.
 *
 * Needed because the page lies about readiness: an attachment reports 498×498 while Muse is still painting, and replaces it with
 * 1600×1600 about a second later. The only trustworthy measurement is of the bytes themselves.
 *
 * Covers the formats Muse returns — WebP (lossy, lossless, extended), PNG, JPEG. Returns undefined for anything else, which is
 * treated as "cannot judge" rather than "too small".
 *
 * Exported for tests.
 */
export function imagePixelSize(bytes) {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? []);
  if (buffer.length < 30) return undefined;

  // PNG: IHDR is the first chunk.
  if (buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  }

  // WebP: RIFF container, variant in the first chunk header.
  if (buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP") {
    const chunk = buffer.toString("ascii", 12, 16);
    if (chunk === "VP8 ") return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff };
    if (chunk === "VP8L") {
      const bits = buffer.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    if (chunk === "VP8X") return { width: buffer.readUIntLE(24, 3) + 1, height: buffer.readUIntLE(27, 3) + 1 };
    return undefined;
  }

  // JPEG: walk to a start-of-frame marker.
  if (buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset < buffer.length - 9) {
      if (buffer[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      const marker = buffer[offset + 1];
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { width: buffer.readUInt16BE(offset + 7), height: buffer.readUInt16BE(offset + 5) };
      }
      offset += 2 + buffer.readUInt16BE(offset + 2);
    }
  }

  return undefined;
}

/**
 * Whether a fetched image is still an intermediate render.
 *
 * Muse paints a preview, clears its own "generating" signal, then swaps in the finished image about a second later. Measured on a
 * live generation: node at 15.8 s, Stop control cleared at 16.2 s, `<img>` at 17.1 s holding 498×498, finished 1600×1600 after.
 * Every page-side signal therefore says "done" while a small render is on screen, which is why both earlier gates failed.
 *
 * Two conditions, because either alone misfires:
 *
 *   1. An absolute floor. Muse's finished images observed so far are 1080 and 1600; its preview renders are 220 and 498. Anything
 *      below 600 cannot be a finished Muse image. This is what catches the 498 case, where the page and the bytes agree.
 *   2. Disagreement with the page. If the element claims 1600 and the bytes decode to 700, the image is being replaced. This covers
 *      a future Muse that returns larger previews than 600 without ever being a finished render.
 *
 * A small result the user actually asked for is not lost: it will also be small at the page level, so an image under the floor is
 * only rejected while the element makes no larger claim... which is not distinguishable. So the floor accepts one exception: a
 * video poster or a deliberately small render is delivered once the deadline is near, handled by the caller's attempt limit
 * rather than here.
 *
 * Returns false when the bytes cannot be decoded: an unrecognised format must not cause an endless retry.
 */
export function isIntermediateImage(bytes, reportedWidth) {
  const size = imagePixelSize(bytes);
  if (size === undefined) return false;

  /** Below this, no finished Muse image has ever been observed. */
  const FINISHED_FLOOR = 600;
  const smaller = Math.min(size.width, size.height);

  if (smaller < FINISHED_FLOOR) return true;

  const reported = Number(reportedWidth ?? 0);
  if (!Number.isFinite(reported) || reported <= 0) return false;

  // The page claiming a much larger render than the bytes hold means the replacement has not happened yet.
  return size.width < reported * 0.5;
}

function isVideoFile(source) {
  return /\.(mp4|webm|mov)(\?|#|$)/i.test(source);
}

/** Map an in-page media fetch error to a safe short code (never exposing URLs or bodies). */
function classifyFetchError(raw) {
  const text = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (text === "no-src") return "no-src";
  if (text === "deadline") return "deadline";
  if (/^http-4\d\d$/.test(text)) return "http-4xx";
  if (/^http-5\d\d$/.test(text)) return "http-5xx";
  if (/^http-\d+$/.test(text)) return "http-error";
  return "fetch-error";
}

/** Classify fetched bytes. */
function mediaKindOf(mime, source) {
  const type = (mime || "").split(";")[0].trim().toLowerCase();
  if (type.startsWith("video/")) return "video";
  if (type.startsWith("image/")) return "image";
  if (type && type !== "application/octet-stream" && type !== "binary/octet-stream") return "unsupported";
  return isVideoFile(source) ? "video" : "image";
}

/** The one line of page text that mentions quota or a limit. */
function quotaLine(text) {
  if (typeof text !== "string") return undefined;
  const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
  for (const line of lines.reverse()) {
    if (looksLikeQuotaText(line) && line.length <= 300) return line;
  }
  return undefined;
}

/**
 * Parse Muse's usage panel.
 *
 * Ported from the reference implementation, which already handled the English,
 * traditional and simplified Chinese spellings: the panel prints a plan line, a
 * "Weekly limit resets on <date>" line, and a "<n>% used" line, followed by an
 * "Additional tokens" block. Only the section between "Usage" and "Language" is
 * considered, so account/profile text above it cannot be mistaken for usage.
 */
export {
  pageSessionCheck,
  pageQuotaSteps,
  META_ACCOUNTS_HOME_URL,
  parseQuota,
  parseQuotaFromSubscriptionPayload,
  normalizeResetTimestamp,
  mergeQuotaReadings,
  readMetaAccountIdentity,
};
