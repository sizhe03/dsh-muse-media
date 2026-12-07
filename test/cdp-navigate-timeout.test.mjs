// The navigate command shares the caller's timeout (#2, final review round).
//
// `CdpPage.navigate` used to spend its `timeoutMs` only on the load-event
// wait, while the `Page.navigate` command itself went through `send` on the
// 30 s default. A Chrome that never replies to the command therefore held
// the caller far past its budget: a reload started at 12 s into a 25 s
// readiness wait handed down the remaining 13 s correctly, yet returned at
// 42 s. No duplicate send can come of it — it only makes the user wait —
// but a deadline that leaks at the last hop is not a deadline.
//
// Verified against the real CdpConnection/CdpPage over a fake socket that
// records frames and never replies: the navigation must fail on the
// caller's clock, not the 30 s default.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CdpConnection, CdpPage } from "../lib/cdp.js";

function silentSocket() {
  const frames = [];
  const socket = {
    frames,
    addEventListener() {},
    send(frame) {
      frames.push(JSON.parse(frame));
      // Never reply: Chrome has the command and says nothing.
    },
    close() {},
  };
  return socket;
}

test("a navigate command Chrome never answers times out on the caller's budget, not the 30 s default", async () => {
  const socket = silentSocket();
  const connection = new CdpConnection(socket, "ws://127.0.0.1/test");
  const page = new CdpPage(connection, "session-1", "target-1");
  try {
    const startedAt = Date.now();
    await assert.rejects(page.navigate("https://muse.ai/thread/new", { timeoutMs: 60 }), (error) => {
      assert.equal(error.code, "CDP_TIMEOUT");
      assert.match(error.message, /Page\.navigate/);
      return true;
    });
    const elapsedMs = Date.now() - startedAt;
    assert.ok(elapsedMs < 2_000, `must fail on the 60 ms budget, took ${elapsedMs} ms`);
    assert.equal(socket.frames.length, 1, "exactly one command was sent");
    assert.equal(socket.frames[0].method, "Page.navigate");
    assert.equal(socket.frames[0].sessionId, "session-1");
    assert.equal(socket.frames[0].params.url, "https://muse.ai/thread/new");
  } finally {
    connection.close();
  }
});
