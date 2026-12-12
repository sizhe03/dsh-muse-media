import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FAILURE, MuseFailure } from "./pool.js";

function invalid(message) {
  throw new MuseFailure(message, { code: "INVALID_ARGS", kind: FAILURE.INVALID });
}

const digest = parts => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const number = value => /^\d+$/.test(value) ? Number(value) : "零一二三四五六七八九十".indexOf(value.replace("两", "二"));

// Read only the initiating user's own text. DSH appends a result after each
// sibling call, so the last message need not be the assistant. Forks retain
// the user message id but get a different session id.
function invocation(exec) {
  const session = exec?.agent?.session;
  const messages = session?.deriveMessages?.() ?? [];
  const caller = messages.findLastIndex(msg => msg.role === "assistant" &&
    msg.content?.some(part => part.type === "tool-call" && part.id &&
      (part.id === exec.callId || part.id === exec.rootCallId)));
  const user = (caller < 0 ? messages : messages.slice(0, caller))
    .findLast(msg => msg.role === "user" && msg.source?.kind === "user");
  const text = user?.content?.filter(part => part.type === "text").map(part => part.text).join("\n") ?? "";
  const calls = messages[caller]?.content.filter(p => p.type === "tool-call" && p.name === "muse_draw_image") ?? [];
  return { user, text: text.normalize("NFKC"), calls };
}

// Only unambiguous output/round instructions can constrain a call. Never infer
// a batch size from the number of inputs, filenames, prior messages or examples
// in the tool description.
function limits(raw) {
  // Chinese instructions commonly put spaces around Arabic numerals.
  const text = raw.replace(/[ \t]+/g, "");
  const rounds = text.match(/(?<![第\d])(\d+|[一二两三四五六七八九十])轮(?:生成|生图|[，,。:：、\s]|均执行|每轮|$)/)?.[1]
    ?? raw.match(/\b(\d+)\s+rounds\b/i)?.[1];
  const each = text.match(/每轮(?:生成|输出|出图|返回|交付|要|各)?\s*(\d+|[一二两三四五六七八九十])\s*张(?=独立|图片|图像|图|原图|成品|[，,。.!！、\s]|$)(?!图(?:片|像)?(?:用作|作为|做|当|作)?(?:参考|素材|输入))/)?.[1]
    ?? raw.match(/\b(\d+)\s+(?:independent\s+)?images?\s+per round\b/i)?.[1];
  const together = text.match(/(?<![第上前那每\d])(?:[一1]次性?|一轮内)(?:生成|输出|出图|画出|画)(\d+|[一二两三四五六七八九十])张(?!参考|素材|输入)/)?.[1];
  const once = /每轮(?:最多|只允许|仅允许|只能|只|仅)?(?:正式)?(?:[一1]次(?:正式)?(?:生成|生图|调用|提交)|(?:生成|生图|调用|提交){1,2}[一1]次)/.test(text)
    || /\b(?:one|1) (?:generation )?(?:call|request) per round\b/i.test(raw);
  const single = /(?:最多|只允许|仅允许|只能|只)(?:正式)?(?:[一1]次(?:正式生成调用|生成请求|调用|提交)|(?:生成|生图|调用|提交){1,2}[一1]次)/.test(text);
  if (!each && !once && !single && !together) return {};
  const target = each ?? together;
  return { rounds: rounds && (each || once || together) ? number(rounds) : 1, count: target ? number(target) : undefined };
}

export function imageRequest(record, exec) {
  const { roundIndex } = record;
  let { expectedCount } = record;
  if (expectedCount !== undefined && (!Number.isInteger(expectedCount) || expectedCount < 1 || expectedCount > 4)) {
    invalid("expectedCount 只接受 1 到 4 的整数，不能自动拆成多个请求。");
  }
  if (roundIndex !== undefined && (!Number.isSafeInteger(roundIndex) || roundIndex < 1)) {
    invalid("roundIndex 必须是从 1 开始的整数。");
  }
  const { user, text, calls } = invocation(exec);
  const { rounds, count } = limits(text);
  if (rounds !== undefined && (!Number.isSafeInteger(rounds) || rounds < 1)) invalid("要求的轮数无效，未发送。");
  if ((rounds || roundIndex || expectedCount > 1) && calls.length > 1) {
    invalid("检测到同一批中有多个 Muse 生图调用，本次未发送。每轮只用一个调用，所有方案放入同一条 prompt，填写 expectedCount 和 roundIndex，逐轮执行。");
  }
  if (count === 0 || count > 4) invalid("每轮只支持 1 至 4 张。未发送，请核对生成计划。");
  if (count === 1 && expectedCount === undefined) expectedCount = 1;
  if (count && count !== expectedCount) {
    invalid("本轮须填写 expectedCount=" + count + "，并把所有方案写进同一条 prompt。未发送，请勿拆单。");
  }
  const index = roundIndex ?? (rounds === 1 ? 1 : undefined);
  if (rounds && (!index || index > rounds)) invalid("请填写 roundIndex（1 至 " + rounds + "），每轮仅一次调用。未发送。");
  if (index && !user?.id) invalid("无法核实 DSH 原用户消息，不能保证每轮调用次数。本次未发送。");
  const scope = user?.id || exec?.agent?.session?.id;
  const requestKey = index ? digest(["round", user.id, index])
    : scope && exec?.callId ? digest(["call", scope, exec.callId]) : undefined;
  return { expectedCount, roundIndex: index, requestKey };
}

// In-flight calls are reserved synchronously before preparing references.
// Round receipts are exclusive files, independent of the rolling task list.
// Write them immediately before the send journal, never on local validation.
// A lost reply, account change, fork or restart must not free a spent round.
export class ImageRequests {
  #pending = new Map();
  #dir;

  constructor(root) {
    this.#dir = join(root, "image-rounds");
  }

  #duplicate(taskId, tasks) {
    const task = taskId && tasks.get(taskId);
    const hint = task?.state === "delivered" ? "请用 muse_read_images 读取已有图片。"
      : "请先核实原任务状态，不要重发。";
    throw new MuseFailure("本次未发送，已有同一轮或同一调用的任务" +
      (taskId ? " " + taskId : "") + "。" + hint, { code: "DUPLICATE_IMAGE_REQUEST", kind: FAILURE.INVALID });
  }

  reserve(task, tasks) {
    if (!task.requestKey) return;
    const key = task.requestKey;
    const prior = this.#pending.get(key) ?? tasks.list().find(t => t.requestKey === key && t.sendAttemptedAt)?.id;
    if (prior) this.#duplicate(prior, tasks);
    if (task.roundIndex) {
      try {
        const id = readFileSync(join(this.#dir, key), "utf8");
        this.#duplicate(id, tasks);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
    this.#pending.set(key, task.id);
  }

  mark(task, tasks) {
    if (!task.roundIndex || !task.requestKey) return;
    mkdirSync(this.#dir, { recursive: true });
    try {
      writeFileSync(join(this.#dir, task.requestKey), task.id, { flag: "wx", flush: true });
    } catch (error) {
      if (error.code === "EEXIST") this.#duplicate(undefined, tasks);
      throw error;
    }
  }

  finish(task, current) {
    if (!task.requestKey) return;
    this.#pending.delete(task.requestKey);
    if (!task.roundIndex || !current || current.sendAttemptedAt) return;
    const path = join(this.#dir, task.requestKey);
    try {
      if (readFileSync(path, "utf8") === task.id) rmSync(path);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
}
