import { imageBlocks, imageOutputsSchema, prepareImages } from "./image-results.js";
import { FAILURE, MuseFailure } from "./pool.js";
import { asRecord, nonEmpty } from "./values.js";

/** Retrieve an existing image task. This tool has no generation or revision path. */
export function readImagesTool(runtime) {
  return {
    name: "muse_read_images",
    description: "按 taskId 取回已交付的 Muse 图片。会尝试从原账号的原对话补取该轮图片，保留已有文件。" +
      "只读已有作品，不发送提示词，不触发生成或续改。缺图时报告实际数量和原因，禁止自动重画。",
    parameters: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "原生图任务返回的 taskId。请勿传入文件路径、对话地址或提示词。" },
      },
      required: ["taskId"],
      additionalProperties: false,
    },
    // Account for starting Chrome, opening the saved thread, reading images and preparing DSH attachments.
    timeoutMs: 240_000,
    output: {
      schema: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          expectedCount: { type: "integer" },
          outputCount: { type: "integer" },
          originalCount: { type: "integer" },
          previewCount: { type: "integer" },
          attachmentPreviewCount: { type: "integer" },
          added: { type: "integer" },
          incomplete: { type: "boolean" },
          warning: { type: "string" },
          outputs: imageOutputsSchema,
        },
        required: ["taskId", "outputCount", "originalCount", "previewCount", "attachmentPreviewCount", "added", "incomplete", "outputs"],
        additionalProperties: false,
      },
      render(_args, value) {
        const total = Math.max(value.outputs.length, value.expectedCount ?? 0);
        const summary = [
          `Muse 取图 · 任务 ${value.taskId} · 未重新生成`,
          [
            value.expectedCount ? `目标 ${value.expectedCount} 张` : "未记录目标张数",
            `已保存 ${value.outputCount}${value.expectedCount ? "/" + total : ""} 张（原图 ${value.originalCount} 张，仅预览 ${value.previewCount} 张）`,
            `本次新增 ${value.added} 张`,
            `对话附图 ${value.attachmentPreviewCount} 张`,
          ].join(" · "),
        ];
        if (value.warning) summary.push(value.warning);
        if (value.incomplete) summary.push("尚未确认原图全部取回，请核对原对话，勿自动重画。");
        return [{ type: "text", text: summary.join("\n") }, ...imageBlocks(value.outputs, total)];
      },
    },
    async execute(args) {
      const record = asRecord(args);
      const taskId = nonEmpty(record.taskId);
      if (!taskId || Object.keys(record).some(key => key !== "taskId")) {
        throw new MuseFailure("取图只接受一个已交付图片任务的 taskId。", { code: "INVALID_ARGS", kind: FAILURE.INVALID });
      }
      const result = await runtime.readImages(taskId);
      const images = await prepareImages(runtime, result);
      const { expectedCount, added, warning } = result;
      return {
        taskId,
        ...images,
        ...(expectedCount === undefined ? {} : { expectedCount }),
        added: added ?? 0,
        incomplete: Boolean(result.incomplete) || images.originalCount < Math.max(1, images.outputs.length, expectedCount ?? 0),
        ...(warning ? { warning } : {}),
      };
    },
  };
}
