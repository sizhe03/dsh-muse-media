/**
 * Local HTTP routes and two-layer access gates for `dsh-muse-media`.
 *
 * Every route requires Host authentication first (DSH 0.2 `requestRejection` or
 * DSH 0.3 `auth: "required"` + live peer signal), then enforces this plugin's
 * narrower locality rules:
 *
 *   - `/quota` strictly requires loopback (`Host`, local socket, and peer).
 *   - All other routes require same-machine origin and peer matching the bound
 *     address, blocking LAN peers and DNS rebinding.
 */

import { createReadStream, existsSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";

import { VIDEO_RULE } from "./memory-rule.js";
import { FAILURE, MuseFailure } from "./pool.js";
import { pickPublicQuota } from "./quota.js";
import { asRecord, nonEmpty } from "./values.js";

/** Routes owned by this plugin. */
export const QUOTA_PATH = "/plugins/dsh-muse-media/quota";
/**
 * Media route.
 *
 * The registered prefix must have **no trailing slash**. The Host matches a
 * prefix route with `pathname === prefix || pathname.startsWith(prefix + "/")`,
 * so a registered value ending in `/` produces `…/media//<file>` and never
 * matches the request `…/media/<file>` — every playback URL answered 404 while
 * the account routes looked fine. The separator is added by the matcher, not by
 * us.
 */
export const MEDIA_ROUTE = "/plugins/dsh-muse-media/media";
/** The URL prefix a delivered file is exposed under. */
export const MEDIA_PREFIX = `${MEDIA_ROUTE}/`;
export const ACCOUNTS_PATH = "/plugins/dsh-muse-media/accounts";
export const ACCOUNTS_ACTION_PATH = "/plugins/dsh-muse-media/accounts/action";
export const TASK_FILE_PATH = "/plugins/dsh-muse-media/task-file";

export const MIME_BY_EXT = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
};

/* ------------------------------------------------------------------ */
/* Request gates                                                       */
/* ------------------------------------------------------------------ */

function hostnameOf(host) {
  const raw = String(host ?? "").trim().toLowerCase();
  if (raw === "") return "";
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]");
    if (end === -1) return raw;
    const after = raw.slice(end + 1);
    if (after !== "" && !/^:\d+$/.test(after)) return raw;
    return raw.slice(0, end + 1);
  }
  const colon = raw.lastIndexOf(":");
  if (colon !== -1 && /^\d+$/.test(raw.slice(colon + 1))) return raw.slice(0, colon);
  return raw;
}

function isLoopbackHostname(name) {
  if (name === "localhost" || name === "[::1]" || name === "::1") return true;
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(name);
  if (match === null) return false;
  const octets = match.slice(1, 5).map(Number);
  if (octets.some((octet) => octet > 255)) return false;
  return octets[0] === 127;
}

function isIpLiteral(value) {
  const text = String(value ?? "").trim();
  if (text === "") return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(text)) return text.split(".").every((part) => Number(part) <= 255);
  return /^[0-9a-f:]+$/i.test(text) && text.includes(":");
}

function hostIsLoopback(host) {
  const name = hostnameOf(host);
  return name !== "" && isLoopbackHostname(name);
}

function hostIsLocal(host, localAddress) {
  const name = hostnameOf(host);
  if (name === "") return false;
  if (isLoopbackHostname(name)) return true;
  if (name === "0.0.0.0" || name === "[::]") return false;
  const local = String(localAddress ?? "").trim().toLowerCase();
  if (local === "") return false;
  const bare = (value) => (value.startsWith("[") && value.endsWith("]") ? value.slice(1, -1) : value);
  return bare(name) === bare(local);
}

function originIsLocal(origin, localAddress) {
  if (origin === undefined || String(origin).trim() === "") return true;
  try {
    const url = new URL(String(origin));
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    return isLoopbackHostname(url.hostname) || hostIsLocal(url.hostname, localAddress);
  } catch {
    return false;
  }
}

function isSameMachine(remote, local) {
  const peer = String(remote ?? "").trim();
  if (peer === "") return false;
  if (isLoopbackHostname(peer) || peer === "::1" || peer === "::ffff:127.0.0.1") return true;
  if (!isIpLiteral(peer)) return false;
  const bound = String(local ?? "").trim();
  if (bound === "") return false;
  const bare = (value) => (value.startsWith("[") && value.endsWith("]") ? value.slice(1, -1) : value);
  return bare(peer) === bare(bound);
}

/**
 * Whether a request may drive the settings card and the media route.
 *
 * 1. Host names this machine (loopback or the accepted socket address),
 *    blocking DNS rebinding.
 * 2. Peer is this machine, blocking other hosts on the same LAN listener.
 */
export function sameMachineRequest(req) {
  const localAddress = req.socket?.localAddress;
  if (!hostIsLocal(req.headers.host, localAddress)) return { ok: false, reason: "host not local" };
  if (!isSameMachine(req.socket?.remoteAddress, localAddress)) return { ok: false, reason: "peer not local" };
  if (!originIsLocal(req.headers.origin, localAddress)) return { ok: false, reason: "cross-origin refused" };
  return { ok: true };
}

/** Whether a request arrived over the loopback interface itself (A8). */
export function loopbackRequest(req) {
  const localAddress = String(req.socket?.localAddress ?? "").trim();
  const remote = String(req.socket?.remoteAddress ?? "").trim();
  if (!hostIsLoopback(req.headers.host)) return { ok: false, reason: "loopback only" };
  const localLoop = isLoopbackHostname(localAddress) || localAddress === "::1";
  const peerLoop =
    isLoopbackHostname(remote) || remote === "::1" || remote === "::ffff:127.0.0.1";
  if (!localLoop || !peerLoop) return { ok: false, reason: "loopback only" };
  return { ok: true };
}

export function json(res, status, value) {
  const body = JSON.stringify(value);
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(body);
}

export async function readBody(req, limit = 256 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limit) throw new Error("请求体过大。");
    chunks.push(chunk);
  }
  if (total === 0) return {};
  const text = Buffer.concat(chunks).toString("utf8");
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

/* ------------------------------------------------------------------ */
/* Route registration                                                  */
/* ------------------------------------------------------------------ */

export function registerHttpRoutes(webCtx, runtime) {
  const server = webCtx.get("webServer");
  const connection = webCtx.get("connection");
  if (server === undefined || typeof server.register !== "function") return;
  // 0.2 checks each request here. 0.3 authenticates required routes before
  // dispatch and passes the admitted Peer as the handler's third argument.
  const legacyAuth = typeof connection?.requestRejection === "function";
  if (!legacyAuth && typeof connection?.admit !== "function") return;

  webCtx.effect(() => {
    const disposers = [];
    // DSH authenticates the requesting client before our narrower locality checks.
    const register = ({ kind, path, handler }, localCheck = sameMachineRequest) =>
      server.register({
        kind,
        path,
        ...(!legacyAuth && { auth: "required" }),
        handler(req, res, peer) {
          const rejection = legacyAuth
            ? connection.requestRejection(req)
            : peer?.signal?.aborted === false
              ? undefined
              : 401;
          if (rejection !== undefined) {
            res.statusCode = rejection;
            res.setHeader("cache-control", "no-store");
            res.end();
            return;
          }
          const allowed = localCheck(req);
          if (!allowed.ok) return json(res, 403, { error: allowed.reason });
          return handler(req, res);
        },
      });

    // A8 verbatim: loopback answers, everything else 403. The pill does not
    // call this route (it reads /accounts), so a LAN-only bind loses nothing
    // but this endpoint.
    disposers.push(
      register(
        {
          kind: "exact",
          path: QUOTA_PATH,
          handler: async (req, res) => {
            if (req.method !== "GET") return json(res, 405, { error: "method not allowed" });
            try {
              const url = new URL(req.url ?? "/", "http://127.0.0.1");
              const force = url.searchParams.get("force") === "1";
              const accountId = nonEmpty(url.searchParams.get("account") ?? undefined);
              json(res, 200, await runtime.quotaView({ accountId, force }));
            } catch (error) {
              json(res, 200, {
                ok: false,
                status: "error",
                show: runtime.settings().showQuotaInComposer !== false,
                text: "待刷新",
                reason: error instanceof Error ? error.message : String(error),
              });
            }
          },
        },
        loopbackRequest,
      ),
    );

    disposers.push(
      register({
        kind: "exact",
        path: TASK_FILE_PATH,
        handler: async (req, res) => {
          if (req.method !== "POST") return json(res, 405, { error: "method not allowed" });
          if (req.headers["content-type"] !== "application/octet-stream") {
            return json(res, 415, { error: "expected file bytes" });
          }
          try {
            const id = new URL(req.url, "http://localhost").searchParams.get("taskId");
            return json(res, 200, await runtime.followUp(id, "attach-task-file", req));
          } catch (error) {
            return json(res, 200, { ok: false, error: error.message });
          }
        },
      }),
    );

    // Media playback: token-named files only, and only for this machine.
    disposers.push(
      register({
        kind: "prefix",
        path: MEDIA_ROUTE,
        handler: async (req, res) => {
          if (req.method !== "GET" && req.method !== "HEAD") {
            return json(res, 405, { error: "method not allowed" });
          }
          const pathname = String(req.url ?? "").split("?")[0];
          let raw = pathname.startsWith(MEDIA_PREFIX)
            ? pathname.slice(MEDIA_PREFIX.length)
            : pathname.slice(MEDIA_ROUTE.length).replace(/^\/+/, "");
          try {
            raw = decodeURIComponent(raw);
          } catch {
            return json(res, 400, { error: "bad name" });
          }
          const name = basename(raw);
          if (name === "" || name !== raw || name.includes("..")) {
            return json(res, 400, { error: "bad name" });
          }
          const file = join(runtime.mediaDir(), name);
          if (!existsSync(file)) return json(res, 404, { error: "not found" });
          let size;
          try {
            size = statSync(file).size;
          } catch {
            return json(res, 404, { error: "not found" });
          }
          res.statusCode = 200;
          res.setHeader("content-type", MIME_BY_EXT[extname(name).toLowerCase()] ?? "application/octet-stream");
          res.setHeader("content-length", String(size));
          res.setHeader("accept-ranges", "none");
          res.setHeader("cache-control", "private, no-cache");
          if (req.method === "HEAD") {
            res.end();
            return;
          }
          await new Promise((resolve) => {
            const stream = createReadStream(file);
            stream.on("error", () => {
              res.destroy();
              resolve();
            });
            stream.on("end", resolve);
            res.on("close", resolve);
            stream.pipe(res);
          });
        },
      }),
    );

    disposers.push(
      register({
        kind: "exact",
        path: ACCOUNTS_PATH,
        handler: async (req, res) => {
          if (req.method !== "GET") return json(res, 405, { error: "method not allowed" });
          try {
            json(res, 200, runtime.snapshot());
          } catch (error) {
            json(res, 500, { error: error instanceof Error ? error.message : String(error) });
          }
        },
      }),
    );

    disposers.push(
      register({
        kind: "exact",
        path: ACCOUNTS_ACTION_PATH,
        handler: async (req, res) => {
          if (req.method !== "POST") return json(res, 405, { error: "method not allowed" });
          let body;
          try {
            body = await readBody(req);
          } catch (error) {
            return json(res, 400, { error: error instanceof Error ? error.message : String(error) });
          }
          const action = nonEmpty(asRecord(body).action);
          const accountId = nonEmpty(asRecord(body).accountId);
          try {
            switch (action) {
              case "review-task":
              case "rescan-images":
              case "recover-task":
              case "close-task":
                return json(res, 200, await runtime.followUp(nonEmpty(asRecord(body).taskId), action));
              case "list-threads":
              case "select-thread":
              case "import-thread":
                return json(res, 200, runtime.threadPicker(body));
              case "open-browser":
                return json(res, 200, await runtime.openBrowser(accountId));
              case "reveal-task-file":
                return json(res, 200, await runtime.revealTaskFile(nonEmpty(asRecord(body).taskId), asRecord(body).index));
              case "reveal-media":
                return json(res, 200, await runtime.revealMediaDir());
              case "add":
                return json(res, 200, runtime.addAccount(asRecord(body).label));
              case "rename":
                return json(res, 200, runtime.renameAccount(accountId, asRecord(body).label));
              case "read-identity":
                return json(res, 200, await runtime.readAccountIdentity(accountId, { allowLaunch: true }));
              case "remove":
                return json(res, 200, await runtime.removeAccount(accountId));
              case "select":
                return json(res, 200, runtime.selectAccount(accountId));
              case "login":
                return json(res, 200, await runtime.loginAccount(accountId));
              case "verify": {
                if (runtime.busy !== undefined) {
                  throw new MuseFailure("页面正被一个任务占用，请等它结束。", {
                    code: "BUSY",
                    kind: FAILURE.INVALID,
                  });
                }
                // `verify` is the card's watcher: it must never be the reason a
                // browser starts, or closing the sign-in window would spawn a
                // hidden replacement.
                const verified = await runtime.runExclusive(
                  `验证登录 ${accountId}`,
                  () =>
                    runtime.verifyAccount(accountId, {
                      visible: !runtime.settings().headlessAfterLogin,
                      allowLaunch: false,
                    }),
                  { accountId },
                );
                return json(res, 200, { ...verified, snapshot: runtime.snapshot() });
              }
              case "set-video-rule":
              case "remove-video-rule":
              case "recheck-video-rule":
                return json(res, 200, await runtime.changeMemoryRule(accountId, action.split("-")[0], VIDEO_RULE));
              case "recheck-memory-rule":
                return json(res, 200, await runtime.changeMemoryRule(accountId, "recheck"));
              case "set-memory-rule":
              case "remove-memory-rule":
                return json(res, 200, await runtime.changeMemoryRule(accountId, action === "set-memory-rule" ? "set" : "remove"));
              case "probe": {
                if (runtime.busy !== undefined) {
                  throw new MuseFailure("页面正被一个任务占用，请等它结束。", {
                    code: "BUSY",
                    kind: FAILURE.INVALID,
                  });
                }
                const outcome = await runtime.runProbeFor(accountId);
                return json(res, 200, { ...outcome, snapshot: runtime.snapshot() });
              }
              case "refresh-quota": {
                // A manual read from the card is still a background read: it
                // refreshes the number, it does not summon a window.
                const quota = await runtime.readQuota(accountId, { force: true, allowLaunch: false });
                return json(res, 200, { ...pickPublicQuota(quota), snapshot: runtime.snapshot() });
              }
              case "quit-browser":
                return json(res, 200, await runtime.quitBrowser(accountId));
              case "clear-media":
                return json(res, 200, await runtime.clearMedia());
              case "save-settings":
                return json(res, 200, await runtime.updateSettings(asRecord(body).settings));
              case "snapshot":
                return json(res, 200, runtime.snapshot());
              default:
                return json(res, 400, { error: `unknown action ${String(action)}` });
            }
          } catch (error) {
            const failure = error instanceof MuseFailure ? error : undefined;
            return json(res, 200, {
              ok: false,
              code: failure?.code ?? "ERROR",
              kind: failure?.kind,
              error: error instanceof Error ? error.message : String(error),
              busy: runtime.busy,
              snapshot: (() => {
                try {
                  return runtime.snapshot();
                } catch {
                  return undefined;
                }
              })(),
            });
          }
        },
      }),
    );

    return () => {
      for (const dispose of disposers) {
        try {
          dispose?.();
        } catch {
          /* ignore */
        }
      }
    };
  });
}
