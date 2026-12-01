import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { MusePage, museThreadUrl } from "./muse.js";
import { TASK_STATE } from "./store.js";

export function needsFollowUp(task) {
  return task?.state === TASK_STATE.UNKNOWN || task?.state === TASK_STATE.GENERATED_UNSAVED;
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

export async function visitTaskThread(browser, task, url, { review, visible, log, parent, onRound }) {
  const running = browser.runningAccounts().find(row => row.accountId === task.accountId);
  if (review && running?.visible === false) await browser.close(task.accountId, { reason: "打开可见窗口核对成品" });
  return browser.withPage(task.accountId, { url, visible: review || visible }, async raw => {
    const page = new MusePage(raw, log);
    await page.openThread({ url });
    if (review) {
      await raw.send("Page.bringToFront");
      if (museThreadUrl((await page.snapshot()).href) !== url) throw new Error("已打开原账号，但未能定位到已保存的 Muse 对话。");
      return;
    }
    if ((await page.checkSession()).verdict !== "signed-in") throw new Error("请先登录这条任务使用的 Muse 账号。");
    try {
      const verifiedParent = parent?.messageId && parent.accountId === task.accountId &&
        museThreadUrl(parent.threadUrl) === url && parent.turn + 1 === task.turn;
      return await page.waitMedia({ users: [], agents: [], attachments: [] }, {
        kind: task.kind, deadline: Date.now() + 30_000,
        savedRound: { threadUrl: url, messageId: task.messageId, turn: task.turn },
        ...(verifiedParent && task.prompt ? {
          revision: { threadUrl: url, messageId: parent.messageId, turn: parent.turn },
          expectedPrompt: task.prompt, onRound,
        } : {}),
      });
    } catch (error) {
      if (error.code === "MEDIA_TIMEOUT") throw new Error("本次未读到这条消息的成品。可稍后再找，或到 Muse 核对。");
      throw error;
    }
  });
}
