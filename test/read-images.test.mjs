import { test } from "node:test";
import assert from "node:assert/strict";
import { readImagesTool } from "../lib/read-images.js";

const taskId = "muse-existing-task";
const file = letter => ({ path: `${letter}.webp`, width: 1152, height: 2048, mime: "image/webp", bytes: 123 });
const gallery = [..."ABCD"].map(file);

test("read-only retrieval accepts only a non-empty task ID and never falls back to generation", async t => {
  const readImages = t.mock.fn(async () => { throw new Error("原任务不在记录中"); });
  const runMediaTask = t.mock.fn();
  const tool = readImagesTool({ readImages, runMediaTask });
  assert.equal(tool.name, "muse_read_images");
  assert.deepEqual(Object.keys(tool.parameters.properties), ["taskId"]);
  assert.deepEqual(tool.parameters.required, ["taskId"]);
  assert.equal(tool.parameters.additionalProperties, false);
  for (const input of [null, {}, { taskId: 1 }, { taskId: " " }, { taskId, prompt: "new picture" },
    { taskId, continueFromTaskId: taskId }, { taskId, account: "other" }]) {
    await assert.rejects(tool.execute(input), { code: "INVALID_ARGS" });
  }
  assert.equal(readImages.mock.callCount(), 0);
  await assert.rejects(tool.execute({ taskId: " " + taskId + " " }), /原任务不在记录中/);
  assert.deepEqual(readImages.mock.calls.map(c => c.arguments), [[taskId]]);
  assert.equal(runMediaTask.mock.callCount(), 0);
});

test("a read returns every image in order and distinguishes additions from previously saved files", async t => {
  const readImages = t.mock.fn(async () => ({ taskId, expectedCount: 4, outputs: gallery, added: 3 }));
  const persistImage = t.mock.fn(async item => ({ attachmentId: item.path }));
  const tool = readImagesTool({ readImages, persistImage });
  const result = await tool.execute({ taskId });
  assert.equal(readImages.mock.callCount(), 1);
  assert.deepEqual(persistImage.mock.calls.map(c => [c.arguments[0].taskId, c.arguments[0].outputNumber]),
    [1, 2, 3, 4].map(n => [taskId, n]));
  assert.deepEqual([result.expectedCount, result.outputCount, result.originalCount, result.previewCount,
    result.attachmentPreviewCount, result.added, result.incomplete], [4, 4, 4, 0, 4, 3, false]);
  const blocks = tool.output.render({}, result);
  assert.match(blocks[0].text, /已保存 4\/4 张.*本次新增 3 张/);
  assert.deepEqual(blocks.filter(b => b.type === "image").map(b => b.attachment.attachmentId), gallery.map(i => i.path));
  assert.ok(gallery.every(i => !i.attachment));
});

test("a missing download, a preview-only image and a DSH attachment error keep separate counts and positions", async () => {
  const outputs = [file("A"), { error: "第二张下载失败" }, { ...file("C"), previewOnly: true }, file("D")];
  const tool = readImagesTool({
    readImages: async () => ({ taskId, outputs, expectedCount: 4, added: 0 }),
    persistImage: async item => {
      if (item.outputNumber === 3) throw new Error("DSH 附件不可用");
      return { attachmentId: "image-" + item.outputNumber };
    },
  });
  const result = await tool.execute({ taskId });
  assert.deepEqual([result.outputCount, result.originalCount, result.previewCount, result.attachmentPreviewCount, result.incomplete],
    [3, 2, 1, 2, true]);
  const blocks = tool.output.render({}, result);
  assert.match(blocks.map(b => b.text).join("\n"), /已保存 3\/4 张.*原图 2 张.*仅预览 1 张.*对话附图 2 张.*2\/4.*第二张下载失败.*3\/4.*C.webp.*DSH 附件不可用.*4\/4.*D.webp/s);
  assert.deepEqual(blocks.filter(b => b.type === "image").map(b => b.attachment.attachmentId), ["image-1", "image-4"]);
});

test("a failed rescan keeps the local image and reports 1/4 without inventing missing slots", async () => {
  const tool = readImagesTool({
    readImages: async () => ({ taskId, expectedCount: 4, outputs: [file("A")], warning: "原账号未登录，已保留本地文件。" }),
    persistImage: async item => ({ attachmentId: item.path }),
  });
  const result = await tool.execute({ taskId });
  assert.equal(result.incomplete, true);
  assert.equal(result.added, 0);
  assert.equal(result.outputs.length, 1);
  const blocks = tool.output.render({}, result);
  assert.match(blocks[0].text, /目标 4 张.*已保存 1\/4 张.*原账号未登录/s);
  assert.equal(blocks[2].attachment.attachmentId, "A.webp");
});

test("legacy records have no assumed target and failed chat previews preserve the original file", async () => {
  const tool = readImagesTool({
    readImages: async () => ({ taskId, outputs: [file("A")] }),
    persistImage: async () => { throw new Error("附件不可用"); },
  });
  const result = await tool.execute({ taskId });
  assert.equal(result.expectedCount, undefined);
  assert.equal(result.incomplete, false);
  assert.equal(result.originalCount, 1);
  assert.equal(result.attachmentPreviewCount, 0);
  const blocks = tool.output.render({}, result);
  assert.match(blocks[0].text, /未记录目标张数 · 已保存 1 张/);
  assert.match(blocks[1].text, /A.webp.*附件不可用/s);
});
