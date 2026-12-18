/**
 * Host half of `dsh-muse-media`.
 *
 * Four agent tools, four loopback-scoped routes, one single-flight queue, and
 * the G5 send boundary. Everything the plugin owns lives under
 * `<DSH_HOME>/muse-media/`: one browser profile per account, the account index,
 * the task journal and the generated media.
 *
 * The invariants this file exists to enforce:
 *
 *   - **One page operation at a time.** `#queue` serialises every task that
 *     touches a page, so a generation can never have its page navigated away
 *     underneath it (A20).
 *   - **One send action per task, persisted first.** The journal records
 *     "maybe sent" before the click and refuses to send when that write fails.
 *     It never retries and never falls back from click to Enter after a click.
 *   - **After a send, a lost page is an unknown outcome, not a failure.** G5
 *     says so explicitly, and A16 checks it: reporting `failed` would invite a
 *     resubmission and a second charge.
 *   - **Blame only what is provable.** A signed-out session may move a task to
 *     another account (that is the one exception G5 allows). A cooldown — quota
 *     exhaustion or a rate limit — *stops the task*. A shared fault changes
 *     nothing (A21).
 */

import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  statSync,
  lstatSync,
  writeFileSync,
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import fs from "node:fs/promises";
import { join, extname, basename } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

/**
 * This build's version, read once at load.
 *
 * The settings pane had no version anywhere, so a bug report could not name the build that produced it — and "which version" is the first
 * question every report needs answered. Read from the package manifest at module load rather than duplicated in a constant: a hand-copied
 * version drifts from the published package the moment either is bumped.
 */
const VERSION = (() => {
  try {
    const here = fileURLToPath(new URL(".", import.meta.url));
    return JSON.parse(readFileSync(join(here, "package.json"), "utf8")).version;
  } catch {
    return undefined;
  }
})();

import { imageTool, videoTool, quotaTool, MAX_IMAGE_REFERENCES, MAX_VIDEO_REFERENCES } from "./lib/tools.js";
import { ImageRequests, roundRequestKey } from "./lib/image-request.js";
import { readImagesTool } from "./lib/read-images.js";
import { asRecord, nonEmpty } from "./lib/values.js";
import { MuseBrowser, MusePaths, locateChrome } from "./lib/browser.js";
import { MusePage, THREAD_URL, imagePixelSize, isPromptComplete, museThreadUrl, formatReadyDiagnostic, readMetaAccountIdentity } from "./lib/muse.js";
import { canTraceFreshTask, importTaskFile, legacyThreadUrl, LEGACY_INDEPENDENT_HINT, needsFollowUp, visitTaskThread } from "./lib/recovery.js";
import {
  handleProfileGate,
  PROFILE_GATE_POST_SEND_MESSAGE,
  PROFILE_GATE_PRE_SEND_MESSAGE,
  PROFILE_GATE_RESCAN_MESSAGE,
  ProfileGateLedger,
} from "./lib/profile-gate.js";
import { MAIN_CHAT, SIDE_CHAT_RULE, VIDEO_RULE, findVideoRequest, ruleMessage, readRuleReply, readyRuleChat } from "./lib/memory-rule.js";
import { AccountStore, TaskStore, ThreadLibrary, ACCOUNT_STATUS, TASK_STATE } from "./lib/store.js";
import { MEDIA_PREFIX, MIME_BY_EXT, registerHttpRoutes } from "./lib/http.js";
import {
  canonicalIdentityKeyForInput,
  findDuplicateIdentities,
  identityFingerprint,
  identityKey,
  isIdentityConfirmed,
  maskIdentity,
  mergeIdentity,
  normalizePhoneIdentifier,
  redactAccountLabel,
  redactSensitiveText,
} from "./lib/identity.js";

/** Redact email/phone PII inside an account label before exposing it to logs, tasks, or the model. */
const safeAccountLabel = (label) => redactAccountLabel(label);
import { formatQuotaReset, normalizePlanLabel, pickPublicQuota } from "./lib/quota.js";
import {
  FAILURE,
  MuseFailure,
  asFailure,
  cooldownPatch,
  eligibility,
  maySwitchAccount,
  accountAttemptLimit,
  parseResetInstant,
  rankAccounts,
  isReadingStale,
  resetOrdinal,
  isPageStuck,
  validResetAt,
} from "./lib/pool.js";

/** Non-enumerable key carrying internal identity verification metadata between `readQuota` and `quotaView`. */
const QUOTA_VERIFICATION = Symbol("muse.quotaVerification");

function attachQuotaVerification(quota, verification) {
  if (!quota || typeof quota !== "object") return quota;
  Object.defineProperty(quota, QUOTA_VERIFICATION, {
    value: verification,
    enumerable: false,
    configurable: true,
  });
  return quota;
}

function readQuotaVerification(quota) {
  return quota?.[QUOTA_VERIFICATION];
}
import { mintCode, monotonicNow, probeMessage, runProbe } from "./lib/probe.js";

/**
 * The main Muse chat.
 *
 * A session check needs an authenticated page, not a particular conversation. Using `/thread/new` there was actively harmful: it replaced the
 * page a running task was watching.
 */
const MAIN_CHAT_URL = "https://muse.ai/";

/** Media kinds the plugin can deliver. */
const MEDIA_EXT = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
};

/** Defaults; `cordis.patch.yml` restates them so users can edit them. */
const DEFAULTS = {
  chromePath: "",
  /**
   * Generations run headless.
   *
   * Only the first sign-in opens a window, because only the first sign-in needs a
   * human in front of it. A window that pops up for every image is an
   * interruption that carries no information: the result arrives in the
   * conversation, which is where the user is looking. `login` still forces a
   * visible window — that path passes `visible: true` explicitly.
   */
  headlessAfterLogin: true,
  idleReapSeconds: 600,
  imageTimeoutSeconds: 300,
  videoTimeoutSeconds: 780,
  quotaTimeoutSeconds: 90,
  /** Background quota refresh cadence in seconds; 0 disables it. */
  autoRefreshQuotaSeconds: 300,
  maxAccountsPerTask: 2,
  /**
   * How many browsers may run at once; 0 means no ceiling.
   *
   * Two is chosen against the measured cost of one: a headless Muse page is ten
   * processes and roughly 900 MB on this machine, so the ceiling is what keeps a
   * multi-account install from needing gigabytes of RAM. A visible window is never
   * evicted.
   */
  maxLiveBrowsers: 2,
  deliveryWarnSeconds: 25,
  deliveryUnknownSeconds: 60,
  probeTimeoutSeconds: 60,
  showQuotaInComposer: true,
  debugPortBase: 19_220,
  autoSetMemoryRule: true,
  autoSetVideoRule: true,
  autoSubmitRandomName: true,
};

/**
 * A number from a text field, clamped to a range, or `undefined` when unusable.
 *
 * A parse failure returns `undefined` rather than a default: a user who typed "abc"
 * into a timeout should keep the value they had, not silently receive a default that
 * they never chose.
 */
function clampInt(value, min, max) {
  if (value === undefined || value === null || value === "") return undefined;
  const number = Number(value);
  if (!Number.isFinite(number)) return undefined;
  const rounded = Math.round(number);
  if (rounded < min) return min;
  if (rounded > max) return max;
  return rounded;
}

function resolveHome(config) {
  const fromConfig = nonEmpty(config?.homeDir);
  if (fromConfig !== undefined) return fromConfig;
  const fromEnv = nonEmpty(process.env.DSH_HOME);
  if (fromEnv !== undefined) return fromEnv;
  return join(homedir(), ".dsh");
}

/** True when the thrown value means "the page is gone". */
function isBrowserGone(error) {
  const code = error?.code;
  return code === "CDP_CLOSED" || code === "BROWSER_EXITED" || code === "CDP_UNREACHABLE";
}

/* ------------------------------------------------------------------ */
/* Runtime                                                             */
/* ------------------------------------------------------------------ */

/** Everything one plugin instance owns. */
class MuseRuntime {
  #config;
  #log;
  #paths;
  #accounts;
  #tasks;
  #followUps = new Set();
  #threads;
  #browser;
  #queue = Promise.resolve();
  #queueBusy = undefined;
  #activeRefDirs = new Set();
  #imageRequests;
  #quotaCache = new Map();
  #quotaInFlight = new Map();
  /** Separate in-flight map for quota reads that require live identity verification. */
  #quotaVerifiedInFlight = new Map();
  /**
   * Retry instants named by a rate limit, per account.
   *
   * Kept apart from the weekly quota cache on purpose: they answer a different
   * question ("when may this limited account be tried again") and must never be
   * satisfied by reading the weekly panel, which measures something else.
   */
  #rateLimitRetries = new Map();
  #attachments;
  /** Optional Host capability for persisting settings changes. */
  #configEditor;
  #profileGateLedger;
  #profileGateInFlight = new Map();

  constructor({ getConfig, log }) {
    this.#config = getConfig;
    const safeLog = (message) => log(redactSensitiveText(message));
    this.#log = safeLog;
    const config = getConfig() ?? {};
    this.#paths = new MusePaths(resolveHome(config)).ensure();
    this.#accounts = new AccountStore(this.#paths.stateFile).load();
    this.#imageRequests = new ImageRequests(this.#paths.root);
    this.#tasks = new TaskStore(this.#paths.tasksFile).load();
    this.#threads = new ThreadLibrary(join(this.#paths.root, "threads.json"));
    let changed = false;
    for (const task of this.#tasks.list().reverse()) {
      if ([TASK_STATE.POSSIBLY_SENT, TASK_STATE.ACCEPTED].includes(task.state)) {
        this.#tasks.update(task.id, { state: TASK_STATE.UNKNOWN,
          note: ["上次运行中断，任务可能已经送达。", task.note].filter(Boolean).join(" ") });
      }
      if (task.state === TASK_STATE.DELIVERED && task.accountId && task.prompt && museThreadUrl(task.threadUrl)) {
        if (this.#threads.remember(task)) changed = true;
      }
    }
    if (changed) this.#threads.save();
    this.#browser = new MuseBrowser({ paths: this.#paths, getConfig, log: safeLog });
    this.#profileGateLedger = new ProfileGateLedger(this.#paths.root);
  }

  get accounts() {
    return this.#accounts;
  }

  get tasks() {
    return this.#tasks;
  }

  get browser() {
    return this.#browser;
  }

  get paths() {
    return this.#paths;
  }

  get log() {
    return this.#log;
  }

  setAttachments(service) {
    this.#attachments = service;
  }

  /**
   * Wire the config editor, so the settings page can change values.
   *
   * Fourteen keys were adjustable only by editing `cordis.patch.yml` and restarting.
   * The Host exposes `configEditor.edit(entry, change)`, which persists the change and
   * applies it through the normal Loader path — so a value saved here takes effect
   * without a restart, and the runtime keeps reading it through the same
   * `getConfig()` it always used.
   *
   * Held as an optional capability: an older Host without it leaves the settings
   * page read-only rather than breaking the mount.
   */
  setConfigEditor(service) {
    this.#configEditor = service;
  }

  /** The entry this plugin was mounted as, found by package name. */
  #configEntry() {
    const editor = this.#configEditor;
    if (editor === undefined || typeof editor.entries !== "function") return undefined;
    try {
      const entries = editor.entries();
      /**
       * The identifying fields live under `options`, not on the entry.
       *
       * `entries()` returns Loader rows whose own properties are `loader`, `ctx`,
       * `fiber`, `parent`, `moduleNamespace` — the name and id a plugin can be
       * recognised by are inside `options`. Reading `entry.packageName` therefore
       * never matched, which is why saving reported "no editor" even though the
       * service was bound.
       */
      const named = (entry) => {
        const options = entry?.options ?? {};
        return {
          id: String(options.id ?? ""),
          name: String(options.name ?? ""),
        };
      };
      return (
        entries.find((entry) => named(entry).name === "dsh-muse-media") ??
        entries.find((entry) => named(entry).id === "muse-media") ??
        entries.find((entry) => named(entry).name.includes("dsh-muse-media"))
      );
    } catch {
      return undefined;
    }
  }

  /**
   * Which settings may be written from the UI, and how they are validated.
   *
   * An allowlist, not a passthrough: these values shape process spawning and
   * timeouts, and a typo from a text field should be corrected rather than applied.
   * Each entry returns either a cleaned value or `undefined` to mean "leave alone".
   */
  #clampSetting(key, raw) {
    const RULES = {
      autoSetVideoRule: (value) => (typeof value === "boolean" ? value : undefined),
      autoSetMemoryRule: (value) => (typeof value === "boolean" ? value : undefined),
      autoSubmitRandomName: (value) => (typeof value === "boolean" ? value : undefined),
      headlessAfterLogin: (value) => (typeof value === "boolean" ? value : undefined),
      showQuotaInComposer: (value) => (typeof value === "boolean" ? value : undefined),
      idleReapSeconds: (value) => clampInt(value, 0, 86_400, 0),
      maxLiveBrowsers: (value) => clampInt(value, 0, 8, 2),
      autoRefreshQuotaSeconds: (value) => clampInt(value, 0, 86_400, 300),
      imageTimeoutSeconds: (value) => clampInt(value, 30, 1_800, 300),
      videoTimeoutSeconds: (value) => clampInt(value, 60, 3_600, 780),
      maxAccountsPerTask: (value) => clampInt(value, 1, 5, 2),
    };
    const rule = RULES[key];
    if (rule === undefined) return undefined;
    return rule(raw);
  }

  /**
   * Persist a settings change and let the Loader apply it.
   *
   * Returns the keys actually written, so the caller can report what happened instead
   * of assuming success. A Host without a config editor gets a clear refusal — the
   * values still work, they just have to be edited in YAML.
   */
  async updateSettings(patch) {
    if (this.busy !== undefined) {
      throw new MuseFailure("页面正被一个任务占用，请等它结束再改设置。", {
        code: "BUSY",
        kind: FAILURE.INVALID,
      });
    }
    const entry = this.#configEntry();
    if (entry === undefined) {
      throw new MuseFailure(
        "这个 Host 没有提供配置编辑接口，设置只能改 cordis.patch.yml 后重启。",
        { code: "NO_CONFIG_EDITOR", kind: FAILURE.SHARED, stage: "settings" },
      );
    }
    const wanted = asRecord(patch);
    const applied = {};
    for (const [key, raw] of Object.entries(wanted)) {
      const value = this.#clampSetting(key, raw);
      if (value !== undefined) applied[key] = value;
    }
    if (Object.keys(applied).length === 0) {
      return { ok: false, changed: [], error: "没有可写入的字段。" };
    }
    await this.#configEditor.edit(entry, (current) => ({ ...current, ...applied }));
    this.#log(`设置已更新：${Object.entries(applied).map(([k, v]) => `${k}=${v}`).join(", ")}`);
    return { ok: true, changed: Object.keys(applied), applied, snapshot: this.snapshot() };
  }

  settings() {
    const config = asRecord(this.#config() ?? {});
    const merged = { ...DEFAULTS };
    for (const [key, fallback] of Object.entries(DEFAULTS)) {
      const value = config[key];
      if (value === undefined || value === null || value === "") continue;
      merged[key] = typeof fallback === "number" ? Number(value) : value;
    }
    for (const key of Object.keys(DEFAULTS)) {
      if (typeof DEFAULTS[key] === "number" && !Number.isFinite(merged[key])) merged[key] = DEFAULTS[key];
    }
    merged.autoSetMemoryRule = typeof config.autoSetMemoryRule === "boolean"
      ? config.autoSetMemoryRule : config.independentGeneration !== false;
    merged.autoSubmitRandomName = typeof config.autoSubmitRandomName === "boolean"
      ? config.autoSubmitRandomName : true;
    return merged;
  }

  mediaDir() {
    return join(this.#paths.root, "media");
  }

  /**
   * Open the media folder in the system file manager.
   *
   * The generated files are the product, and until now the only way to reach one was to guess a path under DSH_HOME. The
   * plugin runs on the user's own machine, so it can simply ask the desktop to show the folder.
   *
   * Best-effort: on a headless box there is no file manager, and that must not become an error the UI has to handle.
   */
  /**
   * Open the media folder in the file manager.
   *
   * `windowsHide` was inherited from the browser launcher, where hiding a console matters. For a file manager it is exactly wrong: Explorer is
   * the program being asked to appear.
   *
   * What does not work, and briefly shipped: reading `explorer.exe`'s exit code. Explorer returns 1 after successfully handing the path to a
   * shell window — measured on a folder that did open — so treating non-zero as failure turned every successful open into a red error message.
   * There is no exit-status contract to lean on here.
   *
   * The checks that are actually meaningful: does the directory exist, and did the launcher spawn without error. Everything past that is the
   * shell's business, and claiming to know more would be inventing a signal.
   */
  async revealMediaDir() {
    const dir = this.mediaDir();
    try {
      mkdirSync(dir, { recursive: true });
    } catch (error) {
      return { ok: false, dir, error: `无法创建媒体文件夹：${error instanceof Error ? error.message : String(error)}` };
    }

    if (!existsSync(dir)) {
      return { ok: false, dir, error: `媒体文件夹不存在：${dir}` };
    }

    if (process.platform === "win32") {
      return await new Promise((resolve) => {
        const child = spawn("explorer.exe", [dir], { stdio: "ignore" });
        child.once("error", (error) =>
          resolve({ ok: false, dir, command: "explorer.exe", error: `启动资源管理器失败：${error.message}` }),
        );
        // Explorer exits almost immediately; this is a cleanup hook, not a verdict on opening.
        child.once("exit", () => resolve({ ok: true, dir, command: "explorer.exe" }));
        // If it somehow stays alive, still report success: the window is what was asked for.
        setTimeout(() => resolve({ ok: true, dir, command: "explorer.exe" }), 1500);
      });
    }

    const command = process.platform === "darwin" ? "open" : "xdg-open";
    return await new Promise((resolve) => {
      const child = spawn(command, [dir], { detached: true, stdio: "ignore" });
      child.unref();
      child.once("error", (error) => resolve({ ok: false, dir, command, error: error.message }));
      resolve({ ok: true, dir, command });
    });
  }

  async revealTaskFile(taskId, index) {
    const task = this.#tasks.get(taskId);
    const path = Number.isSafeInteger(index) ? task?.outputs?.[index]?.path : task?.media;
    const name = path && basename(path);
    if (!name || name === "." || name === "..") throw new Error("这条生成记录没有已保存的媒体文件。");
    const dir = this.mediaDir();
    const file = join(dir, name);
    if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
      throw new Error("本地文件已移动或清理。若记录中有 Muse 对话，可从那里重新下载。");
    }
    if (process.platform === "win32") {
      // Explorer /select can lose the selection while a new folder view is loading.
      // Ask the loaded Shell view to select the item and confirm it before reporting success.
      const script = `
        $ErrorActionPreference = 'Stop'
        $file = $env:MUSE_REVEAL_FILE
        $dir = [IO.Path]::GetDirectoryName($file)
        $shell = New-Object -ComObject Shell.Application
        $shell.Open($dir)
        for ($i = 0; $i -lt 50; $i++) {
          foreach ($window in $shell.Windows()) {
            try {
              $view = $window.Document
              if ($view.Folder.Self.Path -ne $dir) { continue }
              $item = $view.Folder.ParseName([IO.Path]::GetFileName($file))
              if ($null -eq $item) { continue }
              $view.SelectItem($item, 29)
              if ($view.SelectedItems().Item(0).Path -eq $file) { exit 0 }
            } catch { continue }
          }
          Start-Sleep -Milliseconds 150
        }
        exit 1`;
      const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-Command", script], {
        windowsHide: true, stdio: "ignore", env: { ...process.env, MUSE_REVEAL_FILE: file },
      });
      await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", code => code === 0 ? resolve() : reject(new Error("资源管理器未能选中文件，可展开记录查看完整路径。")));
      });
      return { ok: true, file };
    }
    const mac = process.platform === "darwin";
    const child = spawn(mac ? "open" : "xdg-open", mac ? ["-R", file] : [dir],
      { detached: true, stdio: "ignore" });
    await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("spawn", resolve);
    });
    child.unref();
    return { ok: true, file };
  }

  #reviewUrl(task) {
    const parent = task.parentTaskId && this.#tasks.get(task.parentTaskId);
    return museThreadUrl(task.threadUrl) ||
      (parent && parent.accountId === task.accountId ? museThreadUrl(parent.threadUrl) : undefined);
  }

  #recoveryTurn(task) {
    const url = museThreadUrl(task.threadUrl);
    if (url && task.messageId) return task.turn || 1;
    if (!task.prompt?.trim()) return;
    if (task.parentTaskId) {
      const parent = this.#tasks.get(task.parentTaskId);
      if (parent?.accountId === task.accountId && museThreadUrl(parent.threadUrl) &&
          (!url || url === museThreadUrl(parent.threadUrl)) && Number.isSafeInteger(parent.turn) && parent.turn > 0 &&
          (!task.turn || task.turn === parent.turn + 1) && (parent.messageId || parent.prompt)) return parent.turn + 1;
      return;
    }
    if (url && Number.isSafeInteger(task.turn) && task.turn > 0) return task.turn;
    if (canTraceFreshTask(task) && (!task.turn || task.turn === 1)) return 1;
  }

  #missingDeliveredFile(task) {
    if (task?.state !== TASK_STATE.DELIVERED) return false;
    if (!task.media) return true;
    try {
      return !lstatSync(join(this.mediaDir(), basename(task.media)), { throwIfNoEntry: false })?.isFile();
    } catch {
      // A permissions or I/O error does not establish that the file is gone.
      return false;
    }
  }

  #canRescan(task) {
    return task?.kind === "image" && task.state === TASK_STATE.DELIVERED &&
      Boolean(task.messageId && museThreadUrl(task.threadUrl) && this.#accounts.get(task.accountId));
  }

  // Resolve only a recorded delivery. Do not turn a failed lookup into a new
  // prompt, revision, account switch, or a scan of an unrelated conversation.
  async readImages(taskId) {
    let task = this.#tasks.recent().find(row => row.id === taskId);
    if (task?.kind === "video") {
      const hint = needsFollowUp(task) || this.#missingDeliveredFile(task)
        ? "请在「Muse 账号 → 生成记录」展开该视频，点「找回成品」核对原对话。若没有此按钮，可关联已下载的视频文件。"
        : "请在「Muse 账号 → 生成记录」查看该视频的状态和已保存的文件。";
      throw new MuseFailure("这是视频任务，muse_read_images 只读取图片。" + hint + "本次未发送生成请求。", {
        code: "INVALID_ARGS", kind: FAILURE.INVALID,
      });
    }
    if (task?.kind !== "image" || task.state !== TASK_STATE.DELIVERED) {
      throw new MuseFailure("最近记录中没有这个已交付的生图任务。未发送请求，请核对 taskId 或在生成记录中处理。", {
        code: "INVALID_ARGS", kind: FAILURE.INVALID,
      });
    }
    let added = 0, warning;
    if (this.#canRescan(task)) {
      try {
        ({ added } = await this.followUp(taskId, "rescan-images"));
        task = this.#tasks.get(taskId) ?? task;
      } catch (error) {
        warning = "未能补取本轮图片，仅返回已有文件。" + error.message;
      }
    } else {
      warning = "原账号或对话标识不可用，仅返回已有文件。";
    }
    const outputs = (task.outputs ?? [{ path: task.media, previewOnly: task.previewOnly }]).map(item => {
      if (!item.path) return { error: item.error || "未取回此图。" };
      const path = join(this.mediaDir(), basename(item.path));
      try {
        const mime = MIME_BY_EXT[extname(path).toLowerCase()];
        const stat = lstatSync(path);
        if (!stat.isFile() || !stat.size || !mime?.startsWith("image/")) throw new Error();
        const size = item.width && item.height ? item : imagePixelSize(readFileSync(path));
        return { path, mime, bytes: stat.size, width: size?.width, height: size?.height, previewOnly: Boolean(item.previewOnly) };
      } catch {
        return { error: "本地图片已丢失或无法读取。" };
      }
    });
    return { taskId, outputs, expectedCount: task.expectedCount, incomplete: task.incomplete, added, warning };
  }

  async followUp(taskId, action, stream) {
    const task = this.#tasks.recent().find(row => row.id === taskId);
    const missing = this.#missingDeliveredFile(task);
    const rescan = action === "rescan-images" && this.#canRescan(task);
    if (action === "rescan-images" && !rescan) throw new Error("缺少原对话或消息编号，无法核对本轮图片。");
    if (!rescan && task?.outputs?.length > 1 && action !== "review-task") throw new Error("请使用补取本轮图片，以保留已有成品。");
    if (!rescan && !needsFollowUp(task) && !(missing && action !== "close-task")) throw new Error("这条记录已处理或已不在最近的任务中。");
    if (this.#followUps.has(taskId)) throw new Error("这条记录正在处理中。");
    this.#followUps.add(taskId);
    try {
      if (action === "close-task") {
        this.#tasks.update(taskId, { state: TASK_STATE.CLOSED });
        return { ok: true };
      }
      let file, media, stored;
      const created = [];
      if (action === "attach-task-file") {
        file = await importTaskFile(stream, this.#paths.root, this.mediaDir(), task.kind);
      } else {
        const review = action === "review-task";
        const turn = this.#recoveryTurn(task);
        if (!review && !turn) throw new Error("缺少可核对的原始消息信息，请在 Muse 核对后关联文件。");
        let url = this.#reviewUrl(task);
        let expectedId = task.messageId;
        media = await this.runExclusive(review ? "打开原对话" : "找回成品", async () => {
          if (!this.#accounts.get(task.accountId)) throw new Error("原账号已移除，可关联已下载的文件。");
          if (!url && !review) {
            const profile = this.#paths.profileDir(task.accountId);
            try {
              url = await legacyThreadUrl(profile, task);
            } catch (error) {
              const running = this.#browser.runningAccounts().find(row => row.accountId === task.accountId);
              if (error.code !== "HISTORY_BUSY" || running?.visible !== false) throw error;
              await this.#browser.close(task.accountId, { reason: "读取旧任务的对话地址" });
              url = await legacyThreadUrl(profile, task);
            }
          }
          if (!url) throw new Error("未能唯一定位生成时的 Muse 对话。可在 Muse 核对后关联已下载的文件。");
          return visitTaskThread(this.#browser, { ...task, turn, messageId: museThreadUrl(task.threadUrl) ? task.messageId : undefined }, url, {
            review, rescan, visible: !this.settings().headlessAfterLogin, log: this.#log,
            parent: rescan ? undefined : task.parentTaskId && this.#tasks.get(task.parentTaskId),
            onProfileGate: (page, opts) =>
              this.#resolveProfileGate(page, task.accountId, {
                connection: opts?.connection,
                expectedFingerprint: task.accountIdentityKey,
                phase: rescan ? "rescan" : "recovery",
                deadline: Math.min(opts?.deadline ?? Infinity, Date.now() + 15_000),
              }),
            onRound: round => {
              if (round.threadUrl === url && round.turn === turn && round.messageId) {
                this.#tasks.update(taskId, round);
                expectedId = round.messageId;
              }
            },
          });
        }, { accountId: task.accountId }).catch(error => {
          if (!review && expectedId && task.state === TASK_STATE.UNKNOWN && error instanceof MuseFailure &&
              error.stage === "media" && ["GENERATION_FAILED", "REGION_UNAVAILABLE", "CONTENT_REFUSED"].includes(error.code)) {
            this.#tasks.update(taskId, { state: TASK_STATE.FAILED, note: [error.message, task.note].filter(Boolean).join("\n\n") });
            return;
          }
          throw error;
        });
        if (review) return { ok: true };
        if (!media && this.#tasks.get(taskId)?.state === TASK_STATE.FAILED) return { ok: true };
        if (!expectedId || media.messageId !== expectedId || media.threadUrl !== url || media.kind !== task.kind) {
          throw new Error("无法确认成品属于这条消息。");
        }
        if (media.previewOnly) {
          if (media.profileGateBlocked) throw new Error(rescan ? PROFILE_GATE_RESCAN_MESSAGE : PROFILE_GATE_POST_SEND_MESSAGE);
          throw new Error("目前只能读到预览图。记录仍待处理，可稍后找回原图。");
        }
        if (task.kind === "video") {
          file = this.#storeMedia(media, task.kind).file;
        }
      }
      let delivered;
      if (file) created.push(file);
      try {
        if (!this.#tasks.recent().some(row => row.id === taskId)) throw new Error("任务已超出最近记录范围。");
        if (missing && !this.#missingDeliveredFile(task)) throw new Error("本地文件已恢复，请刷新生成记录。");
        if (media && task.kind === "image") {
          stored = this.#storeImages(media, task, created);
          file = stored.path;
        }
        delivered = this.#tasks.update(taskId, { state: TASK_STATE.DELIVERED, media: file,
          replyIds: media?.replyIds ?? task.replyIds,
          incomplete: media?.incomplete || (task.expectedCount > (stored?.outputs?.filter(item => item.path && !item.previewOnly).length ?? 1)),
          outputs: stored?.outputs, previewOnly: stored?.previewOnly ?? media?.previewOnly,
          turn: task.turn ?? media?.turn,
          resolvedBy: media ? "muse" : "local" });
      } catch (error) {
        for (const path of created) rmSync(path, { force: true });
        throw error;
      }
      this.#mediaBytesCache = undefined;
      this.#rememberDeliveredThread(delivered);
      return { ok: true, added: created.length, outputCount: stored?.outputs.filter(item => item.path).length };
    } finally {
      this.#followUps.delete(taskId);
    }
  }

  /**
   * Bytes in the media directory, cached.
   *
   * Same reasoning as the profile sizes: this feeds a settings line, so it must
   * not walk the disk on every snapshot. `#mediaBytesCache` is refreshed by the
   * same background tick that refreshes the browser sizes.
   */
  #mediaBytesCache;

  #mediaBytes() {
    return this.#mediaBytesCache;
  }

  /** How many delivered files are on disk, for the diagnostics panel. */
  #mediaCount() {
    try {
      return readdirSync(this.mediaDir(), { withFileTypes: true }).filter((entry) => entry.isFile()).length;
    } catch {
      return 0;
    }
  }

  async #refreshSizeCaches() {
    try {
      await this.#browser.profileSizesAsync();
    } catch {
      /* a settings figure is not worth surfacing an error over */
    }
    try {
      const dir = this.mediaDir();
      let total = 0;
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        try {
          total += (await fs.stat(join(dir, entry.name))).size;
        } catch {
          /* vanished mid-walk */
        }
      }
      this.#mediaBytesCache = total;
    } catch {
      /* ignore */
    }
  }

  /** The URL a tool result exposes for playback. */
  mediaUrl(name) {
    return `${MEDIA_PREFIX}${encodeURIComponent(name)}`;
  }

  /* ---------------- queue ---------------- */

  /**
   * Run one operation with exclusive access to the page.
   *
   * `label` is what the settings card shows as "busy because …", and
   * `accountId` is the account the operation is working on — the composer pill
   * needs it to report the right balance when a request has switched to a spare
   * account mid-task (A4). A rejected operation still releases the queue, which
   * is the point of a promise chain over a flag: an exception cannot wedge it.
   */
  runExclusive(label, operation, { accountId } = {}) {
    const run = async () => {
      this.#queueBusy = { label, accountId, since: Date.now() };
      try {
        return await operation();
      } finally {
        this.#queueBusy = undefined;
      }
    };
    const result = this.#queue.then(run, run);
    this.#queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  get busy() {
    return this.#queueBusy;
  }

  /** Point the running queue entry at the account now carrying the task. */
  #retargetQueue(_taskId, account) {
    if (this.#queueBusy === undefined) return;
    this.#queueBusy = { ...this.#queueBusy, accountId: account.id };
  }

  /**
   * One sentence explaining why this account took the task.
   *
   * Written for the person reading the tool result, not for a log: it names the
   * account, its reset day and its usage, so "why did this spend that quota" is
   * answerable without opening the settings card.
   */
  #explainChoice(account, picked) {
    const quota = account.quota ?? {};
    const reset = formatQuotaReset(quota);
    const used = typeof quota.usedPct === "number" ? `${quota.usedPct}%` : undefined;
    const facts = [];
    if (reset !== undefined) facts.push(`${reset} 重置`);
    if (used !== undefined) facts.push(`本周已用 ${used}`);
    const detail = facts.length === 0 ? "尚无额度读数" : facts.join("、");

    /**
     * A refresh run says so, because its numbers are the ones just measured and
     * the user should know the account had been unmeasured for a while.
     */
    const accountName = safeAccountLabel(account.label);
    if (isReadingStale(account.quota)) {
      return `${accountName} 的额度读数早于上次重置，本次优先刷新它（原读数：${detail}）`;
    }
    if (picked !== undefined && picked.id !== account.id) {
      return `${accountName}（${detail}）的周额度更早过期，本次优先使用它而不是 ${safeAccountLabel(picked.label)}`;
    }
    if (reset === undefined) {
      return `${accountName}：其它账号的重置日无法比较，本次使用它（${detail}）`;
    }
    return `${accountName}（${detail}）的周额度最早过期，本次使用它`;
  }

  /* ---------------- accounts ---------------- */

  /**
   * The account a request must use, or the ranked default.
   *
   * `requested` comes from the tool argument. When present it is authoritative: a request naming an account that does not exist, or exists
   * but cannot be used right now, fails here instead of quietly running on a different account. Charging an account the user did not ask
   * for is worse than refusing, because nothing in the result would reveal it.
   */
  accountForRequest(requested) {
    const wanted = typeof requested === "string" ? requested.trim() : "";
    if (wanted === "") return undefined;

    const accounts = this.#accounts.list();
    const directIdentityKey = canonicalIdentityKeyForInput(wanted);
    const requestedPhone = normalizePhoneIdentifier(wanted);
    let match = accounts.find(account => account.id === wanted);

    if (!match) {
      const lower = wanted.toLowerCase();
      let labelMatches;
      if (requestedPhone) {
        labelMatches = accounts.filter(account =>
          account.label.toLowerCase() === lower ||
          normalizePhoneIdentifier(account.label) === requestedPhone,
        );
      } else if (directIdentityKey) {
        labelMatches = accounts.filter(account => account.label.toLowerCase() === lower);
      } else {
        labelMatches = accounts.filter(account => account.label === wanted);
        if (!labelMatches.length) {
          labelMatches = accounts.filter(account => account.label.toLowerCase() === lower);
        }
      }

      const identityMatches = directIdentityKey
        ? accounts.filter(account => identityKey(account.identity) === directIdentityKey)
        : accounts.filter(account =>
            account.identity?.email?.toLowerCase() === lower ||
            account.identity?.handle?.toLowerCase() === lower,
          );
      const confirmedMatches = identityMatches.filter(account => isIdentityConfirmed(account));
      const unconfirmedMatches = identityMatches.filter(account => !isIdentityConfirmed(account));
      const matchedIds = [...new Set([...labelMatches, ...identityMatches].map(row => row.id))];

      if (matchedIds.length > 1) {
        throw new MuseFailure(
          `多个 Muse 账号槽位与「${redactAccountLabel(wanted)}」存在匹配或标签冲突，请用账号 ID 指定：${matchedIds.join("、")}。`,
          { code: "AMBIGUOUS_ACCOUNT", kind: FAILURE.INVALID },
        );
      }

      if (matchedIds.length === 1) {
        const only = accounts.find(account => account.id === matchedIds[0]);
        if (directIdentityKey || identityMatches.length > 0) {
          if (confirmedMatches.length === 1) {
            match = only;
          } else if (unconfirmedMatches.length === 1) {
            if (only.status !== ACCOUNT_STATUS.READY) {
              match = only;
            } else {
              throw new MuseFailure(
                `账号槽位「${safeAccountLabel(only.label)}」（${only.id}）上次观察到的真实账号未经重新确认，不能按账号标识直接选号。` +
                  `请在设置页点击「重新读取账号」核实后再试，或使用账号 ID「${only.id}」指定。`,
                { code: "IDENTITY_UNCONFIRMED", kind: FAILURE.INVALID },
              );
            }
          } else {
            const existingKey = isIdentityConfirmed(only) ? identityKey(only.identity) : undefined;
            if (existingKey && directIdentityKey && existingKey !== directIdentityKey) {
              throw new MuseFailure(
                `账号槽位「${safeAccountLabel(only.label)}」（${only.id}）仅标签与所填账号标识相同，但该槽位实际登录的真实账号不一致，已停止。请改用账号 ID「${only.id}」指定或在设置页核对账号。`,
                { code: "IDENTITY_MISMATCH", kind: FAILURE.INVALID },
              );
            }
            throw new MuseFailure(
              `账号槽位「${safeAccountLabel(only.label)}」（${only.id}）仅标签与所填账号标识相同，但尚未确认对应的真实登录身份，已停止。请先在设置页核实真实账号，或改用账号 ID「${only.id}」指定。`,
              { code: "IDENTITY_UNCONFIRMED", kind: FAILURE.INVALID },
            );
          }
        } else {
          match = only;
        }
      }
    }

    if (match === undefined) {
      const known = accounts.map((account) => account.id).join("、") || "（没有账号）";
      throw new MuseFailure(
        `没有找到账号「${redactAccountLabel(wanted)}」。当前可用账号 ID：${known}。`,
        { code: "UNKNOWN_ACCOUNT", kind: FAILURE.INVALID },
      );
    }

    const verdict = eligibility(match);
    if (verdict.usable !== true) {
      throw new MuseFailure(
        `账号「${safeAccountLabel(match.label)}」当前不可用：${verdict.label}。` +
          `要换号请省略 account 参数按额度顺序自动选，或先在设置页处理这个账号。`,
        { code: "ACCOUNT_UNAVAILABLE", kind: FAILURE.INVALID },
      );
    }

    return match;
  }

  /**
   * When the caller named a real email, phone number, or handle (including
   * when a slot's custom label happens to equal that identifier), return its
   * canonical identity key so execution must verify the live browser session
   * before sending or attributing quota.
   */
  #requestedIdentityKey(requested, matchedAccount) {
    const wanted = typeof requested === "string" ? requested.trim() : "";
    if (wanted === "" || !matchedAccount) return undefined;
    const directKey = canonicalIdentityKeyForInput(wanted);
    if (directKey) return directKey;
    if (wanted === matchedAccount.id) return undefined;
    const lower = wanted.toLowerCase();
    if (
      matchedAccount.identity?.email?.toLowerCase() === lower ||
      matchedAccount.identity?.handle?.toLowerCase() === lower
    ) {
      return identityKey(matchedAccount.identity);
    }
    if (lower === String(matchedAccount.label ?? "").toLowerCase()) return undefined;
    return identityKey(matchedAccount.identity);
  }

  #taskIdentityFields(account) {
    if (!isIdentityConfirmed(account)) {
      return { accountIdentityKey: undefined, accountIdentityMasked: undefined };
    }
    return {
      accountIdentityKey: identityFingerprint(account.identity),
      accountIdentityMasked: maskIdentity(account.identity) || undefined,
    };
  }

  #unconfirmIdentityPatch(accountId) {
    const current = this.#accounts.get(accountId);
    if (!current?.identity) return {};
    return {
      identity: {
        ...current.identity,
        confirmed: false,
        confirmedAt: undefined,
      },
    };
  }

  preferredAccount() {
    const selected = this.#accounts.selected();
    if (selected === undefined) {
      throw new MuseFailure(
        "还没有 Muse 账号。打开「设置 → 插件 → Muse 媒体」新增一个账号并完成登录。",
        { code: "NO_ACCOUNT", kind: FAILURE.INVALID },
      );
    }
    return selected;
  }

  #identityPatch(accountId, incoming, { confirmed = true, resetQuotaOnSwitch = true } = {}) {
    if (incoming === undefined) return {};
    const current = this.#accounts.get(accountId);
    const prevKey = identityKey(current?.identity);
    const merged = mergeIdentity(current?.identity, { ...incoming, confirmed });
    if (merged === undefined) return {};
    const nextKey = identityKey(merged);
    const switched = Boolean(prevKey && nextKey && prevKey !== nextKey);
    if (switched) {
      this.#quotaCache.delete(accountId);
      this.#rateLimitRetries.delete(accountId);
      const prevMasked = maskIdentity(current?.identity) || "未知";
      const nextMasked = maskIdentity(merged) || "未知";
      this.#log(`账号槽位 ${current?.label ?? accountId} 已切换真实账号（${prevMasked} → ${nextMasked}），已清除旧额度与冷却缓存`);
      return {
        identity: merged,
        ...(resetQuotaOnSwitch ? { quota: undefined } : {}),
        cooldown: undefined,
        probe: undefined,
      };
    }
    if (prevKey !== nextKey || !isIdentityConfirmed(current)) {
      const masked = maskIdentity(merged);
      if (masked) this.#log(`已确认 ${current?.label ?? accountId} 的真实账号（${masked}）`);
    }
    return { identity: merged };
  }

  /**
   * Verify one account's session and record the verdict.
   *
   * `allowLaunch` is false for the card's polling path: a watcher must never be
   * the reason a browser starts, or closing the sign-in window would immediately
   * spawn a headless replacement that looks like a refusal to quit.
   */
  async verifyAccount(accountId, { visible = false, allowLaunch = false, timeoutMs = 60_000 } = {}) {
    const config = this.settings();
    const wasRunning = this.#browser.isRunning(accountId);
    if (!wasRunning && !allowLaunch) {
      const account = this.#accounts.get(accountId);
      return {
        ok: account?.status === ACCOUNT_STATUS.READY,
        verdict: account?.status === ACCOUNT_STATUS.READY ? "signed-in" : "no-window",
        launched: false,
        verifiedAt: account?.verifiedAt,
        reason: "浏览器没有打开；点「打开登录窗口」开始一次新的校验。",
      };
    }
    const budget = Math.max(1_000, timeoutMs);
    const outcome = await this.#browser.withPage(
      accountId,
      /**
       * Verify on the main chat, never on \`/thread/new\`.
       *
       * `THREAD_URL` is a *fresh conversation*. Using it here replaced whatever the page was showing, so a session check issued while a
       * generation was running wiped the conversation the result would appear in — and the media wait then spent its entire budget on a
       * page that no longer held it.
       *
       * The session check only needs an authenticated Muse page; the main chat is that page.
       */
      { visible, url: MAIN_CHAT_URL, timeoutMs: Math.max(budget, 30_000) },
      async (rawPage, connection) => {
        const page = new MusePage(rawPage, this.#log);
        const ready = await page.waitReady({ timeoutMs: budget });
        if (ready === "signed-out") return { verdict: "signed-out", ready };
        if (ready !== "ready") return { verdict: "unknown", ready };
        const session = await page.checkSession();
        if (session.verdict === "signed-in" && !session.identity && !isIdentityConfirmed(this.#accounts.get(accountId))) {
          const metaIdentity = await readMetaAccountIdentity(connection, { timeoutMs: Math.min(budget, 12_000) }).catch(() => undefined);
          if (metaIdentity) session.identity = metaIdentity;
        }
        let profileGate;
        if (session.verdict === "signed-in") {
          profileGate = await this.#resolveProfileGate(page, accountId, {
            connection,
            expectedIdentityKey: identityKey(session.identity),
            phase: "pre-send",
            deadline: Date.now() + Math.min(budget, 12_000),
          });
        }
        return { verdict: session.verdict, ready, session, profileGate };
      },
    );

    if (outcome.verdict === "signed-in") {
      /**
       * A successful sign-in proves the session, **not** the quota.
       *
       * G5 is explicit: a cooldown's deadline "只意味着可以重新校验，恢复可用须以
       * 校验结果为准". Clearing it here was wrong in a way that costs the user a
       * wasted submission: an account whose reset moment is unknown would drop its
       * cooldown the moment the session checked out, and the very next task would
       * be sent into a limit that had not lifted.
       *
       * So this only records the verification. The cooldown is cleared by
       * `#clearCooldownIfQuotaRecovered`, which reads the usage panel and removes
       * the cooldown only when the panel says usage is no longer exhausted.
       */
      const current = this.#accounts.get(accountId);
      const patch = {
        status: ACCOUNT_STATUS.READY,
        statusReason: outcome.profileGate?.blocked ? PROFILE_GATE_PRE_SEND_MESSAGE : undefined,
        verifiedAt: Date.now(),
        ...(!outcome.profileGate?.blocked && outcome.session?.identity
          ? this.#identityPatch(accountId, outcome.session.identity, { confirmed: true })
          : !isIdentityConfirmed(current)
            ? this.#unconfirmIdentityPatch(accountId)
            : {}),
      };
      this.#accounts.update(accountId, patch);
      if (outcome.profileGate?.blocked) {
        return {
          ok: false,
          verdict: "profile-gate",
          profileGate: true,
          reason: PROFILE_GATE_PRE_SEND_MESSAGE,
          launched: !wasRunning,
        };
      }
      await this.#firstLoginRule(accountId);
      return { ok: true, verdict: "signed-in", launched: !wasRunning };
    }
    if (outcome.verdict === "signed-out") {
      this.#accounts.update(accountId, {
        status: ACCOUNT_STATUS.NEEDS_LOGIN,
        statusReason: "会话检查返回未登录",
        ...this.#unconfirmIdentityPatch(accountId),
      });
      return { ok: false, verdict: "signed-out", launched: !wasRunning };
    }
    return { ok: false, verdict: "unknown", detail: outcome, launched: !wasRunning, config };
  }

  /* ---------------- quota ---------------- */

  /**
   * Read one account's usage panel and cache it.
   *
   * `force` bypasses a fresh cache but **still joins an in-flight read** for the
   * same account — that is A5's "刷新在途时再点只产生一次读取", and the ordering
   * below is what makes it true.
   *
   * The in-flight check must come *before* the cache check, and the in-flight
   * entry must be registered **synchronously**, before the first `await`. The
   * earlier version tested the cache first and built the promise before storing
   * it, so two forced refreshes issued in the same tick both saw an empty
   * `#quotaInFlight` and both opened the usage panel — measured as two real panel
   * reads for one double click.
   *
   * A failed read keeps the previous numbers and marks them stale, so the pill
   * greys out instead of blanking (G2).
   *
   * `allowLaunch: false` is the background refresh: it reads only when a browser
   * is already running for that account. A quota poll must never be the reason a
   * window appears. When no browser is up it reports `no-window`, the pill keeps
   * the last known number, and the next real generation refreshes it.
   */
  async readQuota(accountId, { force = false, allowLaunch = true, verifyIdentity = false } = {}) {
    const config = this.settings();
    const cacheMs = 60_000;
    const inFlightMap = verifyIdentity ? this.#quotaVerifiedInFlight : this.#quotaInFlight;

    // 1. Join an in-flight read of compatible guarantee first:
    //    - A verified read (`verifyIdentity: true`) ONLY joins another verified
    //      read, never an ordinary background read that skipped identity checks.
    //    - Both enqueue independently into `runExclusive` without awaiting each
    //      other inside the queue, preventing any queue deadlock.
    const inFlight = inFlightMap.get(accountId);
    if (inFlight !== undefined) return inFlight;

    // 2. Offline check before the live-cache shortcut: when no browser is
    //    running and cold launch is forbidden, never present a cached reading
    //    as a live-verified result — always mark it offline & stale.
    const cached = this.#quotaCache.get(accountId);
    if (!allowLaunch && !this.#browser.isRunning(accountId)) {
      const fallback = cached?.quota ?? this.#accounts.get(accountId)?.quota;
      const hasFallback = fallback?.usedPct !== undefined;
      const fallbackAt =
        typeof fallback?.at === "number" && Number.isFinite(fallback.at) && fallback.at > 0
          ? fallback.at
          : cached?.quota?.ok === true
            ? cached.at
            : undefined;
      return pickPublicQuota({
        ok: false,
        status: "no-window",
        cached: hasFallback,
        usedPct: fallback?.usedPct,
        plan: fallback?.plan,
        reset: fallback?.reset,
        resetAt: validResetAt(fallback?.resetAt),
        extraUsedPct: fallback?.extraUsedPct,
        extraLeft: fallback?.extraLeft,
        extraExpires: fallback?.extraExpires,
        at: fallbackAt,
        stale: hasFallback,
        error: "浏览器未运行；额度会在下一次生成后更新",
      });
    }

    // 3. Then the live-browser cache, which only a non-forced, non-verified read consults.
    if (!force && !verifyIdentity && cached !== undefined && Date.now() - cached.at < cacheMs) {
      const readingAt =
        typeof cached.quota.at === "number" && Number.isFinite(cached.quota.at) && cached.quota.at > 0
          ? cached.quota.at
          : cached.quota.ok === true
            ? cached.at
            : undefined;
      return { ...pickPublicQuota(cached.quota), cached: true, ...(readingAt !== undefined ? { at: readingAt } : {}) };
    }

    let settle;
    let fail;
    const operation = new Promise((resolve, reject) => {
      settle = resolve;
      fail = reject;
    });
    inFlightMap.set(accountId, operation);

    void (async () => {
      try {
        settle(
          await this.runExclusive(
            `读取额度 ${accountId}`,
            () => this.#readQuotaNow(accountId, { config, allowLaunch, verifyIdentity }),
            { accountId },
          ),
        );
      } catch (error) {
        fail(error);
      } finally {
        if (inFlightMap.get(accountId) === operation) {
          inFlightMap.delete(accountId);
        }
      }
    })();

    return operation;
  }

  /** The panel read itself, so the caller can register its promise first. */
  async #readQuotaNow(accountId, { config, allowLaunch, verifyIdentity = false }) {
    try {
      const parsed = await this.#browser.withPage(
        accountId,
        {
          // A quota read is background maintenance: reuse an existing browser,
          // never open a window for it, and never extend the browser's life.
          visible: false,
          reuseOnly: !allowLaunch,
          background: true,
          url: THREAD_URL,
          timeoutMs: 60_000,
        },
        async (rawPage, connection) => {
          const page = new MusePage(rawPage, this.#log);
          const ready = await page.waitReady({ timeoutMs: 40_000, reloadIfStuck: true });
          if (ready !== "ready") {
            throw new MuseFailure(
              ready === "signed-out"
                ? "账号会话已失效。"
                : `页面未就绪（${ready}）。`,
              {
                code: "PAGE_NOT_READY",
                kind: ready === "signed-out" ? FAILURE.SIGNED_OUT : FAILURE.SHARED,
                stage: "quota",
                pageStuck: page.lastReadyDiagnostic?.pageStuck === true,
                diagnosticTail: formatReadyDiagnostic(page.lastReadyDiagnostic),
              },
            );
          }
          const gate = await this.#resolveProfileGate(page, accountId, {
            connection,
            phase: "pre-send",
            deadline: Date.now() + 12_000,
          });
          if (gate.blocked) {
            throw new MuseFailure(PROFILE_GATE_PRE_SEND_MESSAGE, {
              code: "PROFILE_NAME_REQUIRED",
              kind: FAILURE.SHARED,
              stage: "quota",
            });
          }
          const result = await page.readQuota({ timeoutMs: config.quotaTimeoutSeconds * 1000 });
          if (!result.identity && (verifyIdentity || !isIdentityConfirmed(this.#accounts.get(accountId)))) {
            const metaIdentity = await readMetaAccountIdentity(connection, { timeoutMs: 12_000 }).catch(() => undefined);
            if (metaIdentity) result.identity = metaIdentity;
          }
          return result;
        },
      );
      const current = this.#accounts.get(accountId);
      const hasStoredIdentity = current?.identity !== undefined;
      const unconfirmedStoredIdentity = hasStoredIdentity && !isIdentityConfirmed(current);

      // Evidence-based attribution guard:
      // 1) A read that required live identity verification failed to confirm
      //    identity -> never persist the fresh quota, never update measured
      //    cost, never lift cooldown, and revoke confirmation on the slot.
      if (verifyIdentity && !parsed.identity) {
        this.#accounts.update(accountId, this.#unconfirmIdentityPatch(accountId));
        return attachQuotaVerification(
          pickPublicQuota({
            ok: false,
            code: "IDENTITY_UNCONFIRMED",
            error: `无法确认账号槽位「${safeAccountLabel(current?.label ?? accountId)}」（${accountId}）当前的真实登录身份，已停止归属本次额度读数。`,
          }),
          { identityVerified: false },
        );
      }
      // 2) An ordinary/background read that got no identity proof while the
      //    slot already holds an unconfirmed identity or has a verified read
      //    queued behind it -> do not overwrite the slot's stored quota.
      if (!verifyIdentity && !parsed.identity && (unconfirmedStoredIdentity || this.#quotaVerifiedInFlight.has(accountId))) {
        return attachQuotaVerification(
          pickPublicQuota({
            ok: false,
            code: "IDENTITY_UNCONFIRMED",
            error: "当前槽位真实身份尚未确认，已跳过归属本次后台额度读数。",
          }),
          { identityVerified: false },
        );
      }

      const at = Date.now();
      // Never inherit a previous cycle's `resetAt` into a fresh reading.
      const resetAt = validResetAt(parsed.resetAt);
      const quota = pickPublicQuota({
        ok: true,
        usedPct: parsed.usedPct,
        scope: parsed.scope ?? "weekly",
        plan: parsed.plan,
        reset: parsed.reset,
        resetAt,
        extraUsedPct: parsed.extraUsedPct,
        extraLeft: parsed.extraLeft,
        extraExpires: parsed.extraExpires,
        at,
      });
      const verification = parsed.identity
        ? { identityVerified: true, verifiedIdentityKey: identityKey(parsed.identity) }
        : { identityVerified: false };
      const beforeIdentityKey = identityKey(current?.identity);
      const idPatch = parsed.identity
        ? this.#identityPatch(accountId, parsed.identity, { confirmed: true, resetQuotaOnSwitch: false })
        : {};
      const afterIdentityKey = identityKey(idPatch.identity ?? current?.identity);
      const switched = Boolean(beforeIdentityKey && afterIdentityKey && beforeIdentityKey !== afterIdentityKey);
      const previous = switched ? undefined : this.#quotaCache.get(accountId);
      this.#quotaCache.set(accountId, { quota, at });
      this.#accounts.update(accountId, {
        ...idPatch,
        quota: {
          usedPct: parsed.usedPct,
          scope: quota.scope,
          plan: parsed.plan,
          reset: parsed.reset,
          resetAt,
          extraUsedPct: parsed.extraUsedPct,
          extraLeft: parsed.extraLeft,
          extraExpires: parsed.extraExpires,
          at,
          stale: false,
          error: undefined,
        },
      });
      this.#recordMeasuredCost(previous, quota);
      return attachQuotaVerification({ ...quota }, verification);
    } catch (error) {
      const failure = asFailure(error, { stage: "quota" });
      const previous = this.#quotaCache.get(accountId)?.quota ?? this.#accounts.get(accountId)?.quota;
      const now = Date.now();
      const previousResetAt = validResetAt(previous?.resetAt);
      const hasPreviousReading = previous?.usedPct !== undefined;
      // Preserve the timestamp of the last successful reading: a failed refresh
      // must never overwrite `quota.at` with `now`, or an expired bare-date
      // reading would look freshly measured in the current year.
      const readingAt =
        hasPreviousReading && typeof previous?.at === "number" && Number.isFinite(previous.at) && previous.at > 0
          ? previous.at
          : undefined;
      const quota = pickPublicQuota({
        ok: false,
        error: failure.message,
        usedPct: previous?.usedPct,
        plan: previous?.plan,
        reset: previous?.reset,
        resetAt: previousResetAt,
        extraUsedPct: previous?.extraUsedPct,
        extraLeft: previous?.extraLeft,
        extraExpires: previous?.extraExpires,
        at: readingAt,
        stale: hasPreviousReading,
      });
      this.#quotaCache.set(accountId, { quota, at: now });
      this.#accounts.update(accountId, {
        quota: {
          usedPct: quota.usedPct,
          plan: quota.plan,
          reset: quota.reset,
          resetAt: previousResetAt,
          extraUsedPct: quota.extraUsedPct,
          extraLeft: quota.extraLeft,
          extraExpires: quota.extraExpires,
          at: readingAt,
          stale: quota.stale,
          error: failure.message,
        },
      });
      if (failure.kind === FAILURE.SIGNED_OUT) {
        this.#accounts.update(accountId, {
          status: ACCOUNT_STATUS.NEEDS_LOGIN,
          statusReason: "读取额度时页面显示登录入口",
          ...this.#unconfirmIdentityPatch(accountId),
        });
      }
      if (isPageStuck(failure)) {
        // A quota read must not extend a browser's life — but leaving a
        // wedged page running hands it to the next generation. Closing is
        // the opposite of extending its life.
        await this.#browser.close(accountId, { reason: "额度读取时页面卡死，回收浏览器" }).catch(() => {});
      }
      return quota;
    }
  }
  /**
   * The composer pill's answer.
   *
   * Which account it reports on is a rule, not a default (G2, A4, A20):
   *
   *   - **While a task runs**, it reports the account that task is actually
   *     using. A request may start on the hand-picked account and switch to a
   *     spare when the preferred one is signed out; showing the hand-picked one
   *     then would display A's balance while B is being charged.
   *   - **While idle**, it reports the hand-picked account, so the number the
   *     user sees is what the next request will spend.
   *
   * The read is gated on the queue: it only happens when no task holds the page,
   * and it runs inside `runExclusive` so a forced refresh cannot interleave with
   * a generation (A20). While busy there is no page action at all — only the
   * cached figure for that account, marked stale.
   */
  async quotaView({ accountId, force = false, allowLaunch = false, expectedAccount } = {}) {
    const accounts = this.#accounts.list();
    const busy = this.busy;
    const activeAccountId = busy?.accountId;
    const preferred =
      accountId ?? activeAccountId ?? this.#accounts.selectedId ?? this.#accounts.selected()?.id;
    const account = preferred === undefined ? undefined : this.#accounts.get(preferred);
    const expectedIdentityKey = this.#requestedIdentityKey(expectedAccount, account);
    const total = accounts.length;
    const base = {
      show: this.settings().showQuotaInComposer !== false,
      account: account === undefined ? undefined : { id: account.id, label: account.label },
      accountCount: total,
      showLabel: total > 1,
      busy: busy === undefined ? undefined : busy.label,
      duringTask: busy !== undefined && activeAccountId !== undefined,
    };
    if (account === undefined) {
      return { ...base, ok: false, status: "no-account", text: "待刷新", reason: "还没有 Muse 账号" };
    }
    const quotaReadBusy =
      this.#quotaInFlight.has(account.id) || this.#quotaVerifiedInFlight.has(account.id);
    if (busy !== undefined && !(expectedIdentityKey && quotaReadBusy)) {
      const cached = this.#quotaCache.get(account.id);
      if (cached !== undefined) {
        const cachedResetAt = validResetAt(cached.quota.resetAt);
        const cachedReadingAt =
          typeof cached.quota.at === "number" && Number.isFinite(cached.quota.at) && cached.quota.at > 0
            ? cached.quota.at
            : cached.quota.ok === true
              ? cached.at
              : undefined;
        return {
          ...base,
          ok: true,
          cached: true,
          status: cached.quota.ok ? "cached" : "cached-error",
          usedPct: cached.quota.usedPct,
          plan: normalizePlanLabel(cached.quota.plan),
          reset: cached.quota.reset,
          ...(cachedResetAt !== undefined ? { resetAt: cachedResetAt } : {}),
          ...(cachedReadingAt !== undefined ? { at: cachedReadingAt } : {}),
          stale: true,
          reason: "页面正被生成任务占用，显示上次读取结果",
        };
      }
      return { ...base, ok: false, status: "pending", text: "待刷新", reason: "页面正被生成任务占用" };
    }
    if (account.status === ACCOUNT_STATUS.NEW || account.status === ACCOUNT_STATUS.NEEDS_LOGIN) {
      return {
        ...base,
        ok: false,
        status: "signed-out",
        text: "待刷新",
        reason: account.status === ACCOUNT_STATUS.NEW ? "账号尚未登录" : "账号需要重新登录",
      };
    }
    const requireLiveIdentity = Boolean(expectedIdentityKey && this.#browser.isRunning(account.id));
    const quota = await this.readQuota(account.id, {
      force,
      allowLaunch,
      verifyIdentity: requireLiveIdentity,
    });
    if (requireLiveIdentity) {
      const verification = readQuotaVerification(quota);
      if (quota.code === "IDENTITY_UNCONFIRMED" || verification?.identityVerified !== true) {
        throw new MuseFailure(
          `无法确认账号槽位「${safeAccountLabel(account.label)}」（${account.id}）当前的真实登录身份，已停止返回额度。请在设置页重新核实账号后再试。`,
          { code: "IDENTITY_UNCONFIRMED", kind: FAILURE.INVALID, stage: "quota" },
        );
      }
      if (verification?.verifiedIdentityKey !== expectedIdentityKey) {
        throw new MuseFailure(
          `账号槽位「${safeAccountLabel(account.label)}」（${account.id}）当前登录的 Muse 账号已发生变化，与本次指定的账号不一致，已停止返回额度。请在设置页核对账号后再试。`,
          { code: "IDENTITY_MISMATCH", kind: FAILURE.INVALID, stage: "quota" },
        );
      }
    }
    return {
      ...base,
      ...pickPublicQuota(quota),
      offline: quota.status === "no-window",
      status: quota.ok ? (quota.stale ? "stale" : "ok") : quota.status === "no-window" ? "pending" : "error",
    };
  }

  /* ---------------- generation ---------------- */

  /**
   * Turn reference arguments into local files.
   *
   * `DOM.setFileInputFiles` reads from the filesystem, so an attachment id or a
   * data URL has to be written down first. Each task gets its own upload
   * directory under `media/refs-<taskId>/`, which makes cleanup exact.
   */
  async materializeReferences(values, dir) {
    if (values === undefined || values.length === 0) return { files: [], sources: new Set() };
    const files = [];
    const sources = new Set();
    try {
      mkdirSync(this.mediaDir(), { recursive: true });
      mkdirSync(dir);
      this.#activeRefDirs.add(dir);
      for (let index = 0; index < values.length; index += 1) {
        const resolved = await this.#resolveReference(values[index], dir, index);
        files.push(resolved.path);
        if (resolved.source !== undefined) sources.add(resolved.source);
      }
    } catch (cause) {
      throw new MuseFailure(`参考图准备失败，本次未发送。${cause instanceof Error ? cause.message : String(cause)}`, {
        code: cause.code ?? "REFERENCE_UNREADABLE", kind: FAILURE.ATTACHMENT_INCOMPLETE, stage: "prepare", cause,
      });
    }
    return { files, sources };
  }

  async #resolveReference(value, dir, index) {
    if (value?.attachmentId) return this.#readAttachmentTo(value, dir, index);
    const raw = typeof value === "string" ? value.trim() : "";
    if (raw === "") {
      throw new MuseFailure(`第 ${index + 1} 个参考图是空字符串。`, {
        code: "INVALID_ARGS",
        kind: FAILURE.INVALID,
      });
    }

    if (raw.startsWith("data:")) {
      const comma = raw.indexOf(",");
      if (comma === -1) {
        throw new MuseFailure(`第 ${index + 1} 个参考图是无效的 data URL。`, {
          code: "INVALID_ARGS",
          kind: FAILURE.INVALID,
        });
      }
      const head = raw.slice(5, comma);
      const payload = raw.slice(comma + 1);
      const mime = head.split(";")[0] || "image/png";
      const bytes = head.includes(";base64")
        ? Buffer.from(payload, "base64")
        : Buffer.from(decodeURIComponent(payload), "binary");
      if (bytes.length === 0) {
        throw new MuseFailure(`第 ${index + 1} 个参考图解码后为空。`, {
          code: "INVALID_ARGS",
          kind: FAILURE.INVALID,
        });
      }
      const ext = MEDIA_EXT[mime] ?? ".png";
      const path = join(dir, `reference-${index + 1}${ext}`);
      writeFileSync(path, bytes);
      return { path, source: raw };
    }

    const fileUrl = raw.startsWith("file://");
    const path = fileUrl ? fileURLToPath(raw) : raw;
    if (existsSync(path)) {
      if (!statSync(path).isFile()) throw new MuseFailure(`第 ${index + 1} 个参考图不是普通文件。`, {
        code: "REFERENCE_UNREADABLE", kind: FAILURE.ATTACHMENT_INCOMPLETE,
      });
      // Freeze the submitted bytes and filename while this request waits for the page.
      const localDir = join(dir, `local-${index + 1}`);
      mkdirSync(localDir);
      const copy = join(localDir, basename(path));
      copyFileSync(path, copy);
      // Windows copies the source's read-only flag. Only change our private copy.
      if (process.platform === "win32") chmodSync(copy, 0o600);
      return { path: copy, source: raw };
    }
    if (fileUrl) {
      throw new MuseFailure(`第 ${index + 1} 个参考图不存在：${path}`, {
        code: "REFERENCE_MISSING",
        kind: FAILURE.ATTACHMENT_INCOMPLETE,
      });
    }

    if (raw.startsWith("sha256:")) {
      throw new MuseFailure(`在当前对话中找不到第 ${index + 1} 张图片附件（${raw}）。请重新附上图片，或传入本机文件路径。`, {
        code: "REFERENCE_MISSING", kind: FAILURE.ATTACHMENT_INCOMPLETE,
      });
    }

    throw new MuseFailure(
      `第 ${index + 1} 个参考图无法读取：既不是本机路径，也不是可用的附件（${raw.slice(0, 80)}）。`,
      { code: "REFERENCE_UNREADABLE", kind: FAILURE.ATTACHMENT_INCOMPLETE },
    );
  }

  async #readAttachmentTo(ref, dir, index) {
    const attachments = this.#attachments;
    if (typeof attachments?.readImage !== "function") {
      throw new MuseFailure("当前 DSH 未提供图片附件读取服务，请传入本机文件路径。", {
        code: "NO_ATTACHMENTS", kind: FAILURE.ATTACHMENT_INCOMPLETE,
      });
    }
    let stored;
    try {
      stored = await attachments.readImage(ref);
    } catch (cause) {
      const reason = cause?.code === "ATTACHMENT_NOT_FOUND" ? "在 DSH 附件库中已不存在"
        : cause?.code === "ATTACHMENT_CORRUPT" ? "未通过 DSH 的内容或元数据校验"
        : `读取失败（${cause?.code || cause?.message || "未知原因"}）`;
      throw new MuseFailure(`第 ${index + 1} 张图片附件${reason}。请重新附上图片，或传入本机文件路径。`, {
        code: "REFERENCE_UNREADABLE", kind: FAILURE.ATTACHMENT_INCOMPLETE, cause,
      });
    }
    const path = join(dir, `reference-${index + 1}${MEDIA_EXT[stored.ref.mediaType]}`);
    writeFileSync(path, stored.data);
    return { path, source: ref.attachmentId };
  }

  /** Store an image result through the Host attachment service. */
  async persistImage(result, size) {
    const attachments = this.#attachments;
    if (attachments === undefined) {
      throw new MuseFailure(
        "这个 DSH 没有提供附件服务，图片无法在对话里显示。结果已保存到插件媒体目录。",
        { code: "NO_ATTACHMENTS", kind: FAILURE.SHARED },
      );
    }
    const mediaType = result.mime.startsWith("image/") ? result.mime : "image/png";
    const limits = attachments.imageLimits;
    if (!limits.mediaTypes.includes(mediaType)) {
      throw new MuseFailure(`当前 DSH 不支持保存 ${mediaType} 图片。`, {
        code: "UNSUPPORTED_MEDIA",
        kind: FAILURE.SHARED,
      });
    }
    const data = readFileSync(result.path);
    const ref = await attachments.saveImage({
      data,
      mediaType,
      name: (size ? `muse-${size.replace(":", "x")}-${result.taskId}` : `muse-${result.taskId}`) +
        (result.outputNumber ? "-" + result.outputNumber : ""),
    });
    if (!nonEmpty(ref?.attachmentId)) throw new Error("DSH 未返回有效的图片附件编号。");
    return {
      attachmentId: String(ref.attachmentId),
      mediaType: ref.mediaType,
      bytes: ref.bytes,
      width: ref.width,
      height: ref.height,
      ...(ref.name === undefined ? {} : { name: ref.name }),
    };
  }

  /**
   * The one media task path for images and videos.
   *
   * The account loop is the G5 table in code. Each iteration is one account's
   * whole attempt; the journal is written before the send, and every exit that
   * left a request possibly in flight records `unknown` and forbids a retry.
   */
  async runMediaTask({ kind, prompt, references, continueFromTaskId, sessionId, account, expectedCount, roundIndex, requestKey, durableKey, constrainedRevision, parentRoundConstraint }) {
    const config = this.settings();
    if (typeof prompt !== "string" || prompt.trim() === "") {
      throw new MuseFailure("prompt 必填，且必须是非空字符串。", {
        code: "INVALID_ARGS",
        kind: FAILURE.INVALID,
      });
    }
    /**
     * Video accepts several reference images.
     *
     * This used to be capped at one, on the assumption that video took a
     * "first frame" and nothing else. The composer's own file input accepts many
     * (`multiple`, no `accept` filter), a measured ten uploads were all accepted
     * with no warning, and searching the client bundles for any count guard found
     * none — so the cap was the plugin's invention, not Muse's.
     *
     * What Muse does *with* several images in a video prompt is not documented and
     * cannot be established without spending a generation, so the tool description
     * says exactly that: a first image is treated as the starting frame, and any
     * others may or may not be honoured as style/subject references. The ceiling
     * here only guards against a runaway upload, not a product limit.
     */
    const referenceCeiling = kind === "video" ? MAX_VIDEO_REFERENCES : MAX_IMAGE_REFERENCES;
    if (references !== undefined && references.length > referenceCeiling) {
      throw new MuseFailure(
        `一次最多 ${referenceCeiling} 张参考图，收到 ${references.length} 张。` +
          (kind === "video" ? "Muse 界面本身不限数量，这个上限只是防止误传过多。" : ""),
        { code: "INVALID_ARGS", kind: FAILURE.INVALID },
      );
    }

    /**
     * Pick the account whose allowance expires soonest.
     *
     * The weekly allowance is lost at its reset whether or not it was spent, and
     * the extra allowance never expires — so the weekly quota closest to being
     * thrown away is the one most worth spending. `rankAccounts` orders by reset
     * day, then by usage, then by the user's pick, then by idle time.
     *
     * The hand-picked account is no longer forced to the front: choosing one that
     * resets two weeks out while another resets tomorrow would waste the nearer
     * allowance. The pick still settles ties, and the result always names the
     * account that actually ran.
     */
    let parent;
    let chosen;
    const requested = this.accountForRequest(account);
    const selected = this.#threads.selected(sessionId);
    const trimmedContinueFrom = typeof continueFromTaskId === "string" ? continueFromTaskId.trim() : continueFromTaskId;
    if (constrainedRevision) {
      const requestedParent = trimmedContinueFrom ? this.#tasks.get(trimmedContinueFrom) : undefined;
      if (requestedParent?.state !== TASK_STATE.DELIVERED || !requestedParent.prompt ||
          !museThreadUrl(requestedParent.threadUrl) || !requestedParent.turn) {
        throw new MuseFailure("找不到可续改的作品记录。旧版生成的作品可在原 Muse 对话里修改，图片也可作为参考图重新上传。", {
          code: "REVISION_UNAVAILABLE", kind: FAILURE.INVALID,
        });
      }
      if (selected && (selected.threadUrl !== requestedParent.threadUrl || selected.accountId !== requestedParent.accountId)) {
        throw new MuseFailure("当前输入框固定了其他 Muse 对话，与受限指令要续改的作品不一致；请取消固定对话或另发一条用户消息。", {
          code: "INVALID_ARGS", kind: FAILURE.INVALID,
        });
      }
      if (requestedParent.kind !== "image") {
        throw new MuseFailure("受限生图指令中的续改只能基于已交付的图片任务；如需处理其他作品，请另发一条用户消息。", {
          code: "INVALID_ARGS", kind: FAILURE.INVALID,
        });
      }
      if (constrainedRevision === "follow-up") {
        const parentRound = requestedParent.roundIndex;
        const expectedParentKey =
          parentRoundConstraint?.userId &&
          Number.isSafeInteger(parentRound) &&
          parentRound >= 1 &&
          parentRound <= parentRoundConstraint.maxRound
            ? roundRequestKey(parentRoundConstraint.userId, parentRound)
            : undefined;
        if (!expectedParentKey || requestedParent.requestKey !== expectedParentKey) {
          throw new MuseFailure("受限生成指令中的续改只能基于本条消息已交付的原图任务；如需续改其他历史作品，请另发一条用户消息。", {
            code: "INVALID_ARGS", kind: FAILURE.INVALID,
          });
        }
      }
    }
    if (selected) {
      parent = { ...selected, selected: true };
      chosen = this.#accounts.get(selected.accountId);
      if (!chosen) throw new MuseFailure("所选 Muse 对话的账号已移除，请在输入框旁重新选择对话。", {
        code: "REVISION_UNAVAILABLE", kind: FAILURE.INVALID,
      });
    } else if (trimmedContinueFrom !== undefined) {
      parent = this.#tasks.get(trimmedContinueFrom);
      if (parent?.state !== TASK_STATE.DELIVERED || !parent.prompt ||
          !museThreadUrl(parent.threadUrl) || !parent.turn) {
        throw new MuseFailure("找不到可续改的作品记录。旧版生成的作品可在原 Muse 对话里修改，图片也可作为参考图重新上传。", {
          code: "REVISION_UNAVAILABLE", kind: FAILURE.INVALID,
        });
      }
      chosen = this.#accounts.get(parent.accountId);
      if (!chosen) throw new MuseFailure("原作品的 Muse 账号已移除，无法打开原对话。", {
        code: "REVISION_UNAVAILABLE", kind: FAILURE.INVALID,
      });
    } else if (requested !== undefined) {
      chosen = requested;
    } else {
      const preferred = this.preferredAccount();
      chosen = rankAccounts(this.#accounts.list(), {
        preferredId: preferred.id, now: Date.now(),
      }).ordered[0] ?? preferred;
    }
    if (parent && requested && requested.id !== chosen.id) {
      throw new MuseFailure(
        `这条 Muse 对话属于「${safeAccountLabel(chosen.label)}」（${chosen.id}），你指定了「${safeAccountLabel(requested.label)}」（${requested.id}）。请用原账号续改，或另开新作品。`,
        { code: "REVISION_ACCOUNT_MISMATCH", kind: FAILURE.INVALID },
      );
    }

    const expectedIdentityKey = this.#requestedIdentityKey(account, requested);
    const id = TaskStore.newId();
    const refDir = join(this.mediaDir(), `refs-${id}`);
    const request = { id, expectedCount, roundIndex, requestKey, durableKey };
    this.#imageRequests.reserve(request, this.#tasks);
    const ready = this.materializeReferences(references, refDir).then(inputs => ({
      inputs,
      task: this.#tasks.create({
        ...request,
        kind,
        accountId: chosen.id,
        accountLabel: chosen.label,
        ...this.#taskIdentityFields(chosen),
        parentTaskId: parent?.id,
        prompt,
        references: (references ?? [])
          .map(entry => typeof entry === "string"
            ? (entry.startsWith("data:") ? undefined : basename(entry))
            : (entry.name ? basename(entry.name) : entry.attachmentId))
          .filter(Boolean),
      }),
    }));

    // Reserve the page in submission order, even when attachment reads finish out of order.
    const execution = this.runExclusive(
      `${kind === "video" ? "生视频" : "生图"} ${id}`,
      async () => {
        const { inputs, task } = await ready;
        try {
          return await this.#runAccountLoop({
            kind,
            prompt,
            inputs,
            preferred: chosen,
            task,
            parent,
            expectedIdentityKey,
            config: parent || requested ? { ...config, maxAccountsPerTask: 1 } : config,
          });
        } catch (error) {
          // The floor for an exit that journaled nothing. It must never
          // *downgrade* a record that already says a request may be upstream:
          // `possibly-sent` and `accepted` are exactly the states where G5
          // forbids reporting a failure, because the user would resubmit.
          const current = this.#tasks.get(task.id);
          const stillOpen =
            current !== undefined &&
            (current.state === TASK_STATE.QUEUED || current.state === TASK_STATE.RUNNING);
          if (stillOpen) {
            const failure = asFailure(error, { stage: "generate" });
            this.#tasks.update(task.id, { state: TASK_STATE.FAILED, note: failure.message });
          }
          throw error;
        }
      },
      { accountId: chosen.id },
    );
    try {
      // A local rejection reaches the tool even if another generation holds the page.
      const [, result] = await Promise.all([ready, execution]);
      return result;
    } finally {
      if (requestKey) {
        try { this.#imageRequests.finish(request, this.#tasks.get(id)); }
        catch (error) { this.#log(`任务 ${id} 未能释放未发送的轮次：${error}`); }
      }
      if (this.#activeRefDirs.delete(refDir)) {
        try { await this.#removeInactiveRefDir(refDir); }
        catch (error) { this.#log(`无法清理任务 ${id} 的临时参考图：${error}`); }
      }
    }
  }

  /**
   * The G5 account loop: try the preferred account, switch only on proof.
   *
   * The switch condition is deliberately narrow. G5's table allows a second
   * account for exactly one reason — the preferred account's authenticated check
   * says it is signed out — and its quota section says a limit or an exhaustion
   * **stops the task**. Anything else (a cooldown, a shared network fault, an
   * unreadable page) ends the attempt on that account and never spends somebody
   * else's quota on the same prompt.
   */
  async #runAccountLoop({ kind, prompt, inputs, preferred, task, config, parent, expectedIdentityKey }) {
    const attempted = [preferred.id];
    let account = preferred;
    let lastFailure;

    for (;;) {
      /**
       * Re-read the account before every decision.
       *
       * `preferred` came from `preferredAccount()`, which returns a *clone* of the store row.
       * A queued task therefore carried the state it had when it was enqueued, so a cooldown
       * recorded while it waited was invisible to it — measured: a second task on one account
       * sent a request after the first had earned a 120-second 429 cooldown, while a third task
       * created afterwards was correctly refused. The gap only shows under contention, which is
       * exactly when spending a request is most expensive.
       *
       * Reading the store each turn costs nothing and makes every exit condition current:
       * cooldown, sign-out, disablement.
       */
      const fresh = this.#accounts.get(account.id);
      if (!fresh) throw new MuseFailure("排队期间账号已移除，本次没有发送。", {
        code: parent ? "REVISION_UNAVAILABLE" : "UNKNOWN_ACCOUNT", kind: FAILURE.INVALID,
      });
      account = fresh;
      const verdict = eligibility(account);

      if (!verdict.usable && !verdict.needsRecheck) {
        lastFailure = this.#unavailableFailure(account, verdict);
        if (verdict.maySwitch === true) {
          const next = this.#nextAccount(attempted, config.maxAccountsPerTask);
          if (next !== undefined) {
            account = next;
            attempted.push(account.id);
            this.#retargetQueue(task.id, account);
            this.#tasks.update(task.id, {
              state: TASK_STATE.QUEUED,
              accountId: account.id,
              accountLabel: account.label,
              ...this.#taskIdentityFields(account),
              attempted,
            });
            continue;
          }
        }
        this.#tasks.update(task.id, { state: TASK_STATE.FAILED, note: lastFailure.message });
        throw this.#exhausted(lastFailure, attempted, verdict);
      }

      this.#tasks.update(task.id, {
        state: TASK_STATE.RUNNING,
        accountId: account.id,
        accountLabel: account.label,
        ...this.#taskIdentityFields(account),
        attempted,
      });
      this.#retargetQueue(task.id, account);

      try {
        if (verdict.needsRecheck) {
          /**
           * A cooldown's deadline passing means "may be re-checked", never "is
           * recovered".
           *
           * G5: "恢复时间到达只意味着可重新校验，恢复可用须以校验结果为准". So the
           * re-check has two halves, and both are required before a send:
           *
           *   1. the session still works (otherwise this is a sign-out), and
           *   2. the usage panel no longer reports the limit (otherwise the
           *      cooldown simply stays, with a refreshed deadline if the panel
           *      now names one).
           *
           * Skipping step 2 is what let an unknown-deadline account clear its
           * cooldown on a passing sign-in and submit into a live limit (A17).
           */
          const verified = await this.verifyAccount(account.id, {
            visible: !config.headlessAfterLogin,
            allowLaunch: true,
          });
          if (!verified.ok) {
            if (verified.verdict === "signed-out") {
              lastFailure = new MuseFailure(`账号 ${safeAccountLabel(account.label)} 需要重新登录。`, {
                code: "SIGNED_OUT",
                kind: FAILURE.SIGNED_OUT,
                stage: "select",
              });
              const next = this.#nextAccount(attempted, config.maxAccountsPerTask);
              if (next !== undefined) {
                account = next;
                attempted.push(account.id);
                this.#retargetQueue(task.id, account);
                this.#tasks.update(task.id, {
                  attempted,
                  accountId: account.id,
                  accountLabel: account.label,
                  ...this.#taskIdentityFields(account),
                });
                continue;
              }
              this.#tasks.update(task.id, { state: TASK_STATE.FAILED, note: lastFailure.message });
              throw this.#exhausted(lastFailure, attempted);
            }
            // A re-check that could not confirm the session proves nothing about
            // this account, so it neither cools it nor moves the task elsewhere.
            lastFailure = new MuseFailure(
              `账号 ${safeAccountLabel(account.label)} 的会话无法确认（${verified.verdict}）。`,
              { code: "SESSION_UNKNOWN", kind: FAILURE.SHARED, stage: "select" },
            );
            this.#tasks.update(task.id, { state: TASK_STATE.FAILED, note: lastFailure.message });
            throw lastFailure;
          }

          const recovered = await this.#recheckQuotaRecovered(account, config);
          if (!recovered.ok) {
            // Still limited (or unreadable): the cooldown stands, the task stops,
            // and nothing is sent. No other account is tried — a limit is a stop
            // condition, not a redirect.
            lastFailure = recovered.failure;
            this.#tasks.update(task.id, { state: TASK_STATE.FAILED, note: lastFailure.message });
            throw this.#quotaFailure(
              lastFailure,
              account,
              recovered.reset === undefined ? { note: "（额度面板未能确认已恢复）" } : recovered.reset,
            );
          }
        }

        const result = await this.#attemptOnAccount({
          kind,
          prompt,
          inputs,
          account,
          task,
          config,
          parent,
          expectedIdentityKey,
        });
        try {
          this.#accounts.update(account.id, { lastUsedAt: Date.now(), status: ACCOUNT_STATUS.READY });
        } catch (error) {
          this.#log(`任务 ${task.id} 已交付，账号 ${account.id} 的最近使用记录保存失败：${error}`);
        }
        /**
         * Say which account ran, and why, in the result itself.
         *
         * The account is chosen by "whose weekly allowance expires soonest", not
         * by the user's selection, so a task can legitimately spend an account
         * other than the highlighted one. Leaving that implicit would mean the
         * user spends quota on an account they did not expect, with no way to
         * notice. `accountReason` explains the choice in one sentence.
         */
        return {
          ...result,
          taskId: task.id,
          account: { id: account.id, label: safeAccountLabel(account.label) },
          accountReason: parent ? "沿用原作品的 Muse 账号和对话。" : this.#explainChoice(account, preferred),
        };
      } catch (error) {
        const failure = asFailure(error, { stage: "generate" });
        lastFailure = failure;

        // ---- exits that must not be retried on another account ----

        if (failure.code === "MEDIA_SAVE_FAILED") {
          try {
            this.#tasks.update(task.id, { state: TASK_STATE.GENERATED_UNSAVED, note: failure.message });
          } catch (journalError) {
            // A full disk can also prevent the journal write. Preserve the recovery instructions.
            this.#log(`任务 ${task.id} 的保存失败记录未能写入：${journalError}`);
          }
          throw failure;
        }
        if (failure.code === "OUTCOME_UNKNOWN" || failure.kind === FAILURE.TIMEOUT) {
          this.#tasks.update(task.id, { state: TASK_STATE.UNKNOWN, note: failure.message });
          throw failure;
        }
        if (failure.kind === FAILURE.QUOTA_EXHAUSTED) {
          const reset = await this.#recordQuotaCooldown(account, failure, config);
          this.#tasks.update(task.id, { state: TASK_STATE.FAILED, note: `${failure.message}${reset.note}` });
          throw this.#quotaFailure(failure, account, reset);
        }
        if (failure.kind === FAILURE.RATE_LIMITED) {
          /**
           * A rate limit keeps its own deadline.
           *
           * Two things were wrong before. The retry instant the message named was
           * thrown away (`resetAt: undefined`), so the cooldown had no expiry; and
           * the later re-check looked at the **weekly** panel, which is a different
           * limit entirely — a healthy 19% there was read as "recovered" and the
           * task resumed into a limit that had never lifted (A17).
           *
           * Now the parsed instant is stored, and an unknown one stays
           * `usableUntil: undefined`, meaning "re-check required, no automatic
           * expiry" — which is the honest state for a limit that named nothing.
           */
          const retryAt = failure.retryAt;
          this.#accounts.update(
            account.id,
            cooldownPatch({
              reason: "上游限流",
              resetAt: retryAt,
              raw: failure.message,
            }),
          );
          if (retryAt !== undefined) this.#rateLimitRetries.set(account.id, retryAt);
          this.#tasks.update(task.id, { state: TASK_STATE.FAILED, note: failure.message });
          throw this.#quotaFailure(failure, account, {
            note:
              retryAt === undefined
                ? "（限流没有给出可用的重试时刻）"
                : `（限流给出重试时刻：${new Date(retryAt).toLocaleString()}）`,
            resetAt: retryAt,
            raw: failure.message,
          });
        }
        if (failure.kind === FAILURE.ATTACHMENT_INCOMPLETE || failure.kind === FAILURE.INVALID) {
          this.#tasks.update(task.id, { state: TASK_STATE.FAILED, note: failure.message });
          throw failure;
        }

        // ---- signed out: the one case that may use a second account ----

        if (failure.kind === FAILURE.SIGNED_OUT) {
          this.#accounts.update(account.id, {
            status: ACCOUNT_STATUS.NEEDS_LOGIN,
            statusReason: failure.message,
            ...this.#unconfirmIdentityPatch(account.id),
          });
          if (maySwitchAccount(failure, attempted, config.maxAccountsPerTask)) {
            const next = this.#nextAccount(attempted, config.maxAccountsPerTask);
            if (next !== undefined) {
              account = next;
              attempted.push(account.id);
              this.#retargetQueue(task.id, account);
              this.#tasks.update(task.id, {
                attempted,
                accountId: account.id,
                accountLabel: account.label,
                ...this.#taskIdentityFields(account),
              });
              continue;
            }
          }
          this.#tasks.update(task.id, { state: TASK_STATE.FAILED, note: failure.message });
          throw this.#exhausted(failure, attempted);
        }

        // ---- shared fault: end the attempt, change no account's health ----

        this.#tasks.update(task.id, { state: TASK_STATE.FAILED, note: failure.message });
        if (isBrowserGone(error)) {
          await this.#browser.close(account.id, { reason: "任务中浏览器失联" }).catch(() => {});
        } else if (isPageStuck(failure)) {
          // The transport survived but the shell did not, and the failure is
          // explicitly marked stuck (a pre-send wait ended in no-composer).
          // Keeping this browser would hand the identical dead page to the
          // next attempt — a reused page on the muse.ai origin is not
          // re-navigated — so release the process now and let the next
          // operation reopen it. The profile and sign-in are untouched.
          await this.#browser.close(account.id, { reason: "页面卡死，回收浏览器" }).catch(() => {});
        }
        throw failure;
      }
    }
  }

  /** One account's whole attempt, from page open to media bytes. */
  async #attemptOnAccount({ kind, prompt, inputs: { files, sources }, account, task, config, parent, expectedIdentityKey }) {
    // Hold the binding from before any session refresh throughout this attempt.
    const expectedFingerprint = parent?.accountIdentityKey ?? this.#taskIdentityFields(account).accountIdentityKey;
    const revision = parent ? { threadUrl: museThreadUrl(parent.threadUrl), turn: parent.turn } : undefined;
    if (revision && parent.messageId && !parent.selected) revision.messageId = parent.messageId;

    return this.#browser.withPage(
      account.id,
      { visible: !config.headlessAfterLogin, url: revision?.threadUrl ?? THREAD_URL, timeoutMs: 60_000 },
      async (rawPage, connection) => {
        const page = new MusePage(rawPage, this.#log);
        // Pre-send: this wait may reload a persistently composer-less page
        // once. Nothing has been sent yet, so the reload cannot duplicate a
        // submission; waits after the send boundary never opt in.
        const ready = await page.waitReady({ timeoutMs: 45_000, reloadIfStuck: true });
        if (ready === "signed-out") {
          throw new MuseFailure(`账号 ${safeAccountLabel(account.label)} 的会话已失效，需要重新登录。`, {
            code: "SIGNED_OUT",
            kind: FAILURE.SIGNED_OUT,
            stage: "select",
          });
        }
        if (ready !== "ready") {
          throw new MuseFailure(`页面没有就绪（${ready}），本次尝试结束。`, {
            code: "PAGE_NOT_READY",
            kind: FAILURE.SHARED,
            stage: "prepare",
            pageStuck: page.lastReadyDiagnostic?.pageStuck === true,
            diagnosticTail: formatReadyDiagnostic(page.lastReadyDiagnostic),
          });
        }

        const session = await page.checkSession();
        if (session.verdict === "signed-out") {
          throw new MuseFailure(`账号 ${safeAccountLabel(account.label)} 的会话已失效，需要重新登录。`, {
            code: "SIGNED_OUT",
            kind: FAILURE.SIGNED_OUT,
            stage: "select",
          });
        }
        if (session.identity) {
          this.#accounts.update(account.id, this.#identityPatch(account.id, session.identity, { confirmed: true }));
        }
        if (expectedIdentityKey) {
          let liveIdentity = session.identity;
          if (!liveIdentity && connection) {
            liveIdentity = await readMetaAccountIdentity(connection, { timeoutMs: 12_000 }).catch(() => undefined);
          }
          if (!liveIdentity) {
            this.#accounts.update(account.id, this.#unconfirmIdentityPatch(account.id));
            throw new MuseFailure(
              `无法确认账号槽位「${safeAccountLabel(account.label)}」（${account.id}）当前的真实登录身份，已在发送前停止。请在设置页重新核实账号后再试。`,
              { code: "IDENTITY_UNCONFIRMED", kind: FAILURE.INVALID, stage: "select" },
            );
          }
          this.#accounts.update(account.id, this.#identityPatch(account.id, liveIdentity, { confirmed: true }));
          const liveKey = identityKey(liveIdentity);
          if (!liveKey || liveKey !== expectedIdentityKey) {
            throw new MuseFailure(
              `账号槽位「${safeAccountLabel(account.label)}」（${account.id}）当前登录的 Muse 账号已发生变化，与本次指定的账号不一致，已在发送前停止。请在设置页核对账号后再试。`,
              { code: "IDENTITY_MISMATCH", kind: FAILURE.INVALID, stage: "select" },
            );
          }
        }

        const preGate = await this.#resolveProfileGate(page, account.id, {
          connection,
          expectedIdentityKey,
          expectedFingerprint,
          phase: "pre-send",
          deadline: Date.now() + 15_000,
        });
        if (preGate.blocked) {
          throw new MuseFailure(PROFILE_GATE_PRE_SEND_MESSAGE, {
            code: "PROFILE_NAME_REQUIRED",
            kind: FAILURE.SHARED,
            stage: "prepare",
          });
        }

        // The composer must start clean: a leftover attachment from an earlier
        // task would ride along with this prompt.
        if (parent?.selected) revision.turn = await page.openSelectedThread(revision.threadUrl);
        else if (revision) await page.openRevision(revision, [parent.prompt, `${LEGACY_INDEPENDENT_HINT}\n\n${parent.prompt}`]);
        await page.clearComposer({ fresh: !revision });

        let upload = { attached: 0 };
        if (files.length > 0) {
          upload = await page.attachFiles(files, { expected: files.length, timeoutMs: 90_000 });
        }

        const baseline = await page.snapshot();
        if (parent?.selected && baseline.users.length === revision.turn && baseline.users.at(-1)?.id) {
          revision.messageId = baseline.users.at(-1).id;
        }
        const outgoing = prompt;
        const promptResult = await page.setPrompt(outgoing);
        if (promptResult.length === 0) {
          throw new MuseFailure("提示词没有进入输入框，已停止（没有提交）。", {
            code: "COMPOSER_EMPTY",
            kind: FAILURE.SHARED,
            stage: "composer",
          });
        }

        /**
         * The composer must be holding the whole prompt before anything is sent.
         *
         * Measured through the snapshot, not through setPrompt's return value. That value is read immediately after the
         * setter runs, before React reconciles — it reports what was written, not what the box ended up holding, so
         * comparing it against the input proved nothing.
         *
         * Muse does not rewrite prompts. A box holding less than was written therefore means the loss happened during
         * reconciliation, and the only way to see it is to look after the write has settled.
         */
        let composerSnapshot = await page.snapshot();
        if (composerSnapshot?.profileGate === true) {
          const lateGate = await this.#resolveProfileGate(page, account.id, {
            connection,
            expectedIdentityKey,
            expectedFingerprint,
            phase: "pre-send",
            deadline: Date.now() + 15_000,
          });
          if (!lateGate.resolved) {
            throw new MuseFailure(PROFILE_GATE_PRE_SEND_MESSAGE, {
              code: "PROFILE_NAME_REQUIRED",
              kind: FAILURE.SHARED,
              stage: "prepare",
            });
          }
          composerSnapshot = await page.snapshot();
          if (typeof composerSnapshot?.composer?.text === "string" && !isPromptComplete(outgoing, composerSnapshot.composer.text)) {
            await page.setPrompt(outgoing);
            composerSnapshot = await page.snapshot();
          }
        }
        const composerText = composerSnapshot?.composer?.text;
        if (typeof composerText === "string") {
          if (!isPromptComplete(outgoing, composerText)) {
            const normalise = (text) => String(text).replace(/\s+/g, " ").trim();
            const expectedText = normalise(outgoing);
            const held = normalise(composerText);
            throw new MuseFailure(
              `提示词没有完整进入输入框，已停止（没有提交）。` +
                `期望 ${expectedText.length} 字，输入框里是 ${held.length} 字。` +
                `把提示词缩短后重试即可；不要把这次结果当成生成失败。`,
              {
                code: "PROMPT_INCOMPLETE",
                kind: FAILURE.INVALID,
                stage: "composer",
                diagnosticTail: `expected=${expectedText.slice(0, 60)}… got=${held.slice(0, 60)}…`,
              },
            );
          }
        }

        /**
         * Last look at the account's health before the send boundary.
         *
         * Preparation takes real time — opening the page, verifying the session, uploading
         * references — and a cooldown can be recorded during it, either by this task's earlier
         * turn or by another task that failed while this one was working. Checking here, before
         * the journal write rather than after, means a task that has become ineligible stops
         * *before* the point of no return instead of spending a request into a live limit.
         */
        const current = this.#accounts.get(account.id);
        if (!current) throw new MuseFailure("账号已移除，本次没有发送。", {
          code: revision ? "REVISION_UNAVAILABLE" : "UNKNOWN_ACCOUNT", kind: FAILURE.INVALID,
        });
        const verdictNow = eligibility(current);
        if (!verdictNow.usable) {
          this.#tasks.update(task.id, {
            state: TASK_STATE.FAILED,
            note: `发送前复核：${verdictNow.label}`,
          });
          throw this.#unavailableFailure(current, verdictNow);
        }

        // ---- send boundary (G5): journal first, then exactly one action ----
        this.#imageRequests.mark(task, this.#tasks);
        this.#tasks.update(task.id, {
          state: TASK_STATE.POSSIBLY_SENT,
          accountId: account.id,
          accountLabel: account.label,
          ...this.#taskIdentityFields(current),
          sendAttemptedAt: Date.now(),
          threadUrl: revision?.threadUrl,
          note: files.length > 0 ? `参考素材 ${upload.attached} 个已就绪` : "无参考素材",
        });
        if (this.#tasks.get(task.id)?.state !== TASK_STATE.POSSIBLY_SENT) {
          throw new MuseFailure("任务记录写入失败，已在提交前停止（没有发送）。", {
            code: "JOURNAL_WRITE_FAILED",
            kind: FAILURE.SHARED,
            stage: "journal",
          });
        }

        // After the journal boundary, only an explicit negative acknowledgement
        // proves there was no submit. A thrown or malformed transport reply must
        // never free the round or invite a second send.
        const unknownReceipt = cause => new MuseFailure(
          `任务 ${task.id} · ${safeAccountLabel(account.label)} · 结果未知（未收到有效发送回执）。请先核实原对话，不要重发。`,
          { code: "OUTCOME_UNKNOWN", kind: FAILURE.TIMEOUT, stage: "send", cause },
        );
        let send;
        try {
          send = await page.sendOnce({ expectedPrompt: outgoing, revision });
        } catch (error) {
          throw unknownReceipt(error);
        }
        if (typeof send?.fired !== "boolean") throw unknownReceipt();
        if (!send.fired) {
          const note = send.reason === "prompt-mismatch"
            ? "Muse 输入框正文与本次工具提示词不一致，已停止发送。"
            : `发送动作未触发（${send.reason ?? "unknown"}），本次没有提交。`;
          this.#tasks.update(task.id, {
            state: TASK_STATE.FAILED,
            note,
            sendAttemptedAt: undefined,
          });
          throw new MuseFailure(note, {
            code: "SEND_NOT_FIRED",
            kind: FAILURE.SHARED,
            stage: "send",
          });
        }

        // The page queue serializes submissions and panel samples for this account.
        // A second send since the same sample makes the entire interval unattributable.
        const sample = this.#quotaCache.get(account.id);
        if (sample?.quota.ok) {
          sample.singleTaskId = sample.singleTaskId === undefined ? task.id : null;
        }

        /**
         * An unconfirmed action is already an unknown outcome.
         *
         * When the click's own reply was lost, the plugin cannot tell whether the
         * page submitted — but it also cannot claim it did not. Waiting for
         * delivery would be waiting for evidence from a page it can no longer
         * read, and letting a later failure propagate would journal `failed`.
         * So the record goes straight to `UNKNOWN` and the caller is told to look
         * at the account's thread: exactly the sentence G5 specifies and A16
         * checks.
         */
        if (send.unconfirmed === true) {
          this.#tasks.update(task.id, {
            state: TASK_STATE.UNKNOWN,
            note: `发送动作已发出但回执丢失（${send.reason ?? "unknown"}）`,
          });
          throw new MuseFailure(
            `任务 ${task.id} · ${safeAccountLabel(account.label)} · 结果未知（发送动作已发出但回执丢失：${
              send.reason ?? "unknown"
            }）。请先看该账号的 Muse 会话，不要直接重发。`,
            { code: "OUTCOME_UNKNOWN", kind: FAILURE.TIMEOUT, stage: "send" },
          );
        }

        // From here on the request may already be upstream. Every exit lands on
        // `UNKNOWN`, never `FAILED` (G5, A16).
        let delivery;
        try {
          delivery = await page.waitDelivery(baseline, {
            revision, expectedPrompt: outgoing,
            warnMs: config.deliveryWarnSeconds * 1000,
            unknownMs: config.deliveryUnknownSeconds * 1000,
          });
        } catch (error) {
          throw unknownReceipt(error);
        }
        if (!delivery || (!delivery.evidence && !delivery.unknown)) throw unknownReceipt();

        if (delivery.unknown === true) {
          const residue = delivery.residue === "" ? "输入框为空" : `输入框残留 ${delivery.residue}`;
          const why = delivery.reason === undefined ? "" : `；${delivery.reason}`;
          this.#tasks.update(task.id, {
            state: TASK_STATE.UNKNOWN,
            note: `发送后 ${Math.round(delivery.at / 1000)} 秒没有本轮送达证据（${residue}）${why}`,
          });
          throw new MuseFailure(
            `任务 ${task.id} · ${safeAccountLabel(account.label)} · 结果未知（发送动作已触发，` +
              `${Math.round(delivery.at / 1000)} 秒后仍没有送达证据；${residue}${why}）。` +
              `请先看该账号的 Muse 会话，不要直接重发。`,
            { code: "OUTCOME_UNKNOWN", kind: FAILURE.TIMEOUT, stage: "delivery" },
          );
        }

        // These DOM observations justify waiting for media, but cannot prove
        // that Muse accepted the job. Keep the original send boundary intact.
        const observed = ({
          "user-bubble": "页面已回显本轮用户消息",
          "stop-visible": "页面已显示停止按钮",
          "new-agent-bubble": "页面出现新的助手气泡",
          "agent-text-changed": "页面上的助手文字发生变化",
          "new-attachment": "页面出现新的附件",
        })[delivery.evidence] ?? `页面信号：${delivery.evidence}`;
        this.#tasks.update(task.id, {
          deliveryEvidence: delivery.evidence, note: observed,
        });
        const rememberRound = round => this.#tasks.update(task.id, round);
        const landed = delivery.snapshot;
        let round = delivery.round;
        if (!revision && !round && landed) {
          // A fresh job can show Stop or media before the user-bubble signal.
          const position = baseline.href === THREAD_URL ? 0 : baseline.users?.length ?? 0;
          const echo = landed.users?.[position];
          const url = museThreadUrl(landed.href);
          if (url && echo && !(echo.id && baseline.users?.some(row => row.id === echo.id)) &&
              await page.matchesSubmission(landed, echo, position, outgoing).catch(() => false)) {
            round = { threadUrl: url, messageId: echo.id, turn: position + 1 };
          }
        }
        if (round) rememberRound(round);
        const savedRound = round?.messageId ? round : undefined;

        /**
         * Two different questions, two different answers.
         *
         * `upload.attached` is ours: the composer's own remove-button count proved
         * the file reached the page before the send. `roundEvidence` is the
         * shell's: how many attachment nodes the *sent* user message renders.
         *
         * They can legitimately disagree. Measured live on a frame-conditioned
         * video: the delivered MP4's first visible frame IS the submitted
         * triangle, while the user bubble renders no attachment node at all
         * (`imgs: 0`, no `data-testid`), so Muse consumed the upload without
         * displaying it in the thread. Reporting "0/1" as an upload failure would
         * be wrong, and reporting nothing would hide a real capability fact — so
         * both numbers are carried and the wording says which is which.
         */
        const roundEvidence = await page.roundUserAttachments(outgoing).catch(() => undefined);
        const roundCount = roundEvidence === undefined ? undefined : roundEvidence.count;
        const uploadCount = upload.attached ?? 0;
        if (files.length > 0 && roundCount !== undefined && roundCount < files.length) {
          this.#log(
            `本轮用户消息渲染了 ${roundCount}/${files.length} 个附件（上传侧 ${uploadCount} 个已确认）；` +
              `上游可能把参考图作为输入消费而不在消息里显示（任务 ${task.id}）`,
          );
        }

        let media;
        try {
          /**
           * The media budget starts **now**, not when the attempt began.
           *
           * `imageTimeoutSeconds` describes how long to wait for the picture to
           * appear, so it must not be spent on opening the page, verifying the
           * session, or uploading references — all of which happen before a
           * request even exists. Measuring from the attempt start meant a
           * two-reference upload could consume a third of the budget and hand the
           * media wait what was left, which is how a real double-image request
           * reported `unknown` at ~300 s with the result still upstream.
           */
          const deadline = Date.now() + (kind === "video" ? config.videoTimeoutSeconds : config.imageTimeoutSeconds) * 1000;
          media = await page.waitMedia(baseline, {
            kind, deadline, revision, expectedCount: task.expectedCount, expectedPrompt: outgoing,
            referenceSources: sources, savedRound, onRound: rememberRound,
            onProfileGate: ({ deadline: gateDeadline }) =>
              this.#resolveProfileGate(page, account.id, {
                connection,
                expectedIdentityKey,
                expectedFingerprint,
                phase: "post-send",
                deadline: Math.min(gateDeadline ?? Infinity, Date.now() + 15_000),
              }),
          });
        } catch (error) {
          const failure = asFailure(error, { stage: "media" });
          // Explicit refusals are final answers, even though delivery was confirmed.
          if (["CONTENT_REFUSED", "REGION_UNAVAILABLE", "GENERATION_FAILED"].includes(failure.code)) throw failure;
          if (failure.kind === FAILURE.QUOTA_EXHAUSTED || failure.kind === FAILURE.RATE_LIMITED) {
            this.#tasks.update(task.id, { state: TASK_STATE.ACCEPTED, note: failure.message });
            throw failure;
          }
          if (failure.code === "PROFILE_NAME_REQUIRED") {
            this.#tasks.update(task.id, {
              state: TASK_STATE.UNKNOWN,
              note: PROFILE_GATE_POST_SEND_MESSAGE,
            });
            throw new MuseFailure(PROFILE_GATE_POST_SEND_MESSAGE, {
              code: "PROFILE_NAME_REQUIRED",
              kind: FAILURE.TIMEOUT,
              stage: "media",
            });
          }
          this.#tasks.update(task.id, {
            state: TASK_STATE.UNKNOWN,
            note: `${observed}，等待成品时中断：${failure.message}`,
          });
          throw new MuseFailure(
            `任务 ${task.id} · ${safeAccountLabel(account.label)} · 结果未知（${observed}，尚未确认成品：${failure.message}）。` +
              `请先看该账号的 Muse 会话，不要直接重发。`,
            { code: "OUTCOME_UNKNOWN", kind: FAILURE.TIMEOUT, stage: "media" },
          );
        }

        let stored;
        try {
          stored = kind === "image" ? this.#storeImages(media) : this.#storeMedia(media, kind);
        } catch (cause) {
          const threadUrl = museThreadUrl(media.threadUrl);
          if (threadUrl && media.messageId) rememberRound({ threadUrl, messageId: media.messageId, turn: media.turn });
          throw new MuseFailure(
            `任务 ${task.id} 上游已生成，本地保存失败。请到账号 ${safeAccountLabel(account.label)}（${account.id}）的 Muse 会话取回成品，无需重新生成。` +
              ` 原因：${cause instanceof Error ? cause.message : String(cause)}`,
            { code: "MEDIA_SAVE_FAILED", stage: "save", cause },
          );
        }
        const profileGatePreviewWarning =
          kind === "image" && media.profileGateBlocked === true ? PROFILE_GATE_RESCAN_MESSAGE : undefined;
        const delivered = this.#tasks.update(task.id, {
          state: TASK_STATE.DELIVERED,
          previewOnly: stored.previewOnly ?? media.previewOnly,
          media: stored.path,
          outputs: stored.outputs,
          incomplete: media.incomplete || Boolean(profileGatePreviewWarning) ||
            (task.expectedCount > stored.outputs?.filter(item => item.path && !item.previewOnly).length),
          replyIds: media.replyIds,
          threadUrl: museThreadUrl(media.threadUrl),
          turn: media.turn,
          messageId: media.messageId,
          /**
           * Wall-clock duration, for the history list.
           *
           * `delivery.at` is not the task's start and `Date.now()` here is not the
           * end of a user-visible wait, so the figure is taken from the task record
           * itself, which is written before any page work begins.
           */
          durationMs: Math.max(1, Date.now() - (this.#tasks.get(task.id)?.createdAt ?? Date.now())),
          note:
            (profileGatePreviewWarning ? `${profileGatePreviewWarning} ` : "") +
            `送达证据：${delivery.evidence}` +
            (files.length === 0
              ? ""
              : `；上传确认 ${uploadCount}/${files.length}` +
                (roundCount === undefined ? "；消息附件未读到" : `；消息渲染 ${roundCount} 个`)),
        });

        this.#rememberDeliveredThread(delivered);

        /**
         * Refresh the readout after this task releases the page.
         *
         * A generation is the cheapest moment to read the usage panel: the
         * browser is already up, and the number beside the composer should
         * reflect the run that just happened rather than the one before it.
         *
         * It must NOT run inline. This code executes while the task still holds
         * the queue, so a page read here would be a second concurrent page
         * operation — exactly what A20 forbids. The work is therefore queued
         * behind the current task by deferring it a turn of the event loop past
         * the queue's own settlement.
         */
        const accountId = account.id;
        setImmediate(() => {
          void this.readQuota(accountId, { force: true, allowLaunch: false }).catch(() => {});
        });

        return {
          ...stored,
          kind,
          prompt,
          sentAction: send.action,
          deliveryEvidence: delivery.evidence,
          attachmentCount: roundCount,
          uploadCount,
          requestedAttachments: files.length,
          ...(profileGatePreviewWarning ? { profileGateWarning: profileGatePreviewWarning } : {}),
          media,
        };
      },
    );
  }

  /** Detect and handle Muse's ordinary full-name modal for one account. */
  async #resolveProfileGate(page, accountId, { connection, expectedIdentityKey, expectedFingerprint, phase = "pre-send", deadline = Date.now() + 12_000 } = {}) {
    const initialAccount = this.#accounts.get(accountId);
    const initialConfirmedKey = isIdentityConfirmed(initialAccount) ? identityKey(initialAccount?.identity) : undefined;
    const initialFp = isIdentityConfirmed(initialAccount) ? identityFingerprint(initialAccount?.identity) : undefined;

    const checkIdentity = async () => {
      const session = await page.checkSession();
      if (session?.verdict !== "signed-in") return { ok: false };
      let liveIdentity = session.identity;
      if (!identityKey(liveIdentity) && connection && Date.now() < deadline) {
        liveIdentity = await readMetaAccountIdentity(connection, { timeoutMs: Math.min(8_000, deadline - Date.now()) });
      }
      const current = this.#accounts.get(accountId);
      const liveKey = identityKey(liveIdentity);
      const fingerprint = identityFingerprint(liveIdentity);
      const currentKey = isIdentityConfirmed(current) ? identityKey(current.identity) : undefined;
      if (!current || !liveKey || !fingerprint || Date.now() >= deadline ||
          (expectedIdentityKey && liveKey !== expectedIdentityKey) ||
          (expectedFingerprint && fingerprint !== expectedFingerprint) ||
          (initialConfirmedKey && liveKey !== initialConfirmedKey) ||
          (currentKey && liveKey !== currentKey)) {
        return { ok: false };
      }
      // A cached slot can constrain a live identity, never substitute for one.
      return { ok: true, identityFingerprint: fingerprint };
    };

    const result = await handleProfileGate({
      page,
      accountId,
      identityFingerprint: initialFp,
      isEnabled: () => this.settings().autoSubmitRandomName !== false,
      checkIdentity,
      ledger: this.#profileGateLedger,
      inFlight: this.#profileGateInFlight,
      log: this.#log,
      deadline,
    });
    if (result.blocked) {
      const message =
        phase === "pre-send"
          ? PROFILE_GATE_PRE_SEND_MESSAGE
          : phase === "rescan"
            ? PROFILE_GATE_RESCAN_MESSAGE
            : PROFILE_GATE_POST_SEND_MESSAGE;
      return { ...result, message };
    }
    return result;
  }

  /** Attribute a pair of real weekly panel samples only if exactly one generation ran between them. */
  #recordMeasuredCost(previous, quota) {
    if (!previous?.singleTaskId) return;
    const before = previous.quota;
    const beforeResetAt = validResetAt(before?.resetAt);
    const afterResetAt = validResetAt(quota?.resetAt);
    const sameCycle =
      beforeResetAt !== undefined && afterResetAt !== undefined
        ? beforeResetAt === afterResetAt
        : before.reset === quota.reset;
    if (!Number.isFinite(before.usedPct) || !Number.isFinite(quota.usedPct) ||
        !sameCycle || quota.usedPct < before.usedPct) return;
    const task = this.#tasks.get(previous.singleTaskId);
    if (task?.state !== TASK_STATE.DELIVERED && task?.state !== TASK_STATE.GENERATED_UNSAVED) return;
    try {
      this.#tasks.update(task.id, { quotaBefore: before.usedPct, quotaAfter: quota.usedPct });
    } catch (error) {
      this.#log(`任务 ${task.id} 的额度记录未能保存：${error}`);
    }
  }

  // Reuse bytes from this task only. Older journals have a single result
  // whose position in the gallery is unknown until its content matches.
  #storeImages(media, task, created = []) {
    const inputs = media.outputs ?? [media];
    const existing = new Map();
    const digest = bytes => createHash("sha256").update(bytes).digest("hex");
    const prior = task?.outputs ?? (task?.media ? [{ path: task.media, previewOnly: task.previewOnly }] : []);
    for (const item of prior) {
      if (!item.path) continue;
      const path = join(this.mediaDir(), basename(item.path));
      if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) continue;
      existing.set(digest(readFileSync(path)), { ...item, path });
    }
    const hashes = inputs.map(item => item.bytes ? digest(item.bytes) : undefined);
    if (inputs.length < prior.length ||
        [...existing].some(([hash, item]) => !item.previewOnly && !hashes.includes(hash))) {
      throw new Error("本次读取的图片与已有成品无法完整对应，已保留原记录。请稍后再试。");
    }
    let failure;
    const outputs = inputs.map((item, index) => {
      if (!item.bytes) return { error: item.error || "未能下载此图。" };
      const hash = hashes[index];
      let path = existing.get(hash)?.path;
      if (!path) {
        try {
          path = this.#storeMedia(item, "image").path;
          created.push(path);
          existing.set(hash, { path });
        } catch (error) {
          failure = error;
          return { error: "本地保存失败，可从原对话补取。" };
        }
      }
      return { path, bytes: item.bytes.length, mime: item.mime || MIME_BY_EXT[extname(path)] || "image/png",
        width: item.width, height: item.height, previewOnly: Boolean(item.previewOnly) };
    });
    const primary = outputs.find(item => item.path && !item.previewOnly) ?? outputs.find(item => item.path);
    if (!primary) throw failure ?? new Error("未能保存本轮图片。");
    return { ...primary, file: primary.path, name: basename(primary.path), outputs };
  }

  /**
   * Write one delivered file.
   *
   * Delivered media is **never deleted automatically**. These files are the
   * product: they cost real quota to make, and each one is linked from the
   * conversation message that announced it. Pruning old files to bound disk usage
   * would silently break those links — a picture the user scrolls back to months
   * later would simply be gone, with no record of why. Disk growth is the user's
   * decision to make, so the settings card reports the total and offers an explicit
   * clear action instead; nothing here removes a file on its own.
   */
  #storeMedia(media, kind) {
    const dir = this.mediaDir();
    mkdirSync(dir, { recursive: true });
    const ext =
      MEDIA_EXT[(media.mime || "").toLowerCase()] ??
      (kind === "video" ? ".mp4" : extname(nonEmpty(media.source) ?? "") || ".png");
    const name = `muse-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}${ext}`;
    const file = join(dir, name);
    try {
      writeFileSync(file, media.bytes, { flag: "wx" });
    } catch (error) {
      if (error.code !== "EEXIST") {
        try { rmSync(file, { force: true }); } catch { /* best-effort cleanup after a partial write */ }
      }
      throw error;
    }
    this.#mediaBytesCache = undefined;
    return {
      file,
      name,
      path: file,
      bytes: media.bytes.length,
      mime: media.mime || MIME_BY_EXT[ext] || "application/octet-stream",
    };
  }

  #rememberDeliveredThread(task) {
    if (!task?.threadUrl || !task.prompt || !task.accountId) return;
    try {
      if (this.#threads.remember(task)) this.#threads.save();
    } catch (error) {
      this.#log("无法保存 Muse 对话索引：" + error.message);
    }
  }

  // Claim before yielding so background cleanup and manual clear cannot
  // race each other or delete references still needed by a queued task.
  async #removeInactiveRefDir(full) {
    if (this.#activeRefDirs.has(full)) return false;
    this.#activeRefDirs.add(full);
    try {
      // Async rm also handles old read-only copies on Windows Electron (#6).
      await fs.rm(full, { recursive: true, force: true });
      return true;
    } finally {
      this.#activeRefDirs.delete(full);
    }
  }

  async #sweepRefDirs(signal) {
    const dir = this.mediaDir();
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const cutoff = Date.now() - 10 * 60_000;
    for (const entry of entries) {
      if (signal.aborted) break;
      if (!entry.isDirectory() || !entry.name.startsWith("refs-")) continue;
      const full = join(dir, entry.name);
      if (this.#activeRefDirs.has(full)) continue;
      try {
        const info = await fs.lstat(full);
        if (!signal.aborted && info.isDirectory() && info.mtimeMs < cutoff) {
          await this.#removeInactiveRefDir(full);
        }
      } catch {
        /* leave it for the next sweep */
      }
    }
  }

  /** Next usable account, only for a switch G5 permits. */
  #nextAccount(attempted, maxAccounts) {
    const limit = accountAttemptLimit(maxAccounts);
    if (attempted.length >= limit) return undefined;
    const ranked = this.#accounts
      .list()
      .filter((account) => !attempted.includes(account.id))
      .map((account) => ({ account, verdict: eligibility(account) }))
      .filter((row) => row.verdict.usable)
      .sort((a, b) => (a.account.lastUsedAt ?? 0) - (b.account.lastUsedAt ?? 0));
    return ranked[0]?.account;
  }

  /**
   * The failure an unavailable account produces, before any switching decision.
   *
   * The kind drives the caller's behaviour, so it must match the reason: a
   * cooldown is its own stop condition, never a sign-out.
   */
  #unavailableFailure(account, verdict) {
    const label = safeAccountLabel(account.label);
    if (verdict.reason === "cooling" || verdict.reason === "cooling-expired") {
      return new MuseFailure(`账号 ${label}：${verdict.label}。本次任务结束。`, {
        code: "QUOTA_COOLDOWN",
        kind:
          verdict.cooldown?.reason === "上游限流" ? FAILURE.RATE_LIMITED : FAILURE.QUOTA_EXHAUSTED,
        stage: "select",
      });
    }
    if (verdict.reason === "disabled") {
      return new MuseFailure(`账号 ${label} 已停用。`, {
        code: "ACCOUNT_DISABLED",
        kind: FAILURE.INVALID,
        stage: "select",
      });
    }
    return new MuseFailure(`账号 ${label}：${verdict.label}。`, {
      code: "ACCOUNT_UNAVAILABLE",
      kind: FAILURE.SIGNED_OUT,
      stage: "select",
    });
  }

  /**
   * The error a task ends with when no account can carry it.
   *
   * The sentence depends on why it ran out, because the two answers send the
   * user to different places: a cooldown needs "wait until it clears", a
   * sign-out needs "log in".
   */
  #exhausted(failure, attempted, verdict) {
    if (
      failure.kind === FAILURE.QUOTA_EXHAUSTED ||
      failure.kind === FAILURE.RATE_LIMITED ||
      verdict?.reason === "cooling" ||
      verdict?.reason === "cooling-expired"
    ) {
      const cooling = verdict?.cooldown;
      const until =
        cooling?.usableUntil === undefined
          ? "恢复时间未知（上游只给了模糊日期）。"
          : `预计 ${new Date(cooling.usableUntil).toLocaleString()} 后可复核。`;
      return new MuseFailure(`${failure.message} ${until} 本次没有提交到其他账号。`, {
        code: "ACCOUNT_COOLING",
        kind: FAILURE.QUOTA_EXHAUSTED,
        stage: failure.stage,
      });
    }
    const needsLogin = attempted
      .map((id) => this.#accounts.get(id))
      .filter((account) => account !== undefined)
      .filter(
        (account) =>
          account.status === ACCOUNT_STATUS.NEEDS_LOGIN || account.status === ACCOUNT_STATUS.NEW,
      );
    const hint =
      needsLogin.length === 0
        ? "本次任务已停止。"
        : `以下账号需要重新登录：${needsLogin
            .map((account) => safeAccountLabel(account.label))
            .join("、")}。请在「设置 → 插件 → Muse 媒体」里登录。`;
    return new MuseFailure(`${failure.message} ${hint}`, {
      code: failure.code,
      kind: failure.kind,
      stage: failure.stage,
    });
  }

  /**
   * Decide whether a cooled account has actually recovered, by reading its usage
   * panel.
   *
   * A cooldown is cleared **only** on positive evidence from the panel:
   *
   *   - the panel read succeeded, and
   *   - it reports a used percentage that is below the cap (i.e. the account is
   *     no longer at the limit).
   *
   * Everything else keeps the cooldown. An unreadable panel is not a licence to
   * send: G5 says an unreadable reset moment stays unknown, and the same logic
   * applies to an unreadable recovery — the safe direction is to wait, because a
   * submit into a live limit spends a request and teaches the user nothing.
   * When the panel *does* name a new reset moment, the cooldown is refreshed with
   * it instead of being dropped.
   */
  /**
   * Clear a cooldown only when the usage panel says it has lifted.
   *
   * A convenience wrapper for callers that hold an account id rather than a
   * record — the settings card's sign-in path. Returns whether the cooldown was
   * lifted; a read failure or a still-limited panel leaves it in place.
   */
  async #clearCooldownOnPanelEvidence(accountId) {
    const account = this.#accounts.get(accountId);
    if (account === undefined) return false;
    if (account.cooldown === undefined || account.cooldown.reason === undefined) return true;
    const config = this.settings();
    try {
      const recovered = await this.#recheckQuotaRecovered(account, config);
      return recovered.ok === true;
    } catch {
      return false;
    }
  }

  async #recheckQuotaRecovered(account, config) {
    /**
     * A rate limit is re-checked against itself, not against the weekly panel.
     *
     * The two are different limits with different recovery moments. Reading the
     * weekly percentage to decide whether a 429 has cleared is a category error
     * that happens to look plausible — a healthy 19% weekly reads as "fine" while
     * the rate limit is still in force (A17).
     *
     * So for a rate-limited account the only evidence that counts is time: an
     * explicit retry instant that has arrived. An unknown instant means the
     * account stays limited until a human clears it.
     */
    if (account.cooldown?.reason === "上游限流") {
      const retryAt = this.#rateLimitRetries.get(account.id) ?? account.cooldown.usableUntil;
      if (retryAt === undefined) {
        return {
          ok: false,
          failure: new MuseFailure(
            `账号 ${safeAccountLabel(account.label)} 处于限流冷却，且上游未给出可用的重试时刻，无法确认已恢复。本次任务结束。`,
            { code: "RATE_LIMITED", kind: FAILURE.RATE_LIMITED, stage: "select" },
          ),
        };
      }
      if (Date.now() < retryAt) {
        return {
          ok: false,
          failure: new MuseFailure(
            `账号 ${safeAccountLabel(account.label)} 限流冷却未到期（${new Date(retryAt).toLocaleString()} 后可重试）。本次任务结束。`,
            { code: "RATE_LIMITED", kind: FAILURE.RATE_LIMITED, stage: "select" },
          ),
          reset: {
            note: `（限流给出的重试时刻：${new Date(retryAt).toLocaleString()}）`,
            resetAt: retryAt,
            raw: account.cooldown.raw,
          },
        };
      }
      // The named moment has arrived: that *is* the recovery evidence for a 429.
      this.#accounts.update(account.id, { cooldown: null });
      this.#rateLimitRetries.delete(account.id);
      return { ok: true };
    }

    let parsed;
    try {
      parsed = await this.#browser.withPage(
        account.id,
        { visible: !config.headlessAfterLogin, url: THREAD_URL, timeoutMs: 60_000 },
        async (rawPage) => {
          const page = new MusePage(rawPage, this.#log);
          const ready = await page.waitReady({ timeoutMs: 40_000, reloadIfStuck: true });
          if (ready !== "ready") return undefined;
          return page.readQuota({ timeoutMs: config.quotaTimeoutSeconds * 1000 });
        },
      );
    } catch {
      parsed = undefined;
    }

    const limitKind =
      account.cooldown?.reason === "上游限流" ? FAILURE.RATE_LIMITED : FAILURE.QUOTA_EXHAUSTED;
    const stillLimited = (note) => ({
      ok: false,
      failure: new MuseFailure(`账号 ${safeAccountLabel(account.label)} ${note}，本次任务结束。`, {
        code: limitKind === FAILURE.RATE_LIMITED ? "RATE_LIMITED" : "QUOTA_EXHAUSTED",
        kind: limitKind,
        stage: "select",
      }),
    });

    if (parsed === undefined || parsed.found !== true) {
      return stillLimited("的额度面板读不到，无法确认已恢复");
    }

    // The panel is authoritative: a used percentage that is not pinned at the cap
    // means the limit has lifted. `>= 100` is the exhaustion signal Muse prints.
    const usedPct = typeof parsed.usedPct === "number" ? parsed.usedPct : undefined;
    if (usedPct === undefined) {
      return stillLimited("的额度面板没有给出已用百分比，无法确认已恢复");
    }
    if (usedPct >= 100) {
      const resetAt =
        validResetAt(parsed.resetAt) ?? (parsed.reset === undefined ? undefined : parseResetInstant(parsed.reset));
      this.#accounts.update(
        account.id,
        cooldownPatch({ reason: "本周额度耗尽", resetAt, raw: parsed.reset ?? "（面板仍为 100%）" }),
      );
      return {
        ...stillLimited("的额度仍未恢复"),
        reset: {
          note:
            resetAt === undefined
              ? `（恢复时间未知：面板给的是「${parsed.reset ?? "无"}」）`
              : `（预计 ${new Date(resetAt).toLocaleString()} 后可复核）`,
          resetAt,
          raw: parsed.reset,
        },
      };
    }

    // Recovered: the evidence is the panel, not the clock and not the sign-in.
    this.#accounts.update(account.id, { cooldown: null });
    const at = Date.now();
    const resetAt = validResetAt(parsed.resetAt);
    const quota = pickPublicQuota({
      ok: true,
      usedPct,
      scope: parsed.scope ?? "weekly",
      plan: parsed.plan,
      reset: parsed.reset,
      resetAt,
      extraUsedPct: parsed.extraUsedPct,
      extraLeft: parsed.extraLeft,
      extraExpires: parsed.extraExpires,
      at,
    });
    this.#quotaCache.set(account.id, { quota, at });
    this.#accounts.update(account.id, {
      quota: {
        usedPct,
        scope: quota.scope,
        plan: parsed.plan,
        reset: parsed.reset,
        resetAt,
        extraUsedPct: parsed.extraUsedPct,
        extraLeft: parsed.extraLeft,
        extraExpires: parsed.extraExpires,
        at,
        stale: false,
        error: undefined,
      },
    });
    return { ok: true, usedPct };
  }

  /** Read the usage panel after a quota stop and record the cooldown. */
  async #recordQuotaCooldown(account, failure, config) {
    let parsed;
    try {
      parsed = await this.#browser.withPage(
        account.id,
        { visible: !config.headlessAfterLogin, url: THREAD_URL, timeoutMs: 60_000 },
        async (rawPage) => {
          const page = new MusePage(rawPage, this.#log);
          const ready = await page.waitReady({ timeoutMs: 40_000, reloadIfStuck: true });
          if (ready !== "ready") return undefined;
          return page.readQuota({ timeoutMs: config.quotaTimeoutSeconds * 1000 });
        },
      );
    } catch {
      parsed = undefined;
    }

    // Prefer an exact structured reset timestamp (`resetAt` ms); fall back to
    // ISO instant parsing when absent. A bare date is not an instant: G5 keeps
    // the verbatim text and reports "恢复时间未知".
    const resetAt =
      validResetAt(parsed?.resetAt) ?? (parsed?.reset === undefined ? undefined : parseResetInstant(parsed.reset));
    const raw = parsed?.reset ?? failure.message;
    this.#accounts.update(
      account.id,
      cooldownPatch({
        reason: failure.kind === FAILURE.RATE_LIMITED ? "上游限流" : "本周额度耗尽",
        resetAt,
        raw,
      }),
    );
    if (parsed?.usedPct !== undefined) {
      const at = Date.now();
      const quota = pickPublicQuota({
        ok: true,
        usedPct: parsed.usedPct,
        scope: parsed.scope ?? "weekly",
        plan: parsed.plan,
        reset: parsed.reset,
        resetAt: validResetAt(parsed.resetAt),
        extraUsedPct: parsed.extraUsedPct,
        extraLeft: parsed.extraLeft,
        extraExpires: parsed.extraExpires,
        at,
      });
      this.#quotaCache.set(account.id, { quota, at });
    }
    return {
      note:
        resetAt === undefined
          ? `（恢复时间未知：面板给的是「${raw}」，没有可用的具体时刻）`
          : `（预计 ${new Date(resetAt).toLocaleString()} 后可复核）`,
      resetAt,
      raw,
    };
  }

  #quotaFailure(failure, account, reset) {
    const label = safeAccountLabel(account.label);
    if (failure.kind === FAILURE.RATE_LIMITED) {
      return new MuseFailure(`${failure.message} 账号 ${label} 已标记限流${reset.note}。`, {
        code: failure.code,
        kind: failure.kind,
        stage: failure.stage,
      });
    }
    return new MuseFailure(
      `账号 ${label} 本周额度已用完${reset.note}。本次生成结束，页面已释放。`,
      { code: failure.code, kind: failure.kind, stage: failure.stage },
    );
  }

  /* ---------------- probe ---------------- */

  /**
   * The settings card's "测试".
   *
   * Order and clock are both part of A13:
   *
   * - **The deadline starts when the test starts**, not when the page is ready.
   *   G6 says "从测试开始用单调时钟计时" and gives 60 s for the whole test; a
   *   clock that started after account verification would hand the probe extra
   *   time, and one that started after page preparation would report a duration
   *   the user cannot reconcile with the wall clock.
   * - **A signed-out account sends nothing.** That check necessarily precedes
   *   the message, so its cost is charged to the same budget: the probe then
   *   reports a timeout with the stage it reached, which is A13's last row.
   */
  async runProbeFor(accountId) {
    const config = this.settings();
    const account = this.#accounts.get(accountId);
    if (account === undefined) {
      throw new MuseFailure("账号不存在。", { code: "UNKNOWN_ACCOUNT", kind: FAILURE.INVALID });
    }
    /**
     * A probe reuses a running browser and never starts one.
     *
     * The test button exists to answer "is this account working", and that answer
     * is worth a message, not a window. When no browser is up the plugin opens one
     * headless for the duration (below), which is invisible — but if even that is
     * undesirable the user can close the browser and the probe simply reports that
     * it needs one.
     */
    return this.runExclusive(
      `对话测试 ${safeAccountLabel(account.label)}`,
      async () => {
        const startedAt = monotonicNow();
        const deadline = startedAt + config.probeTimeoutSeconds * 1000;
        const remainingMs = () => Math.max(0, deadline - monotonicNow());

        const verified = await this.verifyAccount(accountId, {
          visible: false,
          allowLaunch: true,
          timeoutMs: Math.max(1_000, remainingMs()),
        });
        if (!verified.ok) {
          this.#accounts.update(accountId, {
            probe: {
              ok: false,
              note: verified.verdict === "signed-out" ? "登录校验失败，未发送" : "登录状态无法确认，未发送",
              code: "NOT_SENT",
              checkedAt: Date.now(),
              elapsedMs: Math.round(monotonicNow() - startedAt),
            },
          });
          throw new MuseFailure(
            `账号 ${account.label} 登录校验失败（${verified.verdict}），没有发送任何消息。`,
            { code: "PROBE_NOT_SENT", kind: FAILURE.SIGNED_OUT, stage: "probe-auth" },
          );
        }

        const code = mintCode();
        const message = probeMessage(code);
        const outcome = await this.#browser.withPage(
          accountId,
          { visible: false, url: THREAD_URL, timeoutMs: 60_000 },
          async (rawPage) => {
            const page = new MusePage(rawPage, this.#log);
            const ready = await page.waitReady({ timeoutMs: Math.max(1_000, remainingMs()), reloadIfStuck: true });
            if (ready !== "ready") {
              throw new MuseFailure(`页面没有就绪（${ready}），未发送。`, {
                code: "PAGE_NOT_READY",
                kind: FAILURE.SHARED,
                stage: "probe",
                pageStuck: page.lastReadyDiagnostic?.pageStuck === true,
                diagnosticTail: formatReadyDiagnostic(page.lastReadyDiagnostic),
              });
            }
            /**
             * Never send on an expired budget.
             *
             * Preparation (account check plus page load) can eat the whole 60 s.
             * Sending then would be spending a real message on a test that is
             * already over — A13 requires the deadline to outrank the send, so
             * this reports the timeout with the stage it reached instead.
             */
            if (monotonicNow() >= deadline) {
              return {
                ok: false,
                note: "准备阶段已用完 60 秒预算，未发送",
                code: "PROBE_INCOMPLETE",
                elapsedMs: Math.round(monotonicNow() - startedAt),
                detail: { stage: "prepare-expired" },
              };
            }
            await page.clearComposer({ fresh: true });
            return runProbe({ page, code, message, deadlineAt: deadline, startedAt });
          },
        );

        this.#accounts.update(accountId, {
          probe: {
            ok: outcome.ok === true,
            note: outcome.note,
            code: outcome.code,
            checkedAt: Date.now(),
            elapsedMs: outcome.elapsedMs,
            formatMismatch: outcome.formatMismatch === true,
          },
        });
        return { ...outcome, code, message, accountId, accountLabel: account.label };
      },
      { accountId },
    );
  }

  threadPicker(body) {
    const { sessionId, action } = body;
    if (typeof sessionId !== "string" || !sessionId.trim() || sessionId.length > 256) {
      throw new Error("缺少有效的 DSH 会话。");
    }
    if (action === "import-thread") {
      const url = museThreadUrl(body.url);
      if (!url || !this.#accounts.get(body.accountId)) throw new Error("请选择账号并填写有效的 Muse 对话链接。");
      this.#threads.remember({ accountId: body.accountId, threadUrl: url,
        prompt: "Muse · " + url.split("/").at(-1), title: nonEmpty(body.title)?.slice(0, 96), updatedAt: Date.now() });
      this.#threads.select(sessionId, body.accountId + "|" + url);
    } else if (action === "select-thread") {
      if (body.key !== null && !this.#threads.threads.has(body.key)) throw new Error("找不到这条对话。");
      this.#threads.select(sessionId, body.key);
    }
    return {
      selected: this.#threads.selected(sessionId)?.key ?? null,
      threads: [...this.#threads.threads.values()].sort((a, b) => b.updatedAt - a.updatedAt),
      accounts: this.#accounts.list().map((account) => ({
        id: account.id,
        label: account.label,
        identity: account.identity,
        identityConfirmed: isIdentityConfirmed(account),
      })),
    };
  }

  /* ---------------- settings actions ---------------- */

  /** Everything the settings card renders in one call. */
  snapshot() {
    const config = this.settings();
    const accounts = this.#accounts.list();
    const accountsById = new Map(accounts.map((account) => [account.id, account]));
    const liveIdentityByFingerprint = new Map();
    for (const account of accounts) {
      if (!isIdentityConfirmed(account)) continue;
      const fp = identityFingerprint(account.identity);
      if (fp && !liveIdentityByFingerprint.has(fp)) {
        liveIdentityByFingerprint.set(fp, account.identity);
      }
    }
    const duplicates = findDuplicateIdentities(accounts);
    const selectedId = this.#accounts.selectedId;
    const located = locateChrome(config.chromePath);
    return {
      memoryRule: { name: SIDE_CHAT_RULE.name, text: SIDE_CHAT_RULE.text },
      videoRule: { name: VIDEO_RULE.name, text: VIDEO_RULE.text },
      accounts: accounts.map((account) => {
        const verdict = eligibility(account);
        const cached = this.#quotaCache.get(account.id);
        return {
          ...account,
          identityConfirmed: isIdentityConfirmed(account),
          duplicateOf: duplicates.get(account.id),
          usable: verdict.usable,
          usableReason: verdict.label,
          needsRecheck: verdict.needsRecheck,
          running: this.#browser.isRunning(account.id),
          selected: account.id === selectedId,
          quota: pickPublicQuota(account.quota),
          quotaLive: pickPublicQuota(cached?.quota),
        };
      }),
      selectedId,
      /** Shown in the settings heading so a report can name the build. Undefined if the manifest could not be read. */
      version: VERSION,
      busy: this.busy,
      /**
       * The composer pill's reading, so it does not need a page-touching route.
       *
       * `account` carries the **reading itself**, not just identity. The client
       * reads `quota.account.quota`, and an id-and-label-only object made that
       * expression undefined — so during a generation, when the pill must show
       * the task's account, it showed nothing even though an 11% reading was
       * sitting in the cache (A4).
       *
       * `duringTask` tells the pill the numbers belong to the task's account
       * rather than the hand-picked one.
       */
      quota: (() => {
        const activeId = this.busy?.accountId ?? selectedId ?? this.#accounts.selected()?.id;
        const active = activeId === undefined ? undefined : this.#accounts.get(activeId);
        return {
          show: config.showQuotaInComposer !== false,
          account:
            active === undefined
              ? undefined
              : {
                  id: active.id,
                  label: active.label,
                  status: active.status,
                  identityConfirmed: isIdentityConfirmed(active),
                  identity: active.identity,
                  quota: pickPublicQuota(active.quota ?? this.#quotaCache.get(active.id)?.quota),
                },
          accountCount: accounts.length,
          showLabel: accounts.length > 1,
          busy: this.busy === undefined ? undefined : this.busy.label,
          duringTask: this.busy?.accountId !== undefined,
        };
      })(),
      browser: {
        path: located.path,
        source: located.source,
        error: located.path === undefined ? located.error : undefined,
        running: this.#browser.runningAccounts(),
      },
      unsent: this.#tasks.unsettled(),
      /**
       * Recent generations, newest first.
       *
       * Everything here already existed on disk — the task journal records kind,
       * state, account, note and now duration and the allowance either side of the
       * run. Nothing was ever shown, so a user could not see what they had generated,
       * which account paid for it, or what it cost. Capped because this rides in the
       * same snapshot the composer pill polls.
       */
      history: this.#tasks
        .recent()
        .filter((task) => [TASK_STATE.DELIVERED, TASK_STATE.GENERATED_UNSAVED, TASK_STATE.FAILED, TASK_STATE.UNKNOWN, TASK_STATE.CLOSED].includes(task.state))
        .map((task) => {
          const missingFile = this.#missingDeliveredFile(task);
          const outputs = task.outputs?.map(item => {
            const name = item.path && basename(item.path);
            const path = name && join(this.mediaDir(), name);
            let present = false;
            try { present = path && lstatSync(path, { throwIfNoEntry: false })?.isFile(); } catch { /* unreadable */ }
            return { media: present ? name : undefined, filePath: path, width: item.width, height: item.height,
              previewOnly: item.previewOnly, error: item.error };
          });
          const partial = Boolean(task.incomplete || (outputs?.length > 1 && outputs.some(row => !row.media || row.previewOnly)));
          const followUp = needsFollowUp(task) || missingFile;
          const owner = task.accountId ? accountsById.get(task.accountId) : undefined;
          const ownerFingerprint = owner && isIdentityConfirmed(owner) ? identityFingerprint(owner.identity) : undefined;
          const taskIdentity = (() => {
            if (!task.accountIdentityKey) return undefined;
            if (owner && ownerFingerprint === task.accountIdentityKey) {
              return owner.identity;
            }
            const matchedLive = liveIdentityByFingerprint.get(task.accountIdentityKey);
            if (matchedLive) return matchedLive;
            if (task.accountIdentityMasked) {
              return { masked: task.accountIdentityMasked };
            }
            return undefined;
          })();
          return {
            id: task.id,
            kind: task.kind,
            state: task.state,
            accountId: task.accountId,
            account: owner?.label || task.accountLabel,
            accountIdentityKey: task.accountIdentityKey,
            accountIdentity: taskIdentity,
            previewOnly: task.previewOnly,
            resolvedBy: task.resolvedBy,
            missingFile,
            expectedCount: task.expectedCount, roundIndex: task.roundIndex,
            partial, outputs, canRescan: this.#canRescan(task),
            reviewable: followUp && Boolean(this.#accounts.get(task.accountId) && this.#reviewUrl(task)),
            recoverable: followUp && Boolean(this.#accounts.get(task.accountId) && this.#recoveryTurn(task)),
            legacyRecovery: followUp && !task.messageId && Boolean(this.#recoveryTurn(task)),
            at: task.createdAt,
            durationMs: task.durationMs,
            media: missingFile || task.media === undefined ? undefined : basename(task.media),
            filePath: task.media && join(this.mediaDir(), basename(task.media)),
            threadUrl: museThreadUrl(task.threadUrl),
            quotaBefore: task.quotaBefore,
            quotaAfter: task.quotaAfter,
            note: task.note,
            /** What was asked for. Tasks recorded before this field existed omit it. */
            prompt: task.prompt,
            references: task.references,
          };
        }),
      /**
       * The settings a user would otherwise have to edit YAML to change.
       *
       * Fourteen keys existed and none were visible in the UI, so every adjustment —
       * headless or not, how long an idle browser survives, the concurrency ceiling,
       * the generation timeouts — meant editing `cordis.patch.yml` and restarting.
       * Only the ones that make sense for a person to tune are listed; the rest are
       * internal.
       */
      settings: {
        headlessAfterLogin: config.headlessAfterLogin === true,
        idleReapSeconds: config.idleReapSeconds,
        maxLiveBrowsers: config.maxLiveBrowsers,
        autoRefreshQuotaSeconds: config.autoRefreshQuotaSeconds,
        imageTimeoutSeconds: config.imageTimeoutSeconds,
        videoTimeoutSeconds: config.videoTimeoutSeconds,
        maxAccountsPerTask: config.maxAccountsPerTask,
        showQuotaInComposer: config.showQuotaInComposer !== false,
        autoSetMemoryRule: config.autoSetMemoryRule === true,
        autoSetVideoRule: config.autoSetVideoRule === true,
        autoSubmitRandomName: config.autoSubmitRandomName !== false,
      },
      /** What the settings page cannot derive from the snapshot's other fields. */
      diagnostics: {
        stateRoot: this.#paths.root,
        taskCount: this.#tasks.list().length,
        mediaCount: this.#mediaCount(),
        browserRunning: this.#browser.runningAccounts().length,
        chromeSource: located.source,
        chromeConfigured: config.chromePath !== "" && config.chromePath !== undefined,
      },
      /**
       * Profile sizes, from the cache — never a synchronous disk walk.
       *
       * `snapshot()` is served to the composer pill every 45 seconds, and the walk
       * behind this figure measured 608 ms for 2136 files. Paying that on the Host
       * main thread, repeatedly, for a settings-page number was pure cost. The
       * cached reading is refreshed in the background instead; `undefined` on the
       * very first call, which the client renders as "computing".
       */
      profileBytes: this.#browser.cachedProfileSizes(),
      mediaBytes: this.#mediaBytes(),
      mediaDir: this.mediaDir(),
      paths: { root: this.#paths.root, profiles: this.#paths.profiles },
    };
  }

  // Called inside the page queue after the first verified sign-in. Existing rows
  // have no eligibility marker; a later verification cannot enroll them.
  async #firstLoginRule(accountId) {
    for (const rule of [SIDE_CHAT_RULE, VIDEO_RULE]) {
      if (!this.#accounts.get(accountId)?.[rule.eligible]) continue;
      if (this.settings()[rule.setting] !== true) {
        this.#accounts.update(accountId, { [rule.eligible]: false });
        continue;
      }
      await this.#applyMemoryRule(accountId, "set", true, rule);
    }
  }

  #manualRules = new Set();

  async changeMemoryRule(accountId, action, rule = SIDE_CHAT_RULE) {
    if (this.#manualRules.has(accountId) || this.busy) throw new Error("页面正被占用，请稍后再操作。");
    this.#manualRules.add(accountId);
    try {
      await this.runExclusive(rule.name, () => this.#applyMemoryRule(accountId, action, false, rule), { accountId });
      const receipt = this.#accounts.get(accountId)[rule.state].latest;
      return { ok: true, receipt, snapshot: this.snapshot() };
    } finally { this.#manualRules.delete(accountId); }
  }

  async #applyMemoryRule(accountId, action, automatic, rule) {
    const account = this.#accounts.get(accountId);
    if (!account) throw new Error("找不到这个账号。");
    const previous = account[rule.state]?.latest;
    const recheck = action === "recheck";
    const importReceipt = recheck && !previous && rule === VIDEO_RULE;
    if (recheck && !importReceipt) {
      if (previous?.outcome !== "unconfirmed") throw new Error("此账号没有待确认的规则操作。");
      action = previous.action;
    }
    const requestId = recheck ? previous?.requestId : randomUUID();
    const prompt = importReceipt ? undefined : (recheck && previous.importedPrompt) || ruleMessage(action, requestId, rule);
    const lastConfirmed = account[rule.state]?.lastConfirmed;
    const previouslyPossible = account[rule.state]?.possiblyPresent === true;
    const record = recheck ? { ...previous, checkedAt: Date.now() } :
      { action, requestId, at: Date.now(), automatic, outcome: "not-sent", reply: "" };
    const save = () => {
      const confirmed = ["set", "removed", "absent"].includes(record.outcome);
      this.#accounts.update(accountId, { [rule.eligible]: false, [rule.state]: {
        name: rule.name, latest: { ...record }, lastConfirmed: confirmed ? { ...record } : lastConfirmed,
        possiblyPresent: confirmed ? record.outcome === "set" : previouslyPossible || (record.action === "set" && record.outcome === "unconfirmed"),
      } });
    };
    if (!recheck) save();
    try {
      await this.#browser.withPage(accountId, { url: MAIN_CHAT, visible: !this.settings().headlessAfterLogin,
        reuseOnly: automatic }, async raw => {
        const page = new MusePage(raw, this.#log);
        if ((await page.snapshot()).href !== MAIN_CHAT) await page.openThread({ url: MAIN_CHAT });
        else if (await page.waitReady() !== "ready") throw new Error("Muse 主聊天尚未就绪。");
        const session = await page.checkSession();
        if (session.verdict !== "signed-in") throw new Error("无法确认已登录的 Muse 主聊天。");
        if (recheck) {
          if (importReceipt) {
            const found = findVideoRequest(await readyRuleChat(page));
            if (!found) throw new Error("当前主聊天中没有可核对的视频原片规则请求。");
            Object.assign(record, { action: found.action, requestId: found.requestId,
              importedPrompt: found.prompt, at: record.checkedAt, automatic: false, outcome: "unconfirmed" });
          }
          const result = await readRuleReply(page, record.importedPrompt ?? prompt, record.action,
            Date.now() + 10_000, { legacy: !record.requestId });
          record.delivered = record.delivered || result.delivered;
          if (result.messageId) record.messageId = result.messageId;
          record.outcome = result.outcome;
          record.reply = result.reply || record.reply;
          record.detail = result.detail;
          record.legacyHistory = !record.requestId;
          return;
        }
        const baseline = await readyRuleChat(page);
        const previousAction = previous?.action;
        const ownDraft = ["set", "remove"].includes(previousAction) &&
          baseline.composer.text === ruleMessage(previousAction, previous.requestId, rule);
        if (baseline.stop || (baseline.composer.text && !ownDraft) || baseline.composer.attachments) {
          throw new Error("主聊天正在回复或有未发送的草稿。");
        }
        if (automatic && this.settings()[rule.setting] !== true) return;
        await page.setPrompt(prompt);
        // Persist uncertainty before crossing the one-send boundary, including across a crash.
        record.outcome = "unconfirmed";
        save();
        const send = await page.sendOnce({ expectedPrompt: prompt, revision: {
          threadUrl: MAIN_CHAT.slice(0, -1), turn: baseline.users.length,
        } });
        if (!send.fired) {
          record.outcome = "not-sent";
          record.detail = send.reason;
        } else {
          Object.assign(record, await readRuleReply(page, prompt, action, Date.now() + 60_000));
        }
      });
    } catch (error) {
      if (importReceipt && !record.action) throw error;
      record.detail = error instanceof Error ? error.message : String(error);
    }
    save();
  }

  addAccount(label) {
    const account = this.#accounts.add(label);
    return { account, snapshot: this.snapshot() };
  }

  renameAccount(accountId, label) {
    if (this.#accounts.get(accountId) === undefined) {
      throw new MuseFailure("账号不存在。", { code: "UNKNOWN_ACCOUNT", kind: FAILURE.INVALID });
    }
    const trimmed = typeof label === "string" ? label.trim() : "";
    if (trimmed === "") {
      throw new MuseFailure("账号标签不能为空。", { code: "INVALID_LABEL", kind: FAILURE.INVALID });
    }
    const account = this.#accounts.rename(accountId, trimmed);
    return { ok: true, account, snapshot: this.snapshot() };
  }

  /**
   * Read the real Meta Account identifier for one signed-in profile.
   *
   * Reuses a running browser without touching its `muse.ai` tab; when no
   * browser is up, starts a short-lived headless instance solely to read
   * Meta Accounts Center and closes it afterwards so no extra RAM stays held.
   */
  async readAccountIdentity(accountId, { allowLaunch = true, timeoutMs = 18_000 } = {}) {
    if (this.busy !== undefined) {
      throw new MuseFailure("页面正被一个任务占用，请等它结束。", {
        code: "BUSY",
        kind: FAILURE.INVALID,
      });
    }
    const account = this.#accounts.get(accountId);
    if (account === undefined) {
      throw new MuseFailure("账号不存在。", { code: "UNKNOWN_ACCOUNT", kind: FAILURE.INVALID });
    }
    const wasRunning = this.#browser.isRunning(accountId);
    if (!wasRunning && !allowLaunch) {
      return {
        ok: false,
        error: "浏览器没有打开，无法读取真实账号。",
        snapshot: this.snapshot(),
      };
    }
    return this.runExclusive(
      `读取真实账号 ${safeAccountLabel(account.label)}`,
      async () => {
        let identity;
        try {
          identity = await this.#browser.withPage(
            accountId,
            {
              visible: false,
              reuseOnly: !allowLaunch,
              background: true,
              url: wasRunning ? undefined : "about:blank",
              timeoutMs: Math.max(timeoutMs, 25_000),
            },
            async (_rawPage, connection) => readMetaAccountIdentity(connection, { timeoutMs }),
          );
        } finally {
          if (!wasRunning) {
            await this.#browser.close(accountId, { reason: "真实账号读取完成" }).catch(() => {});
          }
        }
        if (!identity) {
          this.#accounts.update(accountId, this.#unconfirmIdentityPatch(accountId));
          return {
            ok: false,
            error: "未能从 Meta 账户中心读取到真实账号，请确认该账号已登录。",
            snapshot: this.snapshot(),
          };
        }
        this.#accounts.update(accountId, this.#identityPatch(accountId, identity, { confirmed: true }));
        return { ok: true, identity, snapshot: this.snapshot() };
      },
      { accountId },
    );
  }

  async removeAccount(accountId) {
    if (this.busy !== undefined) {
      throw new MuseFailure("页面正被一个任务占用，请等它结束。", {
        code: "BUSY",
        kind: FAILURE.INVALID,
      });
    }
    const account = this.#accounts.get(accountId);
    if (account === undefined) {
      throw new MuseFailure("账号不存在。", { code: "UNKNOWN_ACCOUNT", kind: FAILURE.INVALID });
    }
    await this.#browser.close(accountId, { reason: "删除账号" }).catch(() => {});
    /**
     * The profile must be gone before the account row disappears.
     *
     * Removing the row while `removeProfile` had failed left a ~130 MB directory
     * on disk that nothing could reach any more: the settings card lists accounts,
     * so no entry remained to trigger a cleanup, while `profileBytes` kept
     * reporting the orphan. The order below is what prevents that — if the
     * directory cannot be deleted, the account stays and the caller is told why.
     */
    const removedFiles = this.#paths.removeProfile(accountId);
    if (!removedFiles) {
      throw new MuseFailure(
        `账号 ${safeAccountLabel(account.label)} 的浏览器数据目录删不掉（可能仍被占用）。请关闭它的浏览器后重试，账号未删除。`,
        { code: "PROFILE_REMOVE_FAILED", kind: FAILURE.SHARED, stage: "remove" },
      );
    }
    this.#accounts.remove(accountId);
    this.#quotaCache.delete(accountId);
    this.#rateLimitRetries.delete(accountId);
    void this.#refreshSizeCaches();
    return { removed: true, removedFiles, snapshot: this.snapshot() };
  }

  selectAccount(accountId) {
    if (!this.#accounts.select(accountId)) {
      throw new MuseFailure("账号不存在。", { code: "UNKNOWN_ACCOUNT", kind: FAILURE.INVALID });
    }
    return this.snapshot();
  }

  /**
   * Open a visible sign-in window and report promptly.
   *
   * It must not block the HTTP request for the whole sign-in: a person may take
   * minutes, and a route that waits that long reads as a hung card. So it waits
   * only briefly — long enough to catch a profile that already holds a valid
   * session — then returns `waiting`, and the card polls `verify` while the user
   * finishes. `verify` is the same authenticated check either way.
   */
  async loginAccount(accountId, { waitSeconds = 10 } = {}) {
    const account = this.#accounts.get(accountId);
    if (account === undefined) {
      throw new MuseFailure("账号不存在。", { code: "UNKNOWN_ACCOUNT", kind: FAILURE.INVALID });
    }
    await this.#browser.openVisible(accountId, "https://muse.ai/");
    this.#accounts.update(accountId, {
      lastLoginAt: Date.now(),
      ...this.#unconfirmIdentityPatch(accountId),
    });

    const deadline = Date.now() + Math.max(3, Math.min(waitSeconds, 30)) * 1000;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      // Stop the moment the window is gone: a person who closed it abandoned the
      // sign-in, and a poll that kept calling `withPage` would silently launch a
      // fresh browser that looks like the plugin refusing to quit.
      if (!this.#browser.isRunning(accountId)) {
        return {
          ok: false,
          verdict: "closed",
          note: "登录窗口已关闭。需要时可以再点「打开登录窗口」。",
          snapshot: this.snapshot(),
        };
      }
      let verdict;
      try {
        verdict = await this.#browser.withPage(
          accountId,
          { visible: true, url: "https://muse.ai/", timeoutMs: 20_000 },
          async (rawPage, connection) => {
            const session = await new MusePage(rawPage, this.#log).checkSession();
            if (session.verdict === "signed-in" && !session.identity) {
              const metaIdentity = await readMetaAccountIdentity(connection, { timeoutMs: 12_000 }).catch(() => undefined);
              if (metaIdentity) session.identity = metaIdentity;
            }
            return session;
          },
        );
      } catch {
        continue;
      }
      if (verdict.verdict === "signed-in") {
        /**
         * A sign-in proves the session, not the quota — here too.
         *
         * This used to clear any cooldown on a passing check, on the reasoning
         * that the user was standing at the window and had just re-authenticated.
         * Measurement says otherwise: pressing "open sign-in window" on an
         * already-signed-in account cleared a cooldown that had not expired, with
         * **zero** panel reads. A session check is not evidence about a limit, so
         * the same rule as the generation entry applies — a cooldown is lifted
         * only by a panel read that shows usage below the cap.
         */
        this.#accounts.update(accountId, {
          status: ACCOUNT_STATUS.READY,
          statusReason: undefined,
          verifiedAt: Date.now(),
          ...(verdict.identity
            ? this.#identityPatch(accountId, verdict.identity, { confirmed: true })
            : this.#unconfirmIdentityPatch(accountId)),
        });
        const afterLogin = this.#accounts.get(accountId);
        const cleared =
          afterLogin?.identity === undefined || isIdentityConfirmed(afterLogin)
            ? await this.#clearCooldownOnPanelEvidence(accountId)
            : false;
        const verifiedAccount = this.#accounts.get(accountId);
        if (verifiedAccount?.autoRuleEligible || verifiedAccount?.autoVideoRuleEligible) {
          await this.runExclusive("新账号长期规则", () => this.#firstLoginRule(accountId), { accountId });
        }
        return {
          ok: true,
          verdict: "signed-in",
          cooldownCleared: cleared,
          snapshot: this.snapshot(),
        };
      }
    }
    return {
      ok: false,
      verdict: "waiting",
      note: "登录窗口已经打开。在窗口里完成登录后，点「验证登录」，或等设置卡自动检测。",
      snapshot: this.snapshot(),
    };
  }

  /**
   * Show this account's browser window and land on the thread page.
   *
   * Separate from `loginAccount`: that one waits for a sign-in to complete, which is the wrong behaviour when the session is
   * already fine and the user simply wants to look. Separate from `verifyAccount` too — verification is a real page
   * operation that competes with generation for the single page slot; showing a window must not become a task.
   *
   * The window is reused if the account already has one, so this is safe to press twice.
   */
  async openBrowser(accountId) {
    const account = this.#accounts.get(accountId);
    if (account === undefined) {
      throw new MuseFailure(`找不到账号 ${accountId}。`, { code: "NO_ACCOUNT", kind: FAILURE.INVALID });
    }

    const running = this.#browser.runningAccounts().includes(accountId);

    await this.#browser.open(accountId, {
      visible: true,
      url: THREAD_URL,
      timeoutMs: 90_000,
    });

    // Giving the user an interactive browser window lets them switch accounts
    // inside this profile; revoke confirmation so email-based selection must
    // re-confirm before use.
    this.#accounts.update(accountId, this.#unconfirmIdentityPatch(accountId));

    this.#log(`打开了 ${account.label} 的浏览器窗口`);
    return { ok: true, already: running, snapshot: this.snapshot() };
  }

  async quitBrowser(accountId) {
    const closed = await this.#browser.close(accountId, { reason: "用户在设置卡里关闭" });
    return { closed, snapshot: this.snapshot() };
  }

  /**
   * Delete every delivered media file, because the user asked to.
   *
   * Deliberately the only code path that removes media. The files are the product
   * of paid generations and are linked from past conversation messages, so the
   * decision belongs to whoever owns the disk and knows what they still want.
   *
   * **This breaks old links.** A conversation message whose player pointed at a
   * cleared file will report it missing, which is the honest outcome of deleting
   * the file; the count is returned so the settings card can say what happened
   * rather than just emptying the figure.
   */
  async clearMedia() {
    const dir = this.mediaDir();
    let removed = 0;
    let bytes = 0;
    let failed = 0;
    let why;
    try {
      mkdirSync(dir, { recursive: true });
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          // Reference scratch directories are per-task and carry nothing the user
          // asked to keep, so they go with the clear.
          if (entry.name.startsWith("refs-")) {
            try {
              if (await this.#removeInactiveRefDir(full)) removed += 1;
            } catch (error) {
              failed += 1;
              why ??= error instanceof Error ? error.message : String(error);
            }
          }
          continue;
        }
        try {
          const size = statSync(full).size;
          rmSync(full, { force: true });
          bytes += size;
          removed += 1;
        } catch (error) {
          /**
           * A file that will not delete is reported, not hidden.
           *
           * The earlier shape swallowed every error and returned the same `0` for
           * "nothing to delete" and "deletion is broken" — so a user pressing the
           * button saw no change and no reason. Those are different answers and
           * only one of them needs action.
           */
          failed += 1;
          why ??= error instanceof Error ? error.message : String(error);
        }
      }
    } catch (error) {
      why ??= error instanceof Error ? error.message : String(error);
      this.#log(`清空媒体目录失败：${why}`);
      return { ok: false, removed, bytes, failed, error: why, snapshot: this.snapshot() };
    }
    this.#mediaBytesCache = undefined;
    /**
     * Recompute the figure synchronously after a clear.
     *
     * The periodic refresh is async, so leaving the cache empty would make the
     * card show "computing" right after the user cleared — the one moment the number
     * matters most. Walking the (now small) directory here is cheap, and if anything
     * survived the deletion it is counted rather than assumed gone.
     */
    try {
      let remaining = 0;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        try {
          remaining += statSync(join(dir, entry.name)).size;
        } catch {
          /* gone between the two walks */
        }
      }
      this.#mediaBytesCache = remaining;
    } catch {
      this.#mediaBytesCache = 0;
    }
    this.#log(`已清空媒体目录：删除 ${removed} 项，释放 ${Math.round(bytes / 1024)} KB${failed > 0 ? `，${failed} 项未删除` : ""}`);
    return { ok: failed === 0, removed, bytes, failed, error: why, snapshot: this.snapshot() };
  }

  /**
   * Background quota refresh.
   *
   * The pill must show a live number without the user pressing anything (G2's
   * whole point), and it must never be the reason a window appears. Those two
   * requirements meet here:
   *
   *   - the timer wakes on its own interval and refreshes the *selected* account
   *     while the page is idle;
   *   - it passes `allowLaunch: false`, so a read happens only when a browser is
   *     already running. A quota readout is not worth opening a window for.
   *
   * A generation that just finished leaves its browser up for the idle window, so
   * the number right after a generation is the fresh one. With no browser at all
   * the pill keeps the last value and says it is waiting for the next generation,
   * which is exactly true.
   *
   * Every failure is swallowed: this is maintenance, and a failed background read
   * must not surface as an error the user has to dismiss.
   */
  #quotaRefreshTimer;
  maintain() {
    const stopReaper = this.#browser.startIdleReaper();
    /**
     * Reap browsers left behind by a previous Host process.
     *
     * A crash or force-quit skips `closeAll`, and the in-memory map starts empty
     * next launch — so the next `open` would start a second browser on the same
     * profile while the first keeps its memory. Doing this once at startup is what
     * keeps that from accumulating across restarts.
     */
    void this.#browser.reapOrphans().catch(() => {});
    if (this.#quotaRefreshTimer !== undefined) return stopReaper;

    // Sweep once on startup and at most once per ten minutes. A locked
    // directory can wait for the next pass, independently of UI polling.
    const housekeeping = new AbortController();
    let sweeping = false;
    const maintainFiles = () => {
      void this.#refreshSizeCaches();
      if (sweeping) return;
      sweeping = true;
      void this.#sweepRefDirs(housekeeping.signal)
        .catch(error => this.#log(`临时参考图清理失败：${error}`))
        .finally(() => { sweeping = false; });
    };
    const filesTimer = setInterval(maintainFiles, 10 * 60_000);
    filesTimer.unref?.();
    maintainFiles();

    const tick = () => {
      void (async () => {
        const config = this.settings();
        if (config.autoRefreshQuotaSeconds <= 0) return;
        // Never fight a task for the page; the task's own completion refreshes.
        if (this.busy !== undefined) return;
        const account =
          this.#accounts.selectedId === undefined
            ? this.#accounts.selected()
            : this.#accounts.get(this.#accounts.selectedId);
        if (account === undefined) return;
        if (account.status !== ACCOUNT_STATUS.READY) return;
        try {
          /**
           * Go through the queue, not around it.
           *
           * Checking `busy` and then calling `readQuota` directly leaves a window:
           * a task can start between the check and the read, and then two page
           * operations overlap (A20). `runExclusive` serialises it, and the busy
           * check above stays as a cheap early exit so an idle timer does not
           * queue work behind a long generation.
           */
          await this.readQuota(account.id, { force: true, allowLaunch: false });
        } catch {
          /* background maintenance: a failed read is not user-visible */
        }
      })();
    };

    const seconds = Number(this.settings().autoRefreshQuotaSeconds);
    const intervalMs = Math.max(30, Number.isFinite(seconds) && seconds > 0 ? seconds : 300) * 1000;
    const timer = setInterval(tick, intervalMs);
    timer.unref?.();
    this.#quotaRefreshTimer = timer;

    return () => {
      stopReaper?.();
      housekeeping.abort();
      clearInterval(filesTimer);
      if (this.#quotaRefreshTimer !== undefined) {
        clearInterval(this.#quotaRefreshTimer);
        this.#quotaRefreshTimer = undefined;
      }
    };
  }
}

/* ------------------------------------------------------------------ */
/* Plugin entry                                                        */
/* ------------------------------------------------------------------ */

export const inject = ["tools"];

export function apply(ctx, config) {
  const getConfig = () => (typeof config?.get === "function" ? config.get() : config);
  const log = (message) => {
    try {
      ctx.logger?.info?.(`dsh-muse-media: ${redactSensitiveText(message)}`);
    } catch {
      /* logging must never take the plugin down */
    }
  };

  let runtime;
  try {
    runtime = new MuseRuntime({ getConfig, log });
  } catch (error) {
    log(`初始化失败：${error instanceof Error ? error.message : String(error)}`);
    return;
  }

  // Services are read through `ctx.get(name)`, never the `ctx.<name>` property:
  // Cordis throws on an undeclared service property at activation, so probing
  // the property would fail the mount in a Host that lists the service only as
  // optional. `get` answers `undefined` instead.
  const bindAttachments = (hostCtx) => {
    const service = hostCtx.get("attachments");
    if (service === undefined) return;
    runtime.setAttachments(service);
  };

  /**
   * Wire the settings editor when the Host has one.
   *
   * Optional on purpose: `configEditor` is a Host capability, and a build without it
   * should leave the settings section read-only instead of failing the mount.
   */
  const bindConfigEditor = (hostCtx) => {
    const service = hostCtx.get("configEditor");
    if (service === undefined || typeof service.edit !== "function") return;
    runtime.setConfigEditor(service);
  };

  /* ---- tools ---- */
  const definitions = [imageTool(runtime), videoTool(runtime), quotaTool(runtime), readImagesTool(runtime)];
  const mountTools = (toolsCtx) => {
    const registry = toolsCtx.get("tools");
    if (registry === undefined || typeof registry.register !== "function") return;
    for (const definition of definitions) {
      try {
        const dispose = registry.register(definition);
        toolsCtx.effect(() => () => {
          try {
            dispose?.();
          } catch {
            /* ignore */
          }
        });
      } catch (error) {
        log(`工具 ${definition.name} 注册失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }
  };

  if (ctx.get("tools") !== undefined) mountTools(ctx);
  else ctx.inject(["tools"], (toolsCtx) => mountTools(toolsCtx));

  if (ctx.get("attachments") !== undefined) bindAttachments(ctx);
  else ctx.inject(["attachments"], (hostCtx) => bindAttachments(hostCtx));

  // `configEditor` is optional: the settings section stays read-only without it.
  if (ctx.get("configEditor") !== undefined) bindConfigEditor(ctx);
  else ctx.inject(["configEditor"], (hostCtx) => bindConfigEditor(hostCtx));

  /* ---- routes ---- */
  ctx.inject(["webServer", "connection"], (webCtx) => registerHttpRoutes(webCtx, runtime));

  /* ---- lifecycle ---- */
  ctx.effect(() => {
    const stopReaper = runtime.maintain();
    return () => {
      stopReaper?.();
      // Only browsers this plugin spawned are closed; nothing else is touched.
      void runtime.browser.closeAll("DSH 退出");
    };
  });
}
