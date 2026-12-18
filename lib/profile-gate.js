/**
 * Muse profile-completion ("Add your full name" / 「添加你的全名」) modal handler.
 *
 * Security & privacy invariants:
 * - Only operates on a unique, visible, active ordinary full-name modal for the
 *   current operation's Muse account (works in headless background browsers).
 * - Never traverses accounts proactively.
 * - Escalates immediately to manual handling whenever the modal asks for legal
 *   or real-name verification, government IDs, declarations/consents, checkboxes,
 *   verification codes, or unexpected/ambiguous/prefilled fields.
 * - Locates First Name and Last Name inputs strictly by explicit labels (order-
 *   independent, including reversed Chinese/English field orders).
 * - Never persists, logs, or returns any generated random name.
 * - Coalesces concurrent requests per account and persists a minimal, name-free
 *   submission state BEFORE clicking Continue once so repeated renders, polling,
 *   slow dismissal, timeouts, or restarts can never double-submit.
 */

import { randomInt, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export const PROFILE_GATE_PRE_SEND_MESSAGE =
  "Muse 需要补全个人资料。本次未发送，请打开对应账号处理后重新提交。";

export const PROFILE_GATE_POST_SEND_MESSAGE =
  "原任务已保留，请勿重新生成。请在原账号处理 Muse 提示，然后回到生成记录找回成品。";

export const PROFILE_GATE_RESCAN_MESSAGE =
  "原任务已保留，请勿重新生成。请在原账号处理 Muse 提示，然后回到生成记录使用「补取本轮图片」。";

const FIRST_NAMES = [
  "Alex", "Avery", "Blake", "Casey", "Chris", "Dana", "Devon", "Drew",
  "Eden", "Ellis", "Emery", "Finley", "Harper", "Hayden", "Jamie", "Jordan",
  "Kai", "Kendall", "Lane", "Logan", "Morgan", "Noah", "Parker", "Quinn",
  "Reese", "Riley", "River", "Robin", "Rowan", "Sage", "Sam", "Skyler",
  "Sydney", "Taylor", "Toby", "Val",
];

const LAST_NAMES = [
  "Adams", "Baker", "Bennett", "Brooks", "Carter", "Clark", "Collins", "Cooper",
  "Davis", "Edwards", "Ellis", "Evans", "Fisher", "Foster", "Gray", "Green",
  "Hall", "Harris", "Hayes", "Hill", "Howard", "Hughes", "James", "Jenkins",
  "Kelly", "King", "Lewis", "Long", "Martin", "Miller", "Moore", "Morgan",
  "Morris", "Murphy", "Nelson", "Parker", "Perry", "Phillips", "Powell", "Price",
  "Reed", "Ross", "Russell", "Scott", "Shaw", "Stewart", "Taylor", "Thomas",
  "Turner", "Walker", "Ward", "Watson", "White", "Wood", "Wright", "Young",
];

/** Generate one local random First/Last name pair. Never log or persist the result. */
export function generateRandomName() {
  const firstName = FIRST_NAMES[randomInt(0, FIRST_NAMES.length)];
  const lastName = LAST_NAMES[randomInt(0, LAST_NAMES.length)];
  return { firstName, lastName };
}

/**
 * Minimal, name-free durable ledger preventing double submission across polling,
 * re-renders, slow modal dismissal, timeouts, and process restarts.
 *
 * Stores ONLY `{ state: "pending" | "submitted" | "unknown", at, accountId, scopeKey }`.
 * NEVER stores any generated name, raw email, phone number, or form contents.
 */
export class ProfileGateLedger {
  #file;
  #entries = new Map();

  constructor(rootDir) {
    this.#file = join(rootDir, "profile-gate.json");
    this.#load();
  }

  #load() {
    if (!existsSync(this.#file)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.#file, "utf8"));
      if (parsed && typeof parsed.entries === "object" && parsed.entries !== null) {
        for (const [key, row] of Object.entries(parsed.entries)) {
          if (!row || typeof row !== "object") continue;
          if (!["pending", "submitted", "unknown"].includes(row.state)) continue;
          this.#entries.set(key, {
            state: row.state,
            at: Number.isFinite(row.at) ? row.at : 0,
            accountId: typeof row.accountId === "string" ? row.accountId : "",
            scopeKey: typeof row.scopeKey === "string" ? row.scopeKey : "",
          });
        }
      }
    } catch {
      /* corrupt ledger is ignored cleanly */
    }
  }

  #save() {
    mkdirSync(dirname(this.#file), { recursive: true });
    const payload = JSON.stringify(
      {
        version: 1,
        entries: Object.fromEntries(this.#entries),
      },
      null,
      2,
    );
    const tmp = `${this.#file}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, payload, { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, this.#file);
  }

  key(accountId, identityFingerprint) {
    const scope = typeof identityFingerprint === "string" && identityFingerprint.trim() !== ""
      ? identityFingerprint.trim()
      : "slot";
    return `${accountId}|${scope}`;
  }

  get(accountId, identityFingerprint) {
    // Old versions could have left a pending write against the slot alone.
    return this.#entries.get(this.key(accountId, identityFingerprint)) ??
      this.#entries.get(this.key(accountId)) ??
      (identityFingerprint && [...this.#entries.values()].find(row => row.scopeKey === identityFingerprint));
  }

  cancelPending(accountId, fingerprint) {
    const key = this.key(accountId, fingerprint);
    if (this.#entries.get(key)?.state !== "pending") return;
    this.#entries.delete(key);
    this.#save();
  }

  record(accountId, identityFingerprint, state) {
    if (!["pending", "submitted", "unknown"].includes(state)) return;
    const scopeKey = typeof identityFingerprint === "string" && identityFingerprint.trim() !== ""
      ? identityFingerprint.trim()
      : "slot";
    const key = `${accountId}|${scopeKey}`;
    this.#entries.set(key, {
      state,
      at: Date.now(),
      accountId,
      scopeKey,
    });
    this.#save();
  }
}

/**
 * Page-side inspector for Muse's ordinary full-name completion modal.
 * Self-contained for CDP serialization (no references to outer module helpers).
 * Never returns any user-typed values or names — only classification metadata.
 */
export function pageInspectProfileGate(action = "inspect", token, firstName, lastName) {
  const hidden = new WeakMap();
  const inactive = (node) => {
    if (!node || node === document.body) return false;
    if (!hidden.has(node)) {
      const style = getComputedStyle(node);
      hidden.set(
        node,
        node.matches('[hidden],[inert],[aria-hidden="true"]') ||
          style.display === "none" ||
          style.visibility === "hidden" ||
          style.visibility === "collapse" ||
          style.contentVisibility === "hidden" ||
          Number(style.opacity) === 0 ||
          inactive(node.parentElement),
      );
    }
    return hidden.get(node);
  };

  const url = new URL(location.href);
  if (url.origin !== "https://muse.ai" || url.username || url.password ||
      !/^\/(?:thread(?:\/[\w-]+)?\/?)?$/.test(url.pathname)) {
    return { found: false, reason: "wrong-page" };
  }

  const titleRx =
    /(?:添加你的全名|添加全名|填写你的全名|补全你的全名|补全你的姓名|完善你的全名|完善你的姓名|输入你的全名|请填写你的姓名|add\s+your\s+full\s+name|enter\s+your\s+full\s+name|complete\s+your\s+full\s+name|provide\s+your\s+full\s+name|what(?:'|’)?s\s+your\s+full\s+name)/i;
  const settingsRx =
    /^(?:设置|偏好设置|账号设置|编辑个人资料|个人资料设置|个人资料|账户中心|settings|account\s+settings|edit\s+profile|profile\s+settings|usage|用量|额度)$/i;
  const manualEscalationRx =
    /(?:身份证|护照|驾照|驾驶证|有效证件|政府证件|证件号|证件照片|法定姓名|法定真实姓名|真实姓名|实名认证|实名核验|身份核验|身份验证|身份认证|核验身份|声明|本人承诺|授权|同意.*(?:协议|条款|声明)|验证码|legal\s+name|real\s+name|government[\s-]*id|national[\s-]*id|passport|driver'?s?\s+licen[sc]e|identity\s+verification|verify\s+your\s+identity|declaration|authoriz(?:e|ation)|consent\s+to|i\s+agree|verification\s+code|one[\s-]*time\s+code)/i;

  const dialogs = [];
  const active = [...document.querySelectorAll('[role="dialog"],[role="alertdialog"],dialog[open],[aria-modal="true"]')]
    .filter(el => el.dataset.state !== "closed" && !inactive(el) && el.getClientRects().length);
  for (const dialog of active) {
    if (dialog.matches('[data-hatch-media-lightbox="true"],[role="alertdialog"]')) continue;
    if (dialog.closest("[data-message-item]")) continue;
    const headings = [...dialog.querySelectorAll('h1,h2,h3,h4,[role="heading"]')]
      .filter((el) => !inactive(el))
      .map((el) => (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim())
      .filter(Boolean);
    const ariaTitle = (dialog.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim();
    const allTitles = ariaTitle ? [...headings, ariaTitle] : headings;
    if (allTitles.some((t) => settingsRx.test(t))) continue;
    if (!allTitles.some((t) => titleRx.test(t))) continue;
    dialogs.push(dialog);
  }

  if (dialogs.length === 0) return { found: false };
  if (active.length !== 1) return { found: true, kind: "manual-required", reason: "multiple-dialogs" };

  const dialog = dialogs[0];
  const dialogText = (dialog.innerText || dialog.textContent || "").replace(/\s+/g, " ").trim();
  if (manualEscalationRx.test(dialogText + " " + (dialog.getAttribute("aria-label") || "")) ||
      dialog.querySelector('[role="checkbox"],[role="switch"]')) {
    return { found: true, kind: "manual-required", reason: "verification-or-consent" };
  }

  const allInputs = [...dialog.querySelectorAll("input,textarea,select")].filter(
    (el) => !inactive(el) && el.getClientRects().length > 0,
  );
  const visibleTextInputs = [];
  for (const el of allInputs) {
    if (el.tagName !== "INPUT") {
      return { found: true, kind: "manual-required", reason: "unexpected-fields" };
    }
    const type = (el.getAttribute("type") || "text").toLowerCase();
    if (type === "hidden") continue;
    if (type !== "text" && type !== "" && type !== "name") {
      return { found: true, kind: "manual-required", reason: "unexpected-field-type" };
    }
    visibleTextInputs.push(el);
  }

  if (visibleTextInputs.length !== 2) {
    return { found: true, kind: "manual-required", reason: "unexpected-input-count" };
  }

  const normalizeLabel = (raw) =>
    String(raw || "")
      .replace(/[*＊:：]/g, " ")
      .replace(/\s+/g, " ")
      .trim();

  const labelFor = (input) => {
    const pieces = [];
    if (input.id) {
      for (const lbl of dialog.querySelectorAll("label[for]")) {
        if (lbl.getAttribute("for") === input.id && !inactive(lbl)) {
          pieces.push(lbl.innerText || lbl.textContent || "");
        }
      }
    }
    const parentLabel = input.closest("label");
    if (parentLabel && dialog.contains(parentLabel) && !inactive(parentLabel)) {
      const clone = parentLabel.cloneNode(true);
      clone.querySelectorAll("input,textarea,select").forEach((n) => n.remove());
      pieces.push(clone.textContent || "");
    }
    const labelledBy = (input.getAttribute("aria-labelledby") || "").trim();
    if (labelledBy) {
      for (const id of labelledBy.split(/\s+/)) {
        const ref = document.getElementById(id);
        if (ref && dialog.contains(ref) && !inactive(ref)) {
          pieces.push(ref.innerText || ref.textContent || "");
        }
      }
    }
    const ariaLabel = input.getAttribute("aria-label");
    if (ariaLabel) pieces.push(ariaLabel);
    const placeholder = input.getAttribute("placeholder");
    if (placeholder) pieces.push(placeholder);
    return pieces.map(normalizeLabel).filter(Boolean);
  };

  const firstExactRx = /^(?:名|名字|名\s*[（(][^）)]*[）)]|first\s*name|given\s*name)$/i;
  const lastExactRx = /^(?:姓|姓氏|姓\s*[（(][^）)]*[）)]|last\s*name|family\s*name|surname)$/i;
  const firstAttrRx = /^(?:given-name|first[-_]?name|given[-_]?name|fname)$/i;
  const lastAttrRx = /^(?:family-name|last[-_]?name|family[-_]?name|surname|lname)$/i;

  const classifyInput = (input) => {
    const labels = labelFor(input);
    let isFirst = false;
    let isLast = false;
    for (const label of labels) {
      if (firstExactRx.test(label)) isFirst = true;
      if (lastExactRx.test(label)) isLast = true;
    }
    for (const attr of [input.getAttribute("autocomplete"), input.getAttribute("name"), input.id]) {
      const val = String(attr || "").trim();
      if (!val) continue;
      if (firstAttrRx.test(val)) isFirst = true;
      if (lastAttrRx.test(val)) isLast = true;
    }
    if (isFirst && !isLast) return "first";
    if (isLast && !isFirst) return "last";
    return "unknown";
  };

  const roles = visibleTextInputs.map(classifyInput);
  const firstIdx = roles.indexOf("first");
  const lastIdx = roles.indexOf("last");
  if (
    firstIdx === -1 ||
    lastIdx === -1 ||
    firstIdx === lastIdx ||
    roles.filter((r) => r === "first").length !== 1 ||
    roles.filter((r) => r === "last").length !== 1
  ) {
    return { found: true, kind: "manual-required", reason: "ambiguous-fields" };
  }

  const firstInput = visibleTextInputs[firstIdx];
  const lastInput = visibleTextInputs[lastIdx];
  if (firstInput.disabled || firstInput.readOnly || lastInput.disabled || lastInput.readOnly) {
    return { found: true, kind: "manual-required", reason: "input-disabled" };
  }

  const firstEmpty = (firstInput.value || "").trim() === "";
  const lastEmpty = (lastInput.value || "").trim() === "";
  if (action !== "submit" && (!firstEmpty || !lastEmpty)) {
    return { found: true, kind: "prefilled", reason: "existing-input" };
  }

  const forbiddenBtnRx = /(?:退出|登出|注销|取消|关闭|返回|发送|log\s*out|sign\s*out|exit|cancel|close|back|send)/i;
  const continueBtnRx = /^(?:继续|提交|确认|下一步|continue|submit|next|save\s+and\s+continue)$/i;
  const buttons = [...dialog.querySelectorAll('button,[role="button"]')]
    .filter((btn) => !inactive(btn) && btn.getClientRects().length > 0)
    .map((btn) => ({
      btn,
      text: (btn.innerText || btn.textContent || btn.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim(),
    }));
  const continueButtons = buttons.filter(
    ({ text }) => text !== "" && !forbiddenBtnRx.test(text) && continueBtnRx.test(text),
  );
  if (continueButtons.length !== 1) {
    return { found: true, kind: "manual-required", reason: "ambiguous-continue-button" };
  }

  // CDP serializes this function on each call. Mark the original nodes, not
  // their ids: a replacement with identical markup must not inherit permission.
  const button = continueButtons[0].btn;
  const mark = Symbol.for("dsh-muse.profile-attempt");
  const nodes = [dialog, firstInput, lastInput, button];
  const binding = [token, url.pathname];
  const sameTarget = () => location.origin === url.origin && location.pathname === url.pathname &&
    nodes.every(el => el.isConnected && el[mark]?.[0] === token && el[mark]?.[1] === url.pathname);
  const reachable = el => {
    const rect = el.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return hit && el.contains(hit);
  };
  const enabled = !button.matches(":disabled") && button.getAttribute("aria-disabled") !== "true";
  if (action === "inspect") {
    if (token) for (const el of nodes) el[mark] = binding;
    return { found: true, kind: "fillable", continueEnabled: enabled, order: firstIdx < lastIdx ? "first-last" : "last-first" };
  }
  const reject = reason => ({ found: true, ok: false, clicked: false, reason });
  if (!token || !sameTarget()) return reject("dialog-changed");
  if (action === "fill") {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    for (const [input, value] of [[firstInput, firstName], [lastInput, lastName]]) {
      if (!reachable(input)) return reject("input-obscured");
      input.focus();
      if (!sameTarget() || input.value || input.disabled || input.readOnly || !reachable(input)) return reject("input-changed");
      setter.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    }
    return { ok: sameTarget() && firstInput.value === firstName && lastInput.value === lastName };
  }
  if (action !== "submit" || firstInput.value !== firstName || lastInput.value !== lastName) return reject("value-mismatch");
  if (!enabled || !reachable(button)) return reject("continue-unavailable");
  for (const el of nodes) delete el[mark];
  button.click();
  return { clicked: true };
}

/**
 * Coalesced, single-shot profile-gate handler for one account.
 *
 * Returns `{ found, resolved, blocked, status, reason, submitted }` — NEVER any name.
 */
export function handleProfileGate({
  page,
  accountId,
  identityFingerprint,
  isEnabled,
  checkIdentity,
  ledger,
  inFlight,
  log,
  deadline = Date.now() + 12_000,
  nameGenerator = generateRandomName,
}) {
  if (inFlight && inFlight.has(accountId)) {
    return inFlight.get(accountId);
  }
  const run = (async () => {
    if (!page || typeof page.call !== "function") {
      return { found: false, resolved: false, blocked: false, status: "unavailable", submitted: false };
    }
    const evalCall = async (fn, args = []) => {
      if (page.closed || Date.now() >= deadline) return undefined;
      try {
        return await page.call(fn, ...args);
      } catch {
        return undefined;
      }
    };
    const isPageUsable = async () => {
      if (page.closed) return false;
      if (typeof page.snapshot === "function") {
        let snap;
        try {
          snap = await page.snapshot(deadline);
        } catch {
          snap = undefined;
        }
        if (!snap || snap.profileGate === true) return false;
      }
      return true;
    };
    const token = randomUUID();
    const inspect = await evalCall(pageInspectProfileGate, ["inspect", token]);
    if (!inspect || inspect.reason === "wrong-page") {
      // An unavailable page is not evidence of a profile prompt or its dismissal.
      return { found: false, resolved: false, blocked: false, status: "unavailable", submitted: false };
    }
    if (!inspect.found) {
      return { found: false, resolved: true, blocked: false, status: "none", submitted: false };
    }

    // Setting disabled -> ZERO name generation, ZERO fill, ZERO click.
    if (isEnabled() !== true) {
      return {
        found: true,
        resolved: false,
        blocked: true,
        status: "disabled",
        reason: "auto-submit-disabled",
        submitted: false,
      };
    }

    if (inspect.kind !== "fillable") {
      return {
        found: true,
        resolved: false,
        blocked: true,
        status: inspect.kind === "prefilled" ? "prefilled" : "manual-required",
        reason: inspect.reason ?? inspect.kind,
        submitted: false,
      };
    }

    const stop = (status, reason) => ({ found: true, resolved: false, blocked: true, status, reason, submitted: false });
    const verify = async () => {
      try {
        const result = await checkIdentity?.();
        if (result?.ok && typeof result.identityFingerprint === "string") return result.identityFingerprint.trim();
      } catch {
        // Failure to verify must not grant permission to write.
      }
    };
    const activeFingerprint = await verify();
    if (!activeFingerprint || (identityFingerprint && identityFingerprint !== activeFingerprint)) {
      return stop("identity-changed", "identity-unconfirmed");
    }
    if (!ledger || page.closed || Date.now() >= deadline) return stop("manual-required", "unavailable");

    // Anti-double-submit guard: if we already submitted (or left an unconfirmed submit)
    // for this account + verified identity, ONLY recheck whether the modal closed.
    const prior = ledger.get(accountId, activeFingerprint);
    if (prior) {
      const recheckUntil = Math.min(deadline, Date.now() + 3_500);
      while (Date.now() < recheckUntil) {
        const again = await evalCall(pageInspectProfileGate).catch(() => undefined);
        if (again?.found === false && !again.reason && await isPageUsable() && await verify() === activeFingerprint) {
          ledger.record(accountId, activeFingerprint, "submitted");
          return {
            found: true,
            resolved: true,
            blocked: false,
            status: "already-submitted",
            submitted: false,
          };
        }
        await delay(250);
      }
      return {
        found: true,
        resolved: false,
        blocked: true,
        status: "manual-required",
        reason: "prior-submit-unconfirmed",
        submitted: false,
      };
    }

    // Re-check setting immediately before generating any name.
    if (isEnabled() !== true) {
      return {
        found: true,
        resolved: false,
        blocked: true,
        status: "disabled",
        reason: "auto-submit-disabled",
        submitted: false,
      };
    }

    const { firstName, lastName } = nameGenerator();
    const fillResult = await evalCall(pageInspectProfileGate, ["fill", token, firstName, lastName]).catch(() => ({
      ok: false,
      reason: "fill-error",
    }));
    if (!fillResult?.ok) {
      return {
        found: true,
        resolved: false,
        blocked: true,
        status: fillResult?.reason === "existing-input" ? "prefilled" : "manual-required",
        reason: fillResult?.reason ?? "fill-failed",
        submitted: false,
      };
    }

    // Allow controlled inputs to settle before checking Continue.
    await delay(120);

    if (isEnabled() !== true) return stop("disabled", "disabled-mid-flight");
    if (await verify() !== activeFingerprint) return stop("identity-changed", "identity-changed-mid-flight");
    // The live check may itself have waited on another tab. Do not await
    // anything between the last settings read and dispatching the click.
    if (isEnabled() !== true) return stop("disabled", "disabled-mid-flight");
    if (page.closed || Date.now() >= deadline) return stop("manual-required", "unavailable");
    if (ledger.get(accountId, activeFingerprint)) return stop("manual-required", "prior-submit-unconfirmed");
    ledger.record(accountId, activeFingerprint, "pending");

    const clickResult = await evalCall(pageInspectProfileGate, ["submit", token, firstName, lastName]);
    if (!clickResult?.clicked) {
      // A page-side rejection proves no click occurred. A lost CDP response
      // does not, so keep a durable guard in that case.
      if (clickResult) ledger.cancelPending(accountId, activeFingerprint);
      else ledger.record(accountId, activeFingerprint, "unknown");
      return stop("manual-required", clickResult?.reason ?? "click-failed");
    }

    // Bounded wait for the modal to disappear and the page to become usable.
    const waitUntil = Math.min(deadline, Date.now() + 8_000);
    while (Date.now() < waitUntil) {
      await delay(250);
      const after = await evalCall(pageInspectProfileGate).catch(() => undefined);
      if (after?.found === false && !after.reason && await isPageUsable() && await verify() === activeFingerprint) {
        ledger?.record(accountId, activeFingerprint, "submitted");
        log?.(`账号 ${accountId} 已自动完成 Muse 姓名资料提示`);
        return {
          found: true,
          resolved: true,
          blocked: false,
          status: "auto-submitted",
          submitted: true,
        };
      }
    }

    ledger?.record(accountId, activeFingerprint, "unknown");
    return {
      found: true,
      resolved: false,
      blocked: true,
      status: "submit-unconfirmed",
      reason: "dismiss-timeout",
      submitted: true,
    };
  })();

  if (inFlight) {
    inFlight.set(accountId, run);
    const release = () => {
      if (inFlight.get(accountId) === run) inFlight.delete(accountId);
    };
    void run.then(release, release);
  }
  return run;
}
