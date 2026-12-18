import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FAILURE, MuseFailure } from "./pool.js";

function invalid(message) {
  throw new MuseFailure(message, { code: "INVALID_ARGS", kind: FAILURE.INVALID });
}

const digest = parts => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
export const roundRequestKey = (userId, roundIndex) => digest(["round", userId, roundIndex]);
const WORD_NUM = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
const number = value => {
  if (/^\d+$/.test(value)) return Number(value);
  const lower = value.toLowerCase();
  if (Object.hasOwn(WORD_NUM, lower)) return WORD_NUM[lower];
  return "零一二三四五六七八九十".indexOf(value.replace("两", "二"));
};

const CLAUSE_SPLIT = /[，,。！？!?;；\n]+/;
const ZH_EDIT_ACTION = /(?:续改|继续修改|二次修改|修改|微调|精修|重绘|改图)/;
const ZH_CLAUSE_NEGATED_EDIT =
  /(?:不要|不能|不可|不得|不用|无需|不必|无须|禁止|切勿|严禁|别|勿|不再|不|非)(?:再|继续|去|进行|做|执行|尝试)?[^\n]{0,12}(?:续改|继续修改|二次修改|修改|微调|精修|重绘|改图|改)/;
const ZH_NEGATION = /(?:不要|不能|不可|不得|不用|无需|不必|无须|禁止|切勿|严禁|别|勿|不再)/;
const EN_EDIT_VERB = /\b(?:revise|edit|refine|modify|tweak)\b/i;
const EN_CLAUSE_NEGATED_EDIT =
  /\b(?:don't|do\s+not|cannot|can't|never|without|no|not|skip|avoid)\b[^.!?;,\n]{0,24}\b(?:revise|edit|refine|modify|tweak)\b/i;
const EN_NEGATION = /\b(?:don't|do\s+not|cannot|can't|never|without|no|not|skip|avoid)\b/i;
const ZH_PER_ROUND_ONCE =
  /每轮(?:最多|只允许|仅允许|只能|只|仅)?(?:正式)?(?:[一1]次(?:正式)?(?:生成|生图|调用|提交)|(?:生成|生图|调用|提交){1,2}[一1]次)/g;
const EN_PER_ROUND_ONCE =
  /\b(?:(?:at\s+most|only|just)\s+)?(?:one|1)\s+(?:formal\s+)?(?:generation\s+)?(?:call|request|generation|submission)\s+per\s+round\b/gi;

function splitClauses(text) {
  return text.split(CLAUSE_SPLIT).map(part => part.trim()).filter(Boolean);
}

function isFeatureChecklist(raw, text) {
  // Explicit sequential execution instructions (e.g. "测试插件。请先一次生成四张图片，然后续改第一张。")
  // are concrete execution plans, never unconstrained feature checklists.
  const hasSequentialCommand =
    /(?:请先|先[^\n。！？!?]{0,24}(?:再|然后|随后|接着|之后)|(?:然后|随后|接着|完成后)(?:对|把|将|再)?[^\n。！？!?]{0,12}(?:续改|修改|微调|编辑|改))/.test(text)
    || /\b(?:first\b[^.!?\n]{0,40}\bthen|and\s+then|afterwards?)\b/i.test(raw);
  if (hasSequentialCommand) return false;

  // Require an explicit checklist/focus heading followed by a colon where the
  // enumerated segment contains positive, non-imperative parallel capability items.
  const zhChecklistMatch =
    /(?:重点|主要|本次|需要|顺便)?(?:测试|验证|验收|检查|覆盖|功能清单|测试清单|验收清单|检查清单|测试项|测试内容|测试插件)\s*[:：]\s*([^\n。！？!?]+)/.exec(text);
  const enChecklistMatch =
    /\b(?:focus(?:ing)?\s+on|test\s+plan|checklist|features?\s+to\s+test|test\s+the\s+plugin\s*:)\s*:?\s*([^\n.!?]+)/i.exec(raw);
  const listSegment = zhChecklistMatch?.[1] ?? enChecklistMatch?.[1];
  if (!listSegment) return false;

  // Explicit execution imperatives ("请一次生成...") or prohibitive/negated clauses
  // ("不要再续改") inside the segment cannot relax a generation constraint.
  if (/^请|请(?:一次|先|生成|画|帮我|为我|直接|立即)|\bplease\b/i.test(listSegment.trim())) return false;
  if (ZH_NEGATION.test(listSegment) || EN_NEGATION.test(listSegment)) return false;

  const zhBatchRx = /(?:[一1]次性?|一轮内)(?:生成|输出|出图|画出|画)(?:\d+|[一二两三四五六七八九十])张/;
  const enBatchRx =
    /\b(?:generat(?:e|ing)|creat(?:e|ing)|draw(?:ing)?|output(?:ting)?|produc(?:e|ing))\s+(?:\d+|one|two|three|four)\s+(?:independent\s+)?images?\s+(?:in\s+(?:one|1|a\s+single)\s+(?:call|request|round|go|shot)|at\s+once)\b/i;
  const otherCapRx =
    /(?:续改|继续修改|补取|找回|视频|额度|切号|换号|多账号|重命名|隐私|旁聊|规则)|\b(?:revis(?:e|ion)|edit(?:ing)?|recover(?:y)?|rescan|video|quota|account)\b/i;

  const isZh = Boolean(zhChecklistMatch);
  const items = listSegment
    .split(isZh ? /(?:[、;；]|以及|及其|及|和|与)/ : /(?:[,;]|\band\b)/i)
    .map(part => part.trim())
    .filter(Boolean);
  if (items.length < 2) return false;

  let positiveBatchItem = false;
  let positiveOtherCapability = false;
  for (const item of items) {
    if (ZH_CLAUSE_NEGATED_EDIT.test(item) || EN_CLAUSE_NEGATED_EDIT.test(item) || ZH_NEGATION.test(item) || EN_NEGATION.test(item)) {
      return false;
    }
    if (zhBatchRx.test(item) || enBatchRx.test(item)) {
      positiveBatchItem = true;
    } else if (otherCapRx.test(item)) {
      positiveOtherCapability = true;
    }
  }
  return positiveBatchItem && positiveOtherCapability;
}

function hasExplicitFollowUpRevision(raw, text) {
  // Evaluate negation per clause and action so a negated verb ("不要再续改")
  // can never be matched again as a bare positive verb ("续改").
  for (const clause of splitClauses(text)) {
    if (!ZH_EDIT_ACTION.test(clause)) continue;
    if (ZH_CLAUSE_NEGATED_EDIT.test(clause)) continue;
    if (
      /(?:续改|继续修改|二次修改)/.test(clause)
      || /(?:再|然后|随后|接着|之后|完成后)(?:对[^\n]{0,12})?(?:修改|微调|精修|重绘|改图)/.test(clause)
      || /(?:对|选|挑)[^\n]{0,12}(?:修改|微调|精修|改图)/.test(clause)
    ) {
      return true;
    }
  }
  for (const clause of splitClauses(raw)) {
    if (!EN_EDIT_VERB.test(clause)) continue;
    if (EN_CLAUSE_NEGATED_EDIT.test(clause)) continue;
    if (/\b(?:then|and\s+then|after(?:wards?)?)\b[^.!?;,\n]{0,20}\b(?:revise|edit|refine|modify|tweak)\b/i.test(clause)) {
      return true;
    }
  }
  return false;
}

function hasStandaloneExistingEdit(raw, text) {
  const zhPriorTarget = /(?:上一张|上张|上一版|原图|这张图|这幅图|刚才那张|刚才生成的|之前那张|之前生成的|已有作品|那张图)/;
  const zhModifyAction = /(?:把[^\n]{0,16}(?:改成|改为|换成|调整为|调成)|将[^\n]{0,16}(?:改成|改为|换成|调整为|调成)|续改|继续修改|修改|微调|精修|重绘|改图|只改)/;
  for (const clause of splitClauses(text)) {
    if (ZH_CLAUSE_NEGATED_EDIT.test(clause)) continue;
    if (zhPriorTarget.test(clause) && (zhModifyAction.test(clause) || /改|换|调|加|去|删|变/.test(clause))) {
      return true;
    }
    if (/(?:续改|继续修改|二次修改|只改)/.test(clause)) {
      return true;
    }
  }
  const enPriorTarget = /\b(?:previous|last|existing|original|that|this|the)\s+(?:image|picture|photo|artwork|one|generation)\b/i;
  const enModify = /\b(?:edit|revise|refine|modify|tweak|change|replace|turn)\b/i;
  for (const clause of splitClauses(raw)) {
    if (EN_CLAUSE_NEGATED_EDIT.test(clause)) continue;
    if (enPriorTarget.test(clause) && enModify.test(clause)) return true;
  }
  return false;
}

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
  const together = text.match(/(?<![第上前那每\d])(?:[一1]次性?|一轮内)(?:生成|输出|出图|画出|画)(\d+|[一二两三四五六七八九十])张(?!参考|素材|输入)/)?.[1]
    ?? raw.match(/\b(?:generate|create|draw|output|produce)\s+(\d+|one|two|three|four)\s+(?:independent\s+)?images?\s+(?:in\s+(?:one|1|a\s+single)\s+(?:call|request|round|go|shot)|at\s+once)\b/i)?.[1]
    ?? raw.match(/\b(?:in\s+(?:one|1|a\s+single)\s+(?:call|request|round))\b[^.!?\n]{0,40}\b(\d+|one|two|three|four)\s+(?:independent\s+)?images?\b/i)?.[1];
  const once = ZH_PER_ROUND_ONCE.test(text) || EN_PER_ROUND_ONCE.test(raw);
  ZH_PER_ROUND_ONCE.lastIndex = 0;
  EN_PER_ROUND_ONCE.lastIndex = 0;
  // Strip per-round cap clauses before testing whole-request single-call caps so
  // "每轮最多一次调用" cannot trigger `single`, while a separately stated whole-request
  // cap (e.g. "整条指令只生成一次") is still enforced.
  const textWithoutPerRound = text.replace(ZH_PER_ROUND_ONCE, " ");
  const rawWithoutPerRound = raw.replace(EN_PER_ROUND_ONCE, " ");
  const single = /(?:最多|只允许|仅允许|只能|只)(?:正式)?(?:[一1]次(?:正式生成调用|生成请求|调用|提交)|(?:生成|生图|调用|提交){1,2}[一1]次)/.test(textWithoutPerRound)
    || /\b(?:at\s+most|only|just)\s+(?:one|1)\s+(?:formal\s+)?(?:generation\s+)?(?:call|request|generation|submission)\b/i.test(rawWithoutPerRound)
    || /\b(?:generate|call|submit)\s+(?:only\s+)?once\b/i.test(rawWithoutPerRound);
  if (!each && !once && !single && !together) return {};
  // A parallel plugin feature checklist enumerating capabilities (e.g. "测试插件，重点测试：一次生成四张图片、续改及补取。")
  // is not a strict single-round cap unless an explicit call-count/round restriction or sequential plan is stated.
  if (together && !each && !once && !single && !rounds && isFeatureChecklist(raw, text)) {
    return {};
  }
  const target = each ?? together;
  const resolvedRounds = single ? 1 : (rounds && (each || once || together) ? number(rounds) : 1);
  const count = target ? number(target) : undefined;
  const allowsFollowUpRevision = !single && hasExplicitFollowUpRevision(raw, text);
  const allowsStandaloneEdit =
    !together && !each && resolvedRounds === 1 && (single || once) && hasStandaloneExistingEdit(raw, text);
  return {
    rounds: resolvedRounds,
    count,
    allowsFollowUpRevision,
    allowsStandaloneEdit,
  };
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
  const continueFromTaskId = typeof record.continueFromTaskId === "string"
    ? record.continueFromTaskId.trim()
    : record.continueFromTaskId;
  const { user, text, calls } = invocation(exec);
  const { rounds, count, allowsFollowUpRevision, allowsStandaloneEdit } = limits(text);
  if (rounds !== undefined && (!Number.isSafeInteger(rounds) || rounds < 1)) invalid("要求的轮数无效，未发送。");
  if ((rounds || roundIndex || expectedCount > 1) && calls.length > 1) {
    invalid("检测到同一批中有多个 Muse 生图调用，本次未发送。每轮只用一个调用，所有方案放入同一条 prompt，填写 expectedCount 和 roundIndex，逐轮执行。");
  }
  if (count === 0 || count > 4) invalid("每轮只支持 1 至 4 张。未发送，请核对生成计划。");

  // Constrained generation instructions must never blindly bypass limits just
  // because `continueFromTaskId` is present. Distinguish:
  //   1) A fresh message whose sole constrained action is editing an existing
  //      work once (`allowsStandaloneEdit`): consumes this message's single
  //      durable round-1 slot `roundRequestKey(user.id, 1)`.
  //   2) A multi-step constrained message asking for new generation first and a
  //      follow-up edit (`allowsFollowUpRevision`): independently validated and
  //      durably keyed by `(user.id, revisionRound)` with parent-round verification.
  if ((rounds || count) && record.continueFromTaskId !== undefined) {
    if (typeof continueFromTaskId !== "string" || continueFromTaskId === "") {
      invalid("continueFromTaskId 必须是非空任务编号，未发送。");
    }
    if (!user?.id) {
      invalid("无法核实 DSH 原用户消息，不能安全校验续改次数；如需续改已有作品，请另发一条用户消息。");
    }
    if (allowsStandaloneEdit) {
      if (roundIndex !== undefined && roundIndex !== 1) {
        invalid("本条消息仅允许执行一次续改，请省略 roundIndex 或填写 roundIndex=1；如需再次修改，请另发一条用户消息。");
      }
      if (count && count !== expectedCount) {
        invalid("本轮须填写 expectedCount=" + count + "，未发送。");
      }
      return {
        expectedCount,
        roundIndex: 1,
        requestKey: roundRequestKey(user.id, 1),
        durableKey: true,
        constrainedRevision: "standalone",
      };
    }
    if (!allowsFollowUpRevision) {
      invalid("当前受限生成指令未要求在同一条消息内续改，不能跳过轮次限制；如需续改已有作品，请另发一条用户消息。");
    }
    const revisionRound = (rounds ?? 1) + 1;
    if (roundIndex !== undefined && roundIndex !== revisionRound) {
      invalid("本条受限指令中的续改请省略 roundIndex 或填写 roundIndex=" + revisionRound + "；如需继续多轮续改，请另发一条用户消息。");
    }
    // Deduplicate follow-up revision by `(user.id, revisionRound)`, never by
    // `continueFromTaskId`, account, prompt, branch, or `callId`. Switching to
    // another eligible parent task from an earlier round cannot earn a second edit.
    const requestKey = digest(["revision", user.id, revisionRound]);
    return {
      expectedCount,
      roundIndex: revisionRound,
      requestKey,
      durableKey: true,
      constrainedRevision: "follow-up",
      parentRoundConstraint: { userId: user.id, maxRound: rounds ?? 1 },
    };
  }

  if (count === 1 && expectedCount === undefined) expectedCount = 1;
  if (count && count !== expectedCount) {
    invalid("本轮须填写 expectedCount=" + count + "，并把所有方案写进同一条 prompt。未发送，请勿拆单。");
  }
  const index = roundIndex ?? (rounds === 1 ? 1 : undefined);
  if (rounds && (!index || index > rounds)) {
    invalid("请填写 roundIndex（1 至 " + rounds + "），每轮仅一次调用。如需额外新建作品或续改，请另发一条用户消息。未发送。");
  }
  if (index && !user?.id) invalid("无法核实 DSH 原用户消息，不能保证每轮调用次数。本次未发送。");
  const scope = user?.id || exec?.agent?.session?.id;
  const requestKey = index ? roundRequestKey(user.id, index)
    : scope && exec?.callId ? digest(["call", scope, exec.callId]) : undefined;
  return { expectedCount, roundIndex: index, requestKey };
}

// In-flight calls are reserved synchronously before preparing references.
// Round receipts are exclusive files, independent of the rolling task list.
// Write them immediately before the send journal, never on local validation.
// A lost reply, account change, fork or restart must not free a spent round.
export class ImageRequests {
  #pending = new Map();
  #durableKeys = new Set();
  #dir;

  constructor(root) {
    this.#dir = join(root, "image-rounds");
  }

  #isDurable(task) {
    return Boolean(task?.roundIndex || task?.durableKey || (task?.requestKey && this.#durableKeys.has(task.requestKey)));
  }

  #duplicate(taskId, tasks) {
    const task = taskId && tasks.get(taskId);
    const hint = task?.state === "delivered"
      ? "如需查看本轮已生成图片，请用 muse_read_images 读取已有图片；如需创建新的独立作品，请另发一条用户消息。"
      : "请先核实原任务状态，不要重发；如需创建新的独立作品，请另发一条用户消息。";
    throw new MuseFailure("本次未发送，已有同一轮或同一调用的任务" +
      (taskId ? " " + taskId : "") + "。" + hint, { code: "DUPLICATE_IMAGE_REQUEST", kind: FAILURE.INVALID });
  }

  reserve(task, tasks) {
    if (!task.requestKey) return;
    const key = task.requestKey;
    const durable = this.#isDurable(task);
    const prior = this.#pending.get(key) ?? tasks.list().find(t => t.requestKey === key && t.sendAttemptedAt)?.id;
    if (prior) this.#duplicate(prior, tasks);
    if (durable) {
      try {
        const id = readFileSync(join(this.#dir, key), "utf8");
        this.#duplicate(id, tasks);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      this.#durableKeys.add(key);
    }
    this.#pending.set(key, task.id);
  }

  mark(task, tasks) {
    if (!task.requestKey || !this.#isDurable(task)) return;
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
    const durable = this.#isDurable(task);
    this.#pending.delete(task.requestKey);
    this.#durableKeys.delete(task.requestKey);
    if (!durable || !current || current.sendAttemptedAt) return;
    const path = join(this.#dir, task.requestKey);
    try {
      if (readFileSync(path, "utf8") === task.id) rmSync(path);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
}
