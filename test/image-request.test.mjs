import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { imageRequest, ImageRequests, roundRequestKey } from "../lib/image-request.js";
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

test("Stage 06: feature test checklist is distinguished from explicit generation limits", () => {
  const checklist = "测试插件，重点测试：一次生成四张图片、续改及补取";
  // Round 1 (4 images), Round 2 (1-image revision), and separate new work on another account all pass
  const r1 = request({ prompt: "猫兔熊鹿", expectedCount: 4, roundIndex: 1 }, { text: checklist, userId: "u-chk" });
  assert.equal(r1.expectedCount, 4);
  assert.equal(r1.roundIndex, 1);

  const r2 = request(
    { prompt: "只改光线", continueFromTaskId: "task-1", expectedCount: 1, roundIndex: 2 },
    { text: checklist, userId: "u-chk" },
  );
  assert.equal(r2.expectedCount, 1);
  assert.equal(r2.roundIndex, 2);
  assert.notEqual(r2.requestKey, r1.requestKey);

  // Separate new work on another account without roundIndex is also allowed in a checklist
  const r3 = request(
    { prompt: "新作品", account: "acc-02" },
    { text: checklist, userId: "u-chk", branch: "call-3" },
  );
  assert.equal(r3.roundIndex, undefined);
  assert.notEqual(r3.requestKey, r1.requestKey);

  // Split batch inside a checklist when expectedCount>1 or roundIndex is set is still rejected
  assert.throws(() => request({ prompt: "猫", expectedCount: 4, roundIndex: 1 }, { text: checklist, calls: 4 }), invalid);

  // Checklist that ALSO states an explicit send-count cap must remain strictly enforced
  const cappedChecklist = "测试插件，重点测试：一次生成四张图片、续改及补取，只生成一次";
  assert.throws(() => request({ prompt: "猫", expectedCount: 1 }, { text: cappedChecklist }), invalid);
  assert.throws(
    () => request({ prompt: "改光线", continueFromTaskId: "task-1", expectedCount: 1 }, { text: cappedChecklist }),
    invalid,
  );
});

test("Stage 06: explicit ZH and EN send-count constraints cannot be bypassed with continueFromTaskId", () => {
  const strictTexts = [
    "一次生成四张独立图片",
    "每轮最多一次正式生成调用",
    "只生成一次，画一只猫",
    "Generate 4 images in one call",
    "Only one generation call",
    "Generate only once, draw a cat",
    "先一次生成四张图片，不要续改",
  ];
  for (const text of strictTexts) {
    assert.throws(
      () => request({ prompt: "修改光线", continueFromTaskId: "task-prev", expectedCount: 1 }, { text }),
      (err) => err.code === "INVALID_ARGS" && /另发一条用户消息/.test(err.message),
      `continueFromTaskId must not bypass limit for: ${text}`,
    );
  }
  // Explicit English 4-image single-call cap enforces expectedCount=4 and blocks round 2
  assert.throws(() => request({ prompt: "cat", expectedCount: 1 }, { text: "Generate 4 images in one call" }), invalid);
  const enFirst = request({ prompt: "4 cats", expectedCount: 4 }, { text: "Generate 4 images in one call" });
  assert.equal(enFirst.roundIndex, 1);
  assert.throws(() => request({ prompt: "more", expectedCount: 4, roundIndex: 2 }, { text: "Generate 4 images in one call" }), invalid);
});

test("Stage 06: explicit first-round-4-then-revise enforces round 1 and keys revision durably without callId or prompt", () => {
  for (const text of [
    "先一次生成四张图片，再对其中一张续改",
    "Generate 4 images in one call, then revise the best one",
  ]) {
    // Round 1 must NOT be split or reduced to 1
    assert.throws(() => request({ prompt: "猫", expectedCount: 1 }, { text }), invalid);
    assert.throws(() => request({ prompt: "猫", expectedCount: 4 }, { text, calls: 4 }), invalid);
    const r1 = request({ prompt: "四方案", expectedCount: 4, roundIndex: 1 }, { text, userId: "u-rev" });
    assert.equal(r1.roundIndex, 1);
    assert.equal(r1.expectedCount, 4);

    // Non-revision round 2 is rejected
    assert.throws(() => request({ prompt: "新作品", expectedCount: 4, roundIndex: 2 }, { text, userId: "u-rev" }), invalid);

    // Follow-up revision with continueFromTaskId is independently validated (expectedCount=1 allowed)
    const revA = request(
      { prompt: "把光线调暖", continueFromTaskId: "task-r1", expectedCount: 1, roundIndex: 2 },
      { text, userId: "u-rev", branch: "main" },
    );
    const revB = request(
      { prompt: "换个说法，再改一次光线", continueFromTaskId: "task-r1" },
      { text, userId: "u-rev", branch: "fork" },
    );
    assert.equal(revA.constrainedRevision, "follow-up");
    assert.equal(revA.durableKey, true);
    assert.deepEqual(revA.parentRoundConstraint, { userId: "u-rev", maxRound: 1 });
    assert.equal(roundRequestKey("u-rev", 1), r1.requestKey);
    // Key must NOT include callId or prompt — replay under different callId/prompt/branch hits same key
    assert.equal(revA.requestKey, revB.requestKey);
    assert.notEqual(revA.requestKey, r1.requestKey);

    // Bogus roundIndex on revision (1 or 3), split turn, or missing userId are all rejected
    assert.throws(
      () => request({ prompt: "改光线", continueFromTaskId: "task-r1", roundIndex: 1 }, { text, userId: "u-rev" }),
      invalid,
    );
    assert.throws(
      () => request({ prompt: "改光线", continueFromTaskId: "task-r1", roundIndex: 3 }, { text, userId: "u-rev" }),
      invalid,
    );
    assert.throws(
      () => request({ prompt: "改光线", continueFromTaskId: "task-r1" }, { text, userId: "u-rev", calls: 2 }),
      invalid,
    );
    assert.throws(
      () => request({ prompt: "改光线", continueFromTaskId: "task-r1" }, { text, userId: null }),
      invalid,
    );
  }
});

test("Stage 06B: test-intro sequential command keeps round-1 lock, negated edits stay blocked, and single-edit messages use round-1 key", () => {
  // 1) "测试插件。" intro + sequential execution command is NOT a checklist
  for (const seq of [
    "测试插件。请先一次生成四张图片，然后续改第一张。",
    "Test the plugin. First generate 4 images in one call, then revise the first one.",
  ]) {
    assert.throws(() => request({ prompt: "单张", expectedCount: 1 }, { text: seq }), invalid);
    assert.throws(() => request({ prompt: "四张", expectedCount: 4 }, { text: seq, calls: 4 }), invalid);
    const noIdxA = request({ prompt: "四张", expectedCount: 4 }, { text: seq, userId: "u-seq", branch: "b1" });
    const noIdxB = request({ prompt: "四张", expectedCount: 4 }, { text: seq, userId: "u-seq", branch: "b2" });
    const withIdx = request({ prompt: "四张", expectedCount: 4, roundIndex: 1 }, { text: seq, userId: "u-seq", branch: "b3" });
    assert.equal(noIdxA.roundIndex, 1);
    assert.equal(noIdxA.requestKey, noIdxB.requestKey);
    assert.equal(noIdxA.requestKey, withIdx.requestKey);
    const edit = request({ prompt: "续改", continueFromTaskId: "t1", expectedCount: 1, roundIndex: 2 }, { text: seq, userId: "u-seq" });
    assert.equal(edit.constrainedRevision, "follow-up");
    assert.notEqual(edit.requestKey, noIdxA.requestKey);
  }

  // 2) Negated edits in Chinese and English cannot trigger follow-up revision
  for (const negated of [
    "一次生成四张图片，不要续改。",
    "一次生成四张图片，不要再续改。",
    "一次生成四张图片，无需再续改。",
    "Generate 4 images in one call, do not revise afterwards.",
  ]) {
    assert.throws(
      () => request({ prompt: "续改", continueFromTaskId: "t1", expectedCount: 1, roundIndex: 2 }, { text: negated }),
      invalid,
      `negated edit must be rejected for: ${negated}`,
    );
  }

  // 3) New message whose sole action is editing once consumes round-1 key across callId, prompt, parent, or new-work switch
  for (const singleEdit of [
    "请把上一张的背景改成蓝色，只生成一次。",
    "Edit the previous image to have a blue background, generate only once.",
  ]) {
    const e1 = request({ prompt: "改蓝", continueFromTaskId: "cup-1", expectedCount: 1 }, { text: singleEdit, userId: "u-edit", branch: "m1" });
    const e2 = request({ prompt: "换提示词", continueFromTaskId: "cup-1", expectedCount: 1 }, { text: singleEdit, userId: "u-edit", branch: "m2" });
    const eOtherParent = request({ prompt: "换父任务", continueFromTaskId: "cup-2", expectedCount: 1 }, { text: singleEdit, userId: "u-edit", branch: "m3" });
    const asNewWork = request({ prompt: "改新建", expectedCount: 1 }, { text: singleEdit, userId: "u-edit", branch: "m4" });
    assert.equal(e1.constrainedRevision, "standalone");
    assert.equal(e1.roundIndex, 1);
    assert.equal(e1.durableKey, true);
    assert.equal(e1.requestKey, roundRequestKey("u-edit", 1));
    assert.equal(e1.requestKey, e2.requestKey);
    assert.equal(e1.requestKey, eOtherParent.requestKey);
    assert.equal(e1.requestKey, asNewWork.requestKey);
    assert.throws(
      () => request({ prompt: "第二轮", continueFromTaskId: "cup-1", expectedCount: 1, roundIndex: 2 }, { text: singleEdit, userId: "u-edit" }),
      invalid,
    );
  }

  // 4) Large declared rounds must NOT allocate an array of hashes (O(1) parentRoundConstraint)
  const huge = request(
    { prompt: "续改", continueFromTaskId: "t-huge", expectedCount: 1 },
    { text: "共999999999轮生成，每轮4张，然后续改第一张", userId: "u-huge" },
  );
  assert.deepEqual(huge.parentRoundConstraint, { userId: "u-huge", maxRound: 999999999 });
});

test("Stage 06C: test-colon with imperative/negation stays constrained, follow-up key ignores parent id, and once vs single scopes stay distinct", () => {
  // 1) Test-colon + imperative or negated clause must NOT trigger checklist exemption
  for (const text of [
    "测试插件：请一次生成四张图片，不要再续改。",
    "测试插件：一次生成四张图片，不要续改。",
    "请一次生成四张图片，不要再续改。",
  ]) {
    const a = request({ prompt: "四图", expectedCount: 4 }, { text, userId: "u-06c-1", branch: "b1" });
    const b = request({ prompt: "四图", expectedCount: 4 }, { text, userId: "u-06c-1", branch: "b2" });
    assert.equal(a.roundIndex, 1);
    assert.equal(a.requestKey, b.requestKey);
    assert.throws(
      () => request({ prompt: "续改", continueFromTaskId: "t1", expectedCount: 1, roundIndex: 2 }, { text, userId: "u-06c-1" }),
      invalid,
    );
  }

  // 2) Follow-up revision key depends ONLY on (user.id, revisionRound) — never parent task, account, prompt, branch, or callId
  for (const text of [
    "共2轮，每轮4张。最后从这两轮中选一张，只续改一次。",
    "共2轮，每轮4张，每轮最多一次调用。最后从这两轮中选一张，只续改一次。",
    "2 rounds, 4 images per round, at most 1 generation call per round. Then revise one image.",
  ]) {
    const r1 = request({ prompt: "第一轮", expectedCount: 4, roundIndex: 1 }, { text, userId: "u-06c-2" });
    const r2 = request({ prompt: "第二轮", expectedCount: 4, roundIndex: 2 }, { text, userId: "u-06c-2" });
    assert.notEqual(r1.requestKey, r2.requestKey);

    const revParentAExplicit = request(
      { prompt: "改A", continueFromTaskId: "task-r1", expectedCount: 1, roundIndex: 3 },
      { text, userId: "u-06c-2", branch: "main" },
    );
    const revParentBOmitted = request(
      { prompt: "改B", continueFromTaskId: "task-r2", expectedCount: 1 },
      { text, userId: "u-06c-2", branch: "fork" },
    );
    assert.equal(revParentAExplicit.constrainedRevision, "follow-up");
    assert.equal(revParentAExplicit.roundIndex, 3);
    assert.equal(revParentBOmitted.roundIndex, 3);
    assert.equal(revParentAExplicit.requestKey, revParentBOmitted.requestKey);
    assert.notEqual(revParentAExplicit.requestKey, r1.requestKey);
    assert.notEqual(revParentAExplicit.requestKey, r2.requestKey);
    assert.deepEqual(revParentAExplicit.parentRoundConstraint, { userId: "u-06c-2", maxRound: 2 });
  }

  // 3) Per-round `once` must NOT hide a separately stated whole-request `single` total cap
  const bothCaps = "共2轮，每轮4张，每轮最多一次调用。整条消息只生成一次，然后续改。";
  assert.throws(
    () => request({ prompt: "第二轮", expectedCount: 4, roundIndex: 2 }, { text: bothCaps, userId: "u-06c-3" }),
    invalid,
  );
  assert.throws(
    () => request({ prompt: "续改", continueFromTaskId: "t1", expectedCount: 1, roundIndex: 2 }, { text: bothCaps, userId: "u-06c-3" }),
    invalid,
  );
});

test("Stage 06D: duplicate round error distinguishes muse_read_images from starting a new user message", (t) => {
  const root = mkdtempSync(join(tmpdir(), "muse-s06d-dup-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tracker = new ImageRequests(root);
  const req = { ...request(batch), id: "delivered-1" };
  const tasks = {
    list: () => [{ id: "delivered-1", state: "delivered", requestKey: req.requestKey, sendAttemptedAt: 100 }],
    get: (id) => (id === "delivered-1" ? { id: "delivered-1", state: "delivered" } : undefined),
  };
  assert.throws(
    () => tracker.reserve(req, tasks),
    (err) => err.code === "DUPLICATE_IMAGE_REQUEST" && /muse_read_images/.test(err.message) && /另发一条用户消息/.test(err.message),
  );
});
