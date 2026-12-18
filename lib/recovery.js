import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { MusePage, museThreadUrl, THREAD_URL } from "./muse.js";
import { TASK_STATE } from "./store.js";

const ALLOWED_MEDIA_STAGES = new Set([
  "anchor-pending",
  "unsupported-format",
  "fetch-failed",
  "size-unsettled",
  "player-no-source",
  "video-card-no-player",
  "profile-gate",
  "attribution-mismatch",
  "no-player",
]);

const ALLOWED_FETCH_CODES = new Set([
  "no-src",
  "deadline",
  "http-4xx",
  "http-5xx",
  "http-error",
  "chunk-error",
  "fetch-error",
]);

const DIAGNOSTIC_COUNT_KEYS = [
  "polls",
  "turn",
  "foreign",
  "unsettled",
  "tries",
  "failed",
  "format",
  "exhausted",
];

/**
 * Format an allowlisted, leak-free timeout diagnostic summary for recovery errors.
 *
 * Only fixed stage/fetch enum codes and non-negative safe integer counters are
 * accepted. Unknown stages, malformed counts, raw error messages, page tails,
 * URLs, tokens, accounts, and IDs are never forwarded.
 */
export function formatRecoveryTimeoutDiagnostic(diagnostic) {
  if (!diagnostic || typeof diagnostic !== "object") return "";
  const stage = typeof diagnostic.stage === "string" ? diagnostic.stage : "";
  if (!ALLOWED_MEDIA_STAGES.has(stage)) return "";
  const parts = [`stage=${stage}`];
  for (const key of DIAGNOSTIC_COUNT_KEYS) {
    const value = diagnostic[key];
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
      parts.push(`${key}=${value}`);
    }
  }
  if (typeof diagnostic.fetch === "string" && ALLOWED_FETCH_CODES.has(diagnostic.fetch)) {
    parts.push(`fetch=${diagnostic.fetch}`);
  }
  return `[${parts.join("; ")}]`;
}

export function needsFollowUp(task) {
  return task?.state === TASK_STATE.UNKNOWN || task?.state === TASK_STATE.GENERATED_UNSAVED;
}

// Only used to recognise historical submissions. Never included in a new request.
export const LEGACY_INDEPENDENT_HINT =
  "请独立完成本次生成，以本条描述和本次上传的参考素材为准。除非本条明确要求延续，否则不要沿用以往对话或作品中的角色、场景、构图和风格。";

export function canTraceFreshTask(task) {
  return !task.parentTaskId && Boolean(task.prompt?.trim()) && Number.isSafeInteger(task.createdAt) &&
    Number.isSafeInteger(task.sendAttemptedAt) && task.sendAttemptedAt >= task.createdAt;
}

// One draft opened for this task, then exactly one saved thread near its send.
// History only proposes a URL. The page must independently identify the submission.
export async function legacyThreadUrl(profileDir, task) {
  if (!canTraceFreshTask(task)) return;
  const chromeTime = ms => (BigInt(ms) + 11644473600000n) * 1000n;
  let db, rows;
  try {
    const { DatabaseSync } = await import("node:sqlite");
    db = new DatabaseSync(join(profileDir, "Default", "History"), { readOnly: true });
    rows = db.prepare(`SELECT urls.url, visits.visit_time >= ? AS after_send FROM visits
      JOIN urls ON visits.url = urls.id WHERE visits.visit_time BETWEEN ? AND ?
      AND urls.url LIKE 'https://muse.ai/thread/%' ORDER BY visits.visit_time, visits.id LIMIT 65`)
      .all(chromeTime(task.sendAttemptedAt), chromeTime(Math.max(task.createdAt, task.sendAttemptedAt - 60_000)),
        chromeTime(task.sendAttemptedAt + 60_000));
  } catch (cause) {
    if ([5, 6].includes(cause.errcode & 255) || /database is (?:locked|busy)/i.test(cause.message)) {
      throw Object.assign(new Error("该账号的浏览器正在占用历史记录。请关闭该账号的 Muse 浏览器后再点找回。"), { code: "HISTORY_BUSY", cause });
    }
    throw new Error("无法读取该账号的浏览器历史。可在 Muse 核对后关联已下载的文件。");
  } finally {
    db?.close();
  }
  if (rows.length >= 65) return;
  // Browser startup and openThread may both visit the same empty composer.
  const firstSaved = rows.findIndex(row => row.url !== THREAD_URL);
  if (firstSaved < 1 || rows.slice(0, firstSaved).some(row => row.after_send)) return;
  const saved = rows.slice(firstSaved);
  if (!saved.length || saved.some(row => !row.after_send || !museThreadUrl(row.url))) return;
  const urls = new Set(saved.map(row => museThreadUrl(row.url)));
  if (urls.size === 1) return [...urls][0];
}

async function identifyLegacyRound(page, task, url, parent, turn) {
  const deadline = Date.now() + 12_000;
  const matches = async (snapshot, i, prompt) => prompt && snapshot.users[i]?.id &&
    (await page.matchesSubmission(snapshot, snapshot.users[i], i, prompt, deadline) ||
     await page.matchesSubmission(snapshot, snapshot.users[i], i, LEGACY_INDEPENDENT_HINT + "\n\n" + prompt, deadline));
  do {
    const s = await page.snapshot(deadline);
    if (museThreadUrl(s.href) === url && await matches(s, turn - 1, task.prompt)) {
      if (parent && !(parent.messageId ? s.users[turn - 2]?.id === parent.messageId : await matches(s, turn - 2, parent.prompt))) {
        throw new Error("无法核对上一轮消息，未关联这次续改的成品。");
      }
      for (let i = 0; i < s.users.length; i++) {
        if (i !== turn - 1 && await matches(s, i, task.prompt)) throw new Error("原对话里有重复提示词，请核对后手动关联成品。");
      }
      return { threadUrl: url, turn, messageId: s.users[turn - 1].id };
    }
    await delay(350);
  } while (Date.now() < deadline);
  throw new Error("原对话里未能核对本轮完整提示词。可在 Muse 核对后关联已下载的文件。");
}

function mediaExtension(head, kind) {
  if (kind === "image") {
    if (head.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) && head.toString("ascii", 12, 16) === "IHDR") return ".png";
    if (head[0] === 255 && head[1] === 216 && head[2] === 255) return ".jpg";
    if (/^GIF8[79]a/.test(head.toString("ascii", 0, 6))) return ".gif";
    if (head.toString("ascii", 0, 4) === "RIFF" && head.toString("ascii", 8, 12) === "WEBP" &&
        ["VP8 ", "VP8L", "VP8X"].includes(head.toString("ascii", 12, 16))) return ".webp";
  } else if (kind === "video") {
    if (head.subarray(0, 4).equals(Buffer.from("1a45dfa3", "hex")) && head.includes(Buffer.from("webm"))) return ".webm";
    if (head.toString("ascii", 4, 8) === "ftyp") {
      const brand = head.toString("ascii", 8, 12);
      if (brand === "qt  ") return ".mov";
      if (/^(?:iso[m2-9]|mp4[12]|avc1|dash|M4V |MSNV)$/.test(brand)) return ".mp4";
    }
  }
  throw new Error(kind === "video" ? "请选择 MP4、MOV 或 WebM 视频文件。" : "请选择 PNG、JPEG、WebP 或 GIF 图片文件。");
}

// Only the bytes selected by the user cross this boundary. Stage outside the
// playback directory so an interrupted upload never becomes a playable file.
export async function importTaskFile(stream, root, mediaDir, kind) {
  const id = randomUUID();
  const temporary = join(root, "import-" + id + ".part");
  try {
    await pipeline(stream, createWriteStream(temporary, { flags: "wx" }));
    const fd = await open(temporary, "r");
    let ext;
    try {
      const head = Buffer.alloc(4096);
      const { bytesRead } = await fd.read(head, 0, head.length, 0);
      ext = mediaExtension(head.subarray(0, bytesRead), kind);
    } finally {
      await fd.close();
    }
    await mkdir(mediaDir, { recursive: true });
    const file = join(mediaDir, "muse-" + id + ext);
    await rename(temporary, file);
    return file;
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function visitTaskThread(browser, task, url, { review, visible, log, parent, onRound, onProfileGate, rescan = false }) {
  const running = browser.runningAccounts().find(row => row.accountId === task.accountId);
  if (review && running?.visible === false) await browser.close(task.accountId, { reason: "打开可见窗口核对成品" });
  return browser.withPage(task.accountId, { url, visible: review || visible }, async (raw, connection) => {
    const page = new MusePage(raw, log);
    await page.openThread({ url });
    if (review) {
      await raw.send("Page.bringToFront");
      if (museThreadUrl((await page.snapshot()).href) !== url) throw new Error("已打开原账号，但未能定位到已保存的 Muse 对话。");
      return;
    }
    const session = await page.checkSession();
    if (session.verdict !== "signed-in") throw new Error("请先登录这条任务使用的 Muse 账号。");
    const boundProfileGate = typeof onProfileGate === "function"
      ? (opts) => onProfileGate(page, { connection, ...opts })
      : undefined;
    if (boundProfileGate) {
      let initialSnap;
      try {
        initialSnap = await page.snapshot();
      } catch {
        initialSnap = undefined;
      }
      if (initialSnap?.profileGate === true) {
        const gate = await boundProfileGate({ deadline: Date.now() + 15_000 });
        if (!gate?.resolved) {
          throw Object.assign(
            new Error(
              rescan
                ? "原任务已保留，请勿重新生成。请在原账号处理 Muse 提示，然后回到生成记录使用「补取本轮图片」。"
                : "原任务已保留，请勿重新生成。请在原账号处理 Muse 提示，然后回到生成记录找回成品。",
            ),
            { code: "PROFILE_NAME_REQUIRED" },
          );
        }
      }
    }
    try {
      let savedRound = { threadUrl: url, messageId: task.messageId, turn: task.turn, ...(task.replyIds?.length ? { replyIds: task.replyIds } : {}) };
      if (!task.messageId) {
        savedRound = await identifyLegacyRound(page, task, url, parent, task.turn);
        onRound(savedRound);
      }
      const verifiedParent = parent?.messageId && parent.accountId === task.accountId &&
        museThreadUrl(parent.threadUrl) === url && parent.turn + 1 === task.turn;
      return await page.waitMedia({ users: [], agents: [], attachments: [] }, {
        kind: task.kind, deadline: Date.now() + 30_000,
        savedRound, expectedCount: task.expectedCount,
        ...(boundProfileGate ? { onProfileGate: boundProfileGate } : {}),
        ...(verifiedParent && task.prompt ? {
          revision: { threadUrl: url, messageId: parent.messageId, turn: parent.turn },
          expectedPrompt: task.prompt, onRound,
        } : {}),
      });
    } catch (error) {
      if (error.code === "PROFILE_NAME_REQUIRED") {
        throw Object.assign(
          new Error(
            rescan
              ? "原任务已保留，请勿重新生成。请在原账号处理 Muse 提示，然后回到生成记录使用「补取本轮图片」。"
              : "原任务已保留，请勿重新生成。请在原账号处理 Muse 提示，然后回到生成记录找回成品。",
          ),
          { code: "PROFILE_NAME_REQUIRED" },
        );
      }
      if (error.code === "MEDIA_TIMEOUT") {
        const diag = formatRecoveryTimeoutDiagnostic(error.mediaDiagnostic);
        if (error.mediaDiagnostic?.stage === "video-card-no-player") {
          throw new Error(
            "本次已检测到视频卡片，但未能自动读取到可播放视频。" +
              (diag ? `（诊断：${diag}）` : "") +
              "请打开原对话手动下载视频，并关联本地文件。",
          );
        }
        throw new Error(
          "本次未读到这条消息的成品。" +
            (diag ? `（诊断：${diag}）` : "") +
            "可稍后再找，或到 Muse 核对。",
        );
      }
      throw error;
    }
  });
}
