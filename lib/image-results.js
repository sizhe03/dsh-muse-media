// New generations and read-only retrievals use the same ordered attachment format.
export const attachmentSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    attachmentId: { type: "string" }, mediaType: { type: "string" }, bytes: { type: "integer" },
    width: { type: "integer" }, height: { type: "integer" }, name: { type: "string" },
  },
};

export const imageOutputsSchema = {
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
};

/** Keep a failed download in its original position. A missing chat preview does
 * not invalidate a saved file or change the numbering of later attachments. */
export async function prepareImages(runtime, result, size) {
  const outputs = [];
  for (const [index, item] of result.outputs.entries()) {
    const output = { ...item };
    if (item.path) {
      try {
        output.attachment = await runtime.persistImage({
          ...item, taskId: result.taskId, outputNumber: result.outputs.length > 1 ? index + 1 : undefined,
        }, size);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        output.attachmentWarning = `聊天预览不可用，请打开上面的本地文件，无需重新生成。原因：${reason}`;
      }
    }
    outputs.push(output);
  }
  const saved = outputs.filter(item => item.path);
  const previewCount = saved.filter(item => item.previewOnly).length;
  return {
    outputs,
    outputCount: saved.length,
    originalCount: saved.length - previewCount,
    previewCount,
    attachmentPreviewCount: saved.filter(item => item.attachment?.attachmentId).length,
  };
}

export function imageBlocks(outputs, total = outputs.length) {
  const blocks = [];
  for (const [index, item] of outputs.entries()) {
    const detail = item.path
      ? `${item.width ?? "?"}×${item.height ?? "?"}${item.previewOnly ? " · 仅预览" : ""}\n${item.path}`
      : item.error || "未取回此图。";
    blocks.push({ type: "text", text: `${index + 1}/${total} · ${detail}` +
      (item.attachmentWarning ? "\n" + item.attachmentWarning : "") });
    if (item.attachment?.attachmentId) blocks.push({ type: "image", attachment: item.attachment });
  }
  return blocks;
}
