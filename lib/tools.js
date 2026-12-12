import { FAILURE, MuseFailure } from "./pool.js";
import { asRecord, nonEmpty } from "./values.js";

const IMAGE_SIZE = ["1:1", "16:9", "9:16", "4:3", "3:4"];

/**
 * How many reference images a tool call may carry.
 *
 * Neither is a Muse limit. The composer's file input is `multiple` with no `accept`
 * filter, ten staged uploads were accepted without a warning, and no count guard
 * exists in the client bundles. These ceilings only stop a mistaken multi-hundred
 * upload from hammering the page, so they are set well above anything useful.
 */
export const MAX_IMAGE_REFERENCES = 10;
export const MAX_VIDEO_REFERENCES = 10;

function normalizeImageArgument(value, session) {
  if (value === undefined || value === null) return undefined;
  /**
   * Tolerate a JSON-encoded array.
   *
   * The host's argument layer can hand a list through as text when a schema
   * declares more than one possible type — which is what produced "cannot read
   * reference 1" for a two-image call whose array was valid. Accepting the encoded
   * form keeps one delivery quirk from costing a generation.
   */
  let source = value;
  if (typeof source === "string" && source.trim().startsWith("[")) {
    try {
      const parsed = JSON.parse(source);
      if (Array.isArray(parsed)) source = parsed;
    } catch {
      /* not JSON; treat it as a plain path below */
    }
  }
  const list = Array.isArray(source) ? source : [source];
  const out = [];
  for (const entry of list) {
    if (typeof entry !== "string" || entry.trim() === "") {
      throw new MuseFailure("image 的每一项都必须是非空字符串。", {
        code: "INVALID_ARGS",
        kind: FAILURE.INVALID,
      });
    }
    out.push(entry.trim());
  }
  if (!out.length) throw new MuseFailure("image 不能为空数组。请提供至少一张参考图，纯文本生成请省略 image。", {
    code: "INVALID_ARGS", kind: FAILURE.INVALID,
  });
  const wanted = new Set(out.filter(entry => entry.startsWith("sha256:")));
  if (!wanted.size || typeof session?.deriveMessages !== "function") return out;
  // Both user uploads and image results rendered by tools carry durable DSH refs.
  const refs = new Map();
  for (const message of session.deriveMessages()) {
    for (const block of message.content) {
      const ref = block.type === "image" && block.attachment;
      if (ref && wanted.delete(ref.attachmentId)) refs.set(ref.attachmentId, ref);
    }
    if (!wanted.size) break;
  }
  return out.map(entry => refs.get(entry) ?? entry);
}

/**
 * Worst-case wall clock for one generation, derived from the stages it runs.
 *
 * A tool's `timeoutMs` is the Host's own limit: when it expires the Host stops
 * waiting and reports a timeout to the model, while this plugin is still working
 * — the browser keeps running, the queue stays held, and the task record sits at
 * `possibly-sent`. The user reads "timed out" and resubmits, which is the
 * duplicate-charge case the send journal exists to prevent.
 *
 * The numbers were also inconsistent: the image tool declared 360 s while its own
 * stages can take 60 (page) + 45 (ready) + 90 (quota) + 60 (delivery) + 300
 * (media) = 555 s, and video declared 840 s against 1035 s. So a slow-but-succeeding
 * generation was guaranteed to be reported as a timeout.
 *
 * The host budget is therefore computed, never guessed: every stage the attempt
 * can spend time in, plus the slack needed to record the result. `SLACK_MS` covers
 * the reference upload, the send action and the journal writes.
 */
function generationBudget(config, kind) {
  const SPEC = {
    /** Opening the page and waiting for the composer. */
    pageMs: 60_000,
    readyMs: 45_000,
    /** A quota read may happen inside the attempt (cooldown re-check). */
    quotaSeconds: Number(config?.quotaTimeoutSeconds ?? 90),
    /** The delivery confirmation window. */
    deliverySeconds: Number(config?.deliveryUnknownSeconds ?? 60),
    mediaSeconds: Number(
      kind === "video"
        ? (config?.videoTimeoutSeconds ?? 780)
        : (config?.imageTimeoutSeconds ?? 300),
    ),
    slackMs: 60_000,
  };
  return (
    SPEC.pageMs + SPEC.readyMs + SPEC.quotaSeconds * 1000 + SPEC.deliverySeconds * 1000 + SPEC.mediaSeconds * 1000 + SPEC.slackMs
  );
}

/**
 * How long a tool may wait, given the runtime's current settings.
 *
 * Read at call time rather than captured in the tool object: `timeoutMs` is a
 * static property, so it is computed from the settings in force when the tool is
 * registered, and the registration follows a settings change.
 */
function toolTimeout(runtime, kind) {
  return generationBudget(runtime.settings(), kind);
}

const GENERATION_BRIEF_GUIDANCE =
  "用户已提供生成提示词时，把完整生成要求按原文传入 prompt，保留段落、用途、名称、像素尺寸、格式、色彩空间和禁止项。" +
  "跨模型对比或续问其他模型时，沿用用户最初的完整生成要求，并纳入后续明确修改。请勿用之前某个工具的摘要替代原文。" +
  "size 等单独参数不能替代正文里的交付规格；上游能否满足这些规格需以成品为准。";

const BRIEF_REFERENCE_HELP =
  "修改刚生成的图或视频时，把该作品返回的 taskId 填入 continueFromTaskId，提示词只写本次修改。多轮修改指向最新一版；作品不明确时先询问。全新创作省略此字段。" +
  "用户给出了成段生成要求时，尤其是续问其他模型或比较结果，优先用 promptSource 引用原文。只传起始、结束短句，不重写正文。";

/**
 * An optional account request, shared by all three tools.
 *
 * Accepts the account id or its label, because a label is what the settings page shows and what a user will say. Matching is exact: a
 * near-miss is a mistake worth surfacing, not worth guessing at.
 */
const ACCOUNT_FIELD = {
  type: "string",
  description:
    "指定本次使用的 Muse 账号，填 ID 或唯一标签。指定后只用该账号，续改或固定对话须与原账号一致。" +
    "省略时，新作品按周额度重置顺序选号，续改沿用原账号，查额度使用当前选中的账号。",
};

const BRIEF_REFERENCE_FIELDS = {
  continueFromTaskId: { type: "string", description: "要续改的 Muse 作品的 taskId。使用原账号、原对话；新作品省略。" },
  promptSource: {
    type: "object",
    description: "当前 DSH 会话中用户亲写的生成要求。用两个逐字摘录的短句圈定范围（含首尾），可引用上一轮或更早的用户消息。" +
      "选择与生成有关的范围，保留开头的用途和末尾的交付规格。从句首或行首选到句末或行末，包含末尾标点；可以从提示词标签的冒号后开始。若只需句内片段，改用 prompt 逐字传入。与 prompt 二选一。",
    properties: {
      start: { type: "string", description: "原文开头的连续字符，含原标点，不加省略号。" },
      end: { type: "string", description: "原文结尾的连续字符，含原标点，不加省略号。" },
    },
    required: ["start", "end"], additionalProperties: false,
  },
  promptAmendment: {
    type: "string", description: "只在引用原文时使用。如用户明确追加修改，逐字填写这部分，附在原文后。否则省略。",
  },
};

const briefSentences = new Intl.Segmenter("zh", { granularity: "sentence" });

function hasBriefBoundaries(text, first, limit) {
  // Compare boundaries without changing the whitespace returned to the composer.
  const range = text.slice(first, limit);
  const from = limit - range.trimStart().length;
  const to = first + range.trimEnd().length;
  const sentences = briefSentences.segment(text);
  const head = sentences.containing(from);
  const tail = sentences.containing(to - 1);
  const before = text.slice(head.index, from).trimEnd();
  const after = text.slice(to, tail.index + tail.segment.length).trim();
  return (!before || /[:：]$/u.test(before)) && after === "";
}

function generationBrief(args, exec) {
  const invalid = (message) => new MuseFailure(message, { code: "INVALID_ARGS", kind: FAILURE.INVALID });
  if (args.promptSource === undefined) {
    if (args.promptAmendment !== undefined || typeof args.prompt !== "string" || !args.prompt.trim()) {
      throw invalid("请提供完整 prompt，或用 promptSource 指定用户原文。追加修改须与原文引用一起使用。");
    }
    return args.prompt;
  }

  const { start, end } = asRecord(args.promptSource);
  if (args.prompt !== undefined || !nonEmpty(start) || !nonEmpty(end) ||
      (args.promptAmendment !== undefined && typeof args.promptAmendment !== "string")) {
    throw invalid("引用生成原文时，请只填 promptSource 的首尾短句，以及用户明确追加的修改。");
  }
  const session = exec?.agent?.session;
  if (typeof session?.deriveMessages !== "function") throw invalid("当前调用无法读取会话原文，请用 prompt 逐字传入完整要求。");
  let match;
  for (const message of session.deriveMessages()) {
    if (message.role !== "user" || message.source?.kind !== "user") continue;
    for (const block of message.content) {
      if (block.type !== "text" || typeof block.text !== "string") continue;
      const text = block.text;
      const first = text.indexOf(start);
      if (first < 0) continue;
      // Allow overlapping anchors, including a short brief quoted in full twice.
      const minimumEnd = first + Math.max(0, start.length - end.length);
      const last = text.indexOf(end, minimumEnd);
      if (last < 0) continue;
      const nextStart = text.indexOf(start, first + 1);
      const nextEnd = text.indexOf(end, last + 1);
      if (match !== undefined || nextEnd >= 0 ||
          (nextStart >= 0 && nextStart + start.length <= last + end.length && nextStart <= last)) {
        throw invalid("首尾短句对应多个原文范围，请选更具体的短句，或逐字传入完整 prompt。");
      }
      match = { text, first, limit: last + end.length };
    }
  }
  if (!match) throw invalid("未在当前会话的用户正文中找到这对首尾短句，请核对原文标点及范围。");
  const { text, first, limit } = match;
  if (!hasBriefBoundaries(text, first, limit)) {
    throw invalid("引用范围切在句子或行的中间。请从生成要求的开头选到结尾，包含末尾标点。若确实只需要句内片段，请用 prompt 逐字传入。");
  }
  const selected = text.slice(first, limit);
  return args.promptAmendment?.trim() ? selected + "\n\n" + args.promptAmendment : selected;
}

const attachmentSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    attachmentId: { type: "string" }, mediaType: { type: "string" }, bytes: { type: "integer" },
    width: { type: "integer" }, height: { type: "integer" }, name: { type: "string" },
  },
};

export function imageTool(runtime) {
  return {
    name: "muse_draw_image",
    description: BRIEF_REFERENCE_HELP +
      "用你自己的一个 Muse 账号生成图片（文生图；传 image 就是带参考图的图生图）。" +
      "插件通过 CDP 驱动本机 Chrome 操作 muse.ai 网页，每次生成真实消耗该账号的免费周额度。" +
      "生成要几十秒，工具会一直等到出图或失败；同一个提示词两次的结果不同（上游没有种子）。" +
      "同一轮可返回多张，按 outputs 顺序逐张交付，path 仅指其中一张。缺图时从生成记录补取，勿自动重发。" +
      "\n\n" +
      "边界：这是 Muse 自己的生图工具，只消耗 Muse 账号的额度，不影响也不调用其他已安装的生图插件。" +
      "如果你要的不是 Muse，或者用户点名了别的服务，请用那个服务的工具，不要用这个。" +
      "同一类工具存在多个时，由用户或会话决定用哪个；这个插件不提供全局默认工具设置。" +
      "图片生成不受 Muse 的地区限制（视频受），但需要本机能正常访问 muse.ai。",
    parameters: {
      type: "object",
      properties: {
        account: ACCOUNT_FIELD,
        ...BRIEF_REFERENCE_FIELDS,
        prompt: {
          type: "string",
          description: GENERATION_BRIEF_GUIDANCE + "用户只给简短创意时，可补充主体、构图和光线。",
        },
        size: {
          type: "string",
          enum: IMAGE_SIZE,
          description: `用户指定画幅时填写，可选 ${IMAGE_SIZE.join(" / ")}；省略时按提示词和参考图生成。`,
        },
        image: {
          type: ["string", "array"],
          minItems: 1,
          items: { type: "string" },
          description:
            `参考图，可选，最多 ${MAX_IMAGE_REFERENCES} 张（传数组）。接受本机绝对路径、file:// URL、data URL，` +
            "或对话里附件的 attachmentId（sha256:…）。提交前会确认每一张都上传完成；少一张就不提交。",
        },
      },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: "object",
        properties: {
          path: { type: "string" },
          previewOnly: { type: "boolean" },
          attachmentWarning: { type: "string" },
          threadUrl: { type: "string" },
          attachment: attachmentSchema,
          incomplete: { type: "boolean" },
          outputCount: { type: "integer" },
          originalCount: { type: "integer" },
          outputs: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                path: { type: "string" }, width: { type: "integer" }, height: { type: "integer" },
                mime: { type: "string" }, bytes: { type: "integer" }, previewOnly: { type: "boolean" },
                attachment: attachmentSchema, attachmentWarning: { type: "string" }, error: { type: "string" },
              },
            },
          },
          width: { type: "integer" },
          height: { type: "integer" },
          mime: { type: "string" },
          bytes: { type: "integer" },
          taskId: { type: "string" },
          account: { type: "string" },
          accountReason: { type: "string" },
          sentAction: { type: "string" },
          deliveryEvidence: { type: "string" },
          attachmentCount: { type: "integer" },
          seconds: { type: "number" },
        },
        required: ["mime", "bytes", "taskId", "account"],
        additionalProperties: false,
      },
      render(_args, raw) {
        const value = asRecord(raw);
        if (Array.isArray(value.outputs) && (value.outputs.length > 1 || value.incomplete)) {
          const total = value.outputs.length;
          const blocks = [{ type: "text", text:
            `Muse 出图 · 已保存 ${value.outputCount}/${total} 张，原图 ${value.originalCount} 张 · 账号 ${value.account} · ${value.seconds} 秒 · 任务 ${value.taskId}` +
            (value.accountReason ? "\n" + value.accountReason : "") +
            (value.incomplete ? "\n等待中断，可能还有图片未显示。" : "") +
            (value.incomplete || value.originalCount < total ? "\n可在生成记录中补取本轮图片，无需重新生成。" : "") }];
          for (const [index, item] of value.outputs.entries()) {
            const detail = item.path ? `${item.width ?? "?"}×${item.height ?? "?"}${item.previewOnly ? " · 仅预览" : ""}\n${item.path}` : item.error;
            blocks.push({ type: "text", text: `${index + 1}/${total} · ${detail}` +
              (item.attachmentWarning ? "\n" + item.attachmentWarning : "") });
            if (item.attachment?.attachmentId) blocks.push({ type: "image", attachment: item.attachment });
          }
          return blocks;
        }
        const blocks = [
          {
            type: "text",
            text:
              (value.previewOnly ? "Muse 仅取到预览，可回原对话下载原图" + (value.threadUrl ? "（" + value.threadUrl + "）" : "") : "Muse 出图") +
              ` · ${String(value.width ?? "?")}×${String(value.height ?? "?")} · ` +
              `账号 ${String(value.account ?? "?")} · ${String(value.seconds ?? "?")} 秒 · ` +
              `任务 ${String(value.taskId ?? "?")}` +
              (value.accountReason === undefined ? "" : `\n${String(value.accountReason)}`) +
              (value.path ? `\n本地文件：${value.path}` : "") +
              (value.attachmentWarning ? `\n${value.attachmentWarning}` : ""),
          },
        ];
        if (asRecord(value.attachment).attachmentId !== undefined) {
          blocks.push({ type: "image", attachment: value.attachment });
        }
        return blocks;
      },
    },
    // Computed from the stages this tool actually runs, so the Host never gives up
    // before the plugin does. See `generationBudget`.
    timeoutMs: toolTimeout(runtime, "image"),
    async execute(args, exec) {
      const record = asRecord(args);
      const brief = generationBrief(record, exec);
      const startedAt = Date.now();
      const size = record.size;
      if (size !== undefined && !IMAGE_SIZE.includes(size)) {
        throw new MuseFailure(`size 只接受 ${IMAGE_SIZE.join(" / ")}，收到 "${size}"。`, {
          code: "INVALID_ARGS",
          kind: FAILURE.INVALID,
        });
      }
      const references = normalizeImageArgument(record.image, exec?.agent?.session);
      // Muse's chat surface has no aspect control, so the size rides in the
      // prompt as an explicit instruction rather than being silently dropped.
      const prompt =
        size === undefined
          ? brief
          : `${brief}\n\n(Preferred aspect ratio: ${size})`;

      const result = await runtime.runMediaTask({ kind: "image", prompt, references, continueFromTaskId: record.continueFromTaskId, sessionId: exec?.agent?.session?.id, account: record.account });
      const seconds = (Date.now() - startedAt) / 1000;
      const outputs = [];
      for (const item of result.outputs) {
        const output = { ...item };
        if (item.path) {
          try {
            output.attachment = await runtime.persistImage({ ...item, taskId: result.taskId,
              outputNumber: result.outputs.length > 1 ? outputs.length + 1 : undefined }, size);
          } catch (error) {
            output.attachmentWarning = `聊天预览不可用，请打开上面的本地文件，无需重新生成。原因：${error instanceof Error ? error.message : String(error)}`;
          }
        }
        outputs.push(output);
      }
      const primary = outputs.find(item => item.path === result.path);
      const originalCount = outputs.filter(item => item.path && !item.previewOnly).length;
      return {
        ...primary,
        outputs,
        outputCount: outputs.filter(item => item.path).length,
        originalCount,
        incomplete: Boolean(result.media.incomplete),
        ...((result.media.incomplete || originalCount < outputs.length) && result.media.threadUrl ? { threadUrl: result.media.threadUrl } : {}),
        taskId: result.taskId,
        account: result.account.label,
        accountReason: result.accountReason,
        sentAction: result.sentAction,
        deliveryEvidence: result.deliveryEvidence,
        attachmentCount: result.attachmentCount ?? 0,
        seconds,
      };
    },
  };
}

function videoAspectRatio(width, height) {
  if (!Number.isSafeInteger(width) || width <= 0 || !Number.isSafeInteger(height) || height <= 0) return undefined;
  let a = width, b = height;
  while (b) [a, b] = [b, a % b];
  return `${width / a}:${height / a}`;
}

export function videoTool(runtime) {
  return {
    name: "muse_draw_video",
    description: BRIEF_REFERENCE_HELP +
      "用你自己 Muse 账号的额度生成一段短视频（文生视频；传 image 就是带参考图的图生视频）。" +
      "Muse 没有独立的视频模式：界面上只有一个对话框，「生成视频」这件事完全靠提示词表达，" +
      "所以时长、镜头、动作都要写进 prompt。" +
      "多张参考图可以上传（Muse 的附件入口本身不限数量），但上游如何解读并不公开：" +
      "第一张会被当作起始画面，其余是否作为风格或主体参考无法保证——重要的一致性要求请写进 prompt。" +
      "插件通过 CDP 驱动本机 Chrome 操作 muse.ai 网页，每次生成真实消耗该账号的免费周额度。" +
      "视频要几分钟起步，工具会一直等到出片或失败；不要因为慢就重复提交。" +
      "成品是可播放的 MP4，在对话里用播放器打开。" +
      "\n\n" +
      "边界：这是 Muse 自己的视频工具，只消耗 Muse 账号的额度。" +
      "同一类工具存在多个时，由用户或会话决定用哪个；这个插件不提供全局默认工具设置。" +
      "\n\n" +
      "两个已知的失败原因，插件会明确报出来：一是提示词内容不合规（性暗示、暴力等），改写可以再试；" +
      "二是视频生成受账号所在地区限制——Muse 后台返回 403，限制绑定在账号上且不会自行恢复，" +
      "换 IP、重试、改写提示词都无法解决，只有换一个在支持地区（美国、加拿大、日本、新加坡）注册并使用的账号才行；" +
      "同一账号的图片生成不受影响。不要建议用户换 IP 重试，那不会有效。" +
      "如果用户报告生视频无反应而插件说是超时，先看错误里附带的页面文字。",
    parameters: {
      type: "object",
      properties: {
        account: ACCOUNT_FIELD,
        ...BRIEF_REFERENCE_FIELDS,
        prompt: {
          type: "string",
          description: GENERATION_BRIEF_GUIDANCE + "保留时长、首帧、动作与镜头要求。",
        },
        image: {
          /**
           * A string or an array of strings.
           *
           * The host validates arguments against this schema before the tool runs,
           * and it normalises `anyOf` by picking the first branch — which turned a
           * two-image array into its JSON text, so a valid call failed as "cannot
           * read reference 1". The image tool's spelling (`type: [...]` with
           * `items`) is the one that survives, so video uses the same.
           */
          type: ["string", "array"],
          minItems: 1,
          items: { type: "string" },
          description:
            "参考图，可选，可以是一张或多张（传数组）。第一张作为起始画面；多传的图会一并上传，但上游是否把它们当作参考无法保证。" +
            "接受本机绝对路径、file:// URL、data URL，或对话里附件的 attachmentId（sha256:…）。" +
            "提交前确认上传完成；上传未确认就不提交。",
        },
        size: {
          type: "string",
          enum: IMAGE_SIZE,
          description: "仅在用户指定画幅时填写。省略时由 Muse 决定。实际成片画幅见返回的 aspectRatio。",
        },
        seconds: {
          type: "number",
          description: "期望时长（秒），可选。作为提示词的一部分提交，上游可能不遵循。",
        },
      },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: "object",
        properties: {
          url: { type: "string", description: "同一 Host 下的播放地址。" },
          path: { type: "string", description: "磁盘上的 MP4 绝对路径。" },
          name: { type: "string" },
          bytes: { type: "integer" },
          mime: { type: "string" },
          width: { type: "integer" },
          height: { type: "integer" },
          aspectRatio: { type: "string", description: "从成片读取的显示宽高比。" },
          durationSeconds: { type: "number", description: "从成片读取的播放时长（秒）。" },
          taskId: { type: "string" },
          account: { type: "string" },
          accountReason: { type: "string" },
          sentAction: { type: "string" },
          deliveryEvidence: { type: "string" },
          firstFrame: { type: "string" },
          seconds: { type: "number", description: "本次工具调用的耗时（秒）。" },
        },
        required: ["url", "path", "name", "bytes", "taskId", "account"],
        additionalProperties: false,
      },
      render(_args, raw) {
        const value = asRecord(raw);
        const specs = [];
        if (value.aspectRatio && value.width > 0 && value.height > 0) {
          const ratio = [...IMAGE_SIZE, "3:2", "2:3", "21:9"].includes(value.aspectRatio) ? `（${value.aspectRatio}）` : "";
          specs.push(`${value.width} × ${value.height}${ratio}`);
        }
        if (Number.isFinite(value.durationSeconds) && value.durationSeconds > 0) {
          specs.push(`时长 ${Number(value.durationSeconds.toFixed(3))} 秒`);
        }
        const lines = [
          `Muse 出视频 · ${String(value.name ?? "?")} · 账号 ${String(value.account ?? "?")} · ` +
            (Number.isFinite(value.seconds) ? `生成耗时 ${Math.round(value.seconds)} 秒 · ` : "") +
            `任务 ${String(value.taskId ?? "?")}`,
          ...(specs.length ? [`成片规格：${specs.join(" · ")}`] : []),
          `文件：${String(value.path ?? "")}`,
          `播放：${String(value.url ?? "")}`,
        ];
        // Why this account took the task: the choice follows the soonest-expiring
        // allowance, so it may not be the highlighted account.
        if (value.accountReason !== undefined) lines.push(`选号：${String(value.accountReason)}`);
        if (value.firstFrame !== undefined) lines.push(`首帧证据：${String(value.firstFrame)}`);
        return [{ type: "text", text: lines.join("\n") }];
      },
    },
    // See `generationBudget`: video spends far longer in the media wait.
    timeoutMs: toolTimeout(runtime, "video"),
    async execute(args, exec) {
      const record = asRecord(args);
      const brief = generationBrief(record, exec);
      const startedAt = Date.now();
      const seconds = record.seconds;
      if (seconds !== undefined && seconds !== null) {
        if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) {
          throw new MuseFailure("seconds 必须是正数。", { code: "INVALID_ARGS", kind: FAILURE.INVALID });
        }
      }
      const size = record.size;
      if (size !== undefined && !IMAGE_SIZE.includes(size)) {
        throw new MuseFailure(`size 只接受 ${IMAGE_SIZE.join(" / ")}，收到 "${size}"。`, {
          code: "INVALID_ARGS", kind: FAILURE.INVALID,
        });
      }
      const hints = [];
      if (size !== undefined) hints.push(`Preferred aspect ratio: ${size}`);
      if (typeof seconds === "number") hints.push(`Target duration: ${Math.round(seconds)} seconds`);
      const prompt =
        hints.length === 0 ? brief : `${brief}\n\n(${hints.join("; ")})`;

      const result = await runtime.runMediaTask({
        kind: "video",
        continueFromTaskId: record.continueFromTaskId,
        sessionId: exec?.agent?.session?.id,
        account: record.account,
        prompt,
        // Several references are allowed, matching what the composer accepts. The
        // first is the starting frame; what Muse does with the rest is undocumented.
        references: normalizeImageArgument(record.image, exec?.agent?.session),
      });
      const elapsed = (Date.now() - startedAt) / 1000;
      return {
        url: runtime.mediaUrl(result.name),
        path: result.path,
        name: result.name,
        bytes: result.bytes,
        mime: result.mime,
        width: result.media.width,
        height: result.media.height,
        aspectRatio: videoAspectRatio(result.media.width, result.media.height),
        durationSeconds: result.media.durationSeconds,
        taskId: result.taskId,
        account: result.account.label,
        accountReason: result.accountReason,
        sentAction: result.sentAction,
        deliveryEvidence: result.deliveryEvidence,
        /**
         * What the evidence actually establishes, stated without overclaiming.
         *
         * Two facts exist and they are not the same. The upload was confirmed on
         * our side (`uploadCount`), and the shell renders `attachmentCount`
         * attachment nodes in the sent message — measured as 0 even when the
         * delivered video's first frame IS the submitted image, because Muse
         * consumes a frame upload as input without displaying it. So the honest
         * sentence separates "the file reached the page" from "the pictures are
         * visible in the thread", and leaves the visual check to the person
         * watching the clip.
         *
         * With several references the wording also has to avoid implying that all
         * of them shape the result: Muse does not document what extra images mean
         * for a video, and only the first is known to act as the starting frame.
         */
        firstFrame:
          result.requestedAttachments === 0
            ? "本次没有提供参考图"
            : `上传已确认 ${result.uploadCount ?? 0}/${result.requestedAttachments}；` +
              (result.requestedAttachments > 1
                ? "多张参考图的第一张作为起始画面，其余是否被采用无法保证；"
                : "") +
              (result.attachmentCount === undefined
                ? "消息附件未读到；请打开成片核对首个可见画面"
                : `消息渲染 ${result.attachmentCount} 个；请打开成片核对首个可见画面`),
        seconds: elapsed,
      };
    },
  };
}

export function quotaTool(runtime) {
  return {
    name: "muse_quota",
    description:
      "查 Muse 账号的免费周额度：计划名、本周已用百分比、下次重置时间（另附独立的额外额度）。" +
      "这个数字只属于 Muse：其他已安装的生图或视频插件各有自己的额度，不受它影响。" +
      "这个查询会真实打开上游的额度面板，几十秒，但不消耗生成额度。" +
      "想知道「还能不能继续生图/生视频」时用它，不要每一轮都查。",
    parameters: { type: "object", properties: {
        account: ACCOUNT_FIELD,}, additionalProperties: false },
    output: {
      schema: {
        type: "object",
        properties: {
          account: { type: "string" },
          plan: { type: "string" },
          usedPct: { type: "number" },
          /** Names what `usedPct` measures; always the free weekly allowance. */
          usedPctScope: { type: "string", enum: ["weekly"] },
          reset: { type: "string" },
          /** The extra allowance's own percentage, reported separately. */
          extraUsedPct: { type: "number" },
          extraLeft: { type: "string" },
          stale: { type: "boolean" },
          summary: { type: "string" },
        },
        required: ["summary"],
        additionalProperties: false,
      },
      render(_args, raw) {
        const value = asRecord(raw);
        return [{ type: "text", text: `**Muse 额度** · ${String(value.summary ?? "未读到额度")}` }];
      },
    },
    timeoutMs: 120_000,
    async execute(args) {
      /**
       * A named account wins here too.
       *
       * Reading the wrong account's allowance is a quiet failure: the numbers look plausible and the user has no way to tell they belong to
       * someone else. A requested account is resolved the same way as for generation, so an unusable one is refused rather than substituted.
       */
      const account = runtime.accountForRequest(args?.account) ?? runtime.preferredAccount();
      const view = await runtime.quotaView({ accountId: account.id, force: false });
      /**
       * Two budgets, two sentences.
       *
       * Muse reports the free weekly allowance and a separate extra allowance
       * that never expires. The weekly figure is what a generation consumes
       * first, so it leads and is labelled as such; the extra one is stated
       * beside it, never summed into it. Merging them would answer the wrong
       * question — "how much do I have left overall" instead of "how much of this
       * week's allowance is spent".
       */
      const parts = [];
      if (view.plan !== undefined) parts.push(view.plan);
      if (view.usedPct !== undefined) parts.push(`本周免费额度已用 ${view.usedPct}%`);
      if (view.reset !== undefined) parts.push(`下次重置 ${view.reset}`);
      if (view.extraUsedPct !== undefined || view.extraLeft !== undefined) {
        const extra = [];
        if (view.extraUsedPct !== undefined) extra.push(`已用 ${view.extraUsedPct}%`);
        if (view.extraLeft !== undefined) extra.push(view.extraLeft);
        parts.push(`额外额度（独立计数）${extra.join("，")}`);
      } else if (view.extraExpires === "never") {
        parts.push("额外额度：从不过期（未读到数值）");
      }
      if (view.stale === true) parts.push("（上次成功值，读取失败）");
      return {
        account: account.label,
        ...(view.plan === undefined ? {} : { plan: view.plan }),
        ...(view.usedPct === undefined ? {} : { usedPct: view.usedPct }),
        /** Names what `usedPct` measures: the free weekly allowance. */
        ...(view.usedPct === undefined ? {} : { usedPctScope: view.scope ?? "weekly" }),
        ...(view.reset === undefined ? {} : { reset: view.reset }),
        ...(view.extraUsedPct === undefined ? {} : { extraUsedPct: view.extraUsedPct }),
        ...(view.extraLeft === undefined ? {} : { extraLeft: view.extraLeft }),
        ...(view.stale === undefined ? {} : { stale: view.stale }),
        summary:
          parts.length === 0
            ? `上游没有返回可读额度（${view.reason ?? view.error ?? "未知"}）`
            : parts.join(" · "),
      };
    },
  };
}
