import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { imageRequest, ImageRequests } from "../lib/image-request.js";
import { imageTool } from "../lib/tools.js";

const instruction = "连续执行以下三轮生成，每轮4张独立图片。三轮均执行，每轮最多一次正式生成调用。";
const batch = { prompt: "请生成4张独立图片，分别为猫、兔、熊、鹿。", expectedCount: 4, roundIndex: 1 };
const invalid = { code: "INVALID_ARGS" };

function request(record, { text = instruction, userId = "user-1", branch = "main", calls = 1, index = 0 } = {}) {
  const turn = branch + "-" + (record.roundIndex ?? 1);
  const blocks = Array.from({ length: calls }, (_, i) => ({
    type: "tool-call", name: "muse_draw_image", id: turn + "-call-" + i, arguments: JSON.stringify(record),
  }));
  const messages = [
    { role: "user", id: userId, source: { kind: "user" }, content: [{ type: "text", text }] },
    { role: "user", id: "notice", source: { kind: "plugin:reminder" }, content: [{ type: "text", text: "请继续" }] },
    { role: "assistant", id: turn + "-assistant", source: { kind: "model" }, content: blocks },
    ...blocks.slice(0, index).map(({ id }) => ({
      role: "tool", id: id + "-result", toolCallId: id, source: { kind: "tool", callId: id },
      content: [{ type: "text", text: "INVALID_ARGS" }],
    })),
  ];
  const session = { id: branch, deriveMessages: () => messages };
  const callId = blocks[index].id;
  return imageRequest(record, { callId, rootCallId: callId, agent: { session } }, record.prompt);
}

test("006-C rejects every call in a split assistant turn, including calls after an earlier tool result", () => {
  for (let index = 0; index < 4; index++) {
    assert.throws(() => request(batch, { calls: 4, index }), invalid);
  }
});

test("006-C requires an identifiable user request, four outputs and a round in the requested range", () => {
  assert.throws(() => request(batch, { userId: null }), invalid);
  for (const expectedCount of [undefined, 1, 3]) {
    assert.throws(() => request({ ...batch, expectedCount }), invalid);
  }
  for (const roundIndex of [undefined, 0, 1.5, "2", 4]) {
    assert.throws(() => request({ ...batch, roundIndex }), invalid);
  }
});

test("a round key follows the user message across forks and changes on a new user request", () => {
  const keys = [1, 2, 3].map((roundIndex) => {
    const result = request({ ...batch, roundIndex });
    assert.equal(result.roundIndex, roundIndex);
    assert.equal(result.expectedCount, 4);
    assert.ok(result.requestKey);
    return result.requestKey;
  });
  assert.equal(new Set(keys).size, 3);
  assert.equal(request({ ...batch, prompt: batch.prompt + "画幅为竖版。" }, { branch: "fork" }).requestKey, keys[0]);
  assert.notEqual(request(batch, { userId: "user-2" }).requestKey, keys[0]);
});

test("006-C ignores numeral padding, not an explicit limit or a split batch", () => {
  for (const text of ["共 3 轮，每轮生成 4 张，每轮最多 1 次正式生成调用。", "3 rounds, 4 images per round, one call per round"]) {
    assert.equal(request({ ...batch, roundIndex: 3 }, { text }).roundIndex, 3);
    assert.throws(() => request({ ...batch, roundIndex: 4 }, { text }), invalid);
    assert.throws(() => request({ ...batch, expectedCount: 1 }, { text }), invalid);
  }
  assert.throws(() => request(batch, { text: "每轮 0 张" }), invalid);
  assert.throws(() => request(batch, { text: "共 0 轮，每轮 4 张" }), invalid);
  assert.throws(() => request(batch, { text: "分别画猫兔熊鹿。", calls: 4 }), invalid);
});

test("one-shot requests cannot be split or replayed under a different call id", () => {
  for (const text of ["一次生成四张独立图片", "用 Muse 一次性画 4 张图，不拼图"]) {
    assert.throws(() => request({ prompt: "猫" }, { text, calls: 4 }), invalid);
    assert.throws(() => request({ prompt: "猫", expectedCount: 1 }, { text }), invalid);
    const first = request({ ...batch, roundIndex: undefined }, { text });
    assert.equal(first.roundIndex, 1);
    assert.equal(request(batch, { text, branch: "fork" }).requestKey, first.requestKey);
    assert.throws(() => request({ ...batch, roundIndex: 2 }, { text }), invalid);
  }
  assert.equal(request({ prompt: "猫" }, { text: "每轮一张" }).expectedCount, 1);
  assert.throws(() => request({ ...batch, roundIndex: 4 }, { text: "执行三轮，每轮最多生成一次。" }), invalid);
});

test("006-C two runtimes with stale journals cannot both claim the same round", t => {
  const root = mkdtempSync(join(tmpdir(), "muse-round-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const first = new ImageRequests(root);
  const second = new ImageRequests(root);
  const tasks = { list: () => [], get: () => undefined };
  const winner = { ...request(batch), id: "one" };
  const loser = { ...request(batch, { branch: "other" }), id: "two" };
  const duplicate = { code: "DUPLICATE_IMAGE_REQUEST" };
  first.reserve(winner, tasks);
  second.reserve(loser, tasks);
  first.mark(winner, tasks);
  assert.throws(() => second.mark(loser, tasks), duplicate);
  second.finish(loser, loser);
  first.finish(winner, { ...winner, sendAttemptedAt: 100 });
  assert.throws(() => new ImageRequests(root).reserve(loser, tasks), duplicate);
});

test("ordinary image requests do not mistake reference counts for output counts", () => {
  for (const text of ["画一张海报，文字写「每轮4张牌」。", "上一次生成4张，这次只要一张。", "三轮生成，每轮4张图做参考，只需生成一张。"]) {
    assert.equal(request({ prompt: "画一张" }, { text }).roundIndex, undefined);
  }
  const prompt = "参考这4张图片画一个茶杯。";
  const result = request({ prompt, image: ["a", "b", "c", "d"] }, { text: prompt, calls: 2 });
  assert.ok(result.expectedCount === undefined || result.expectedCount === 1);
  assert.equal(result.roundIndex, undefined);
  assert.equal(imageRequest({ prompt: batch.prompt, expectedCount: 4 }, {}, batch.prompt).expectedCount, 4);
});

test("image tool declares the same output count bounds that direct calls enforce", () => {
  const { expectedCount, roundIndex } = imageTool({ settings: () => ({}) }).parameters.properties;
  assert.deepEqual([expectedCount.type, expectedCount.minimum, expectedCount.maximum], ["integer", 1, 4]);
  assert.deepEqual([roundIndex.type, roundIndex.minimum], ["integer", 1]);
  for (const count of [0, 1.5, "4", 5]) {
    assert.throws(() => imageRequest({ prompt: "茶杯", expectedCount: count }, {}, "茶杯"), invalid);
  }
});
