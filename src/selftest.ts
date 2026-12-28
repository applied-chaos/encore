import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync, readFileSync, readdirSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHmac } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { detectArch, AcquisitionError, tarballUrl, binaryIsFresh, MAX_AGE_DAYS, acquireSoloist } from "./acquire.js";
import { sameOrigin, resolveAuth } from "./auth.js";
import { safeStrEqual, deferred } from "./util.js";
import { makeLog } from "./log.js";
import { backoffStep, BACKOFF_BASE, BACKOFF_MAX } from "./supervisor.js";
import { shouldAutoplay, AUTOPLAY_FRAMES, autoplayFrames, listenParts, effectiveListen, buildProxyStatus, makeServer } from "./proxy.js";
import { decodeFrame, SoloistHub, type UpstreamFrame } from "./hub.js";
import { resolveWebhookUrl, WebhookQueue, WebhookHistory, postWebhook, WEBHOOK_RESP_BODY_CAP, WEBHOOK_RESP_HEADER_ALLOWLIST, type WebhookDelivery } from "./webhooks.js";
import { SoloistRelay, pusherSubscribe } from "./relay.js";
import { AGENT_PATH, attachPromptChannel, promptTiming } from "./bluetooth-agent.js";
import { AppControl, appControlAllowed, sessionFingerprint, DEBUG_STREAMS, BUFFER_DROP_BYTES, BUFFER_CLOSE_BYTES, APP_CONTROL_PATH, APP_CONTROL_MAX_PAYLOAD } from "./appcontrol.js";
import { DEBUG_STREAMS as WIRE_DEBUG_STREAMS, type ProxyStatus } from "./wire-contract.js";
import { createServer } from "node:http";
import { createServer as createTcpServer, createConnection as createTcpConnection } from "node:net";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { ExternalSnapcast } from "./snapexternal.js";
import { IcecastOutput, burstLagMs, encoderArgs, listenersFromStats, nowPlayingTitle, sourceRequest } from "./icecast.js";
import { BASE_HEADER_SIZE, MessageType, clockOffsetMs, decodeHeader, decodeMessage, encodeHello, encodeMessage, encodeTimeRequest, msToTimeval } from "./snapcast-protocol.js";
import { SNAPSTREAM_PATH, proxyStreamUpgrade, handleListenerRequest, scopeSetVolume, mintListenerId, validListenerId } from "./snapstream-proxy.js";
import { once } from "node:events";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import { loadConfig, saveConfig, ensureSecrets, ConfigError, coerceBool, coerceInt, coerceFloat, maskConfig, configSummary, applyApiConfig, defaultConfig, soloistReady, hashPassword, verifyPassword, isPasswordHashed, MAX_OUTPUT_DELAY_MS, DEFAULT_OVERLAY, DEFAULT_SNAPSERVER_CONFIG, APPLY_STRATEGY, normalizeConfig, normalizeHexColor, icecastListenUrl, icecastListenerUrl, type ApplyStrategy, type Config } from "./config.js";
import { renderSnapserverConf, snapStreamSource, writeSnapserverConf, renderConfToFileFromPath } from "./snapserver.js";
import { signSession, verifySession, parseCookies, sessionUser, webConfigured, SESSION_COOKIE } from "./session.js";
import { relayView, overlayBootstrap, listenBootstrap, handleWebRequest } from "./web.js";
import { buildArgv, buildEnv, supervise, SoloistControl, Aborted } from "./supervisor.js";
import { setPipewireDeviceOverride, setDockerMode, isDockerMode, getPipewireDeviceOverride } from "./runtime.js";
import { parseMainArgs, applyRuntimeFlags, installShutdownHandlers, armShutdownWatchdog, SHUTDOWN_TIMEOUT_MS } from "./main.js";
import { rmSync } from "node:fs";
import { Readable } from "node:stream";
import type { ServerResponse } from "node:http";
import {
  parseSinks,
  parseMonitorTargets,
  desiredTargets,
  desiredDelays,
  buildDelayTokens,
  generateFilterChainConf,
  reconcileOutputs,
  outputsNeedRelink,
  SNAPCAST_KEY,
  DELAY_PREFIX,
  getSinkCache,
  refreshSinkCache,
  type Runner,
  type Spawner,
} from "./pipewire.js";
import { reconnectLoop } from "./reconnect.js";
import {
  BluetoothError,
  connectBluetooth,
  disconnectBluetooth,
  forgetBluetooth,
  getScan,
  listBluetooth,
  pairBluetooth,
  cancelPairing,
  scanTiming,
  startScan,
} from "./bluetooth.js";
import { startBluetoothReconnector, bluetoothView, selectedBluetoothMacs, IDLE_CHECK_MS, RECONNECT_BASE_MS, RECONNECT_MAX_MS } from "./bluetooth-reconnect.js";
import { Variant, defineInterface, sessionBus, variantValue, type Message, type MessageBus } from "dbus-native";
import { spawn } from "node:child_process";

// Overlay engine lives in src/web/ (browser ESM, copied to dist/web/). Computed
// specifier so tsc treats it as `any` — it ships no .d.ts.
const engine = await import(new URL("./web/overlay.js", import.meta.url).href);
const { parseLRC, currentIndex, fetchSyncedLyrics } = engine as {
  parseLRC(text: string): { time: number; text: string }[];
  currentIndex(lines: { time: number }[], t: number): number;
  fetchSyncedLyrics(track: { uri: string; title: string; artist: string }): Promise<{ time: number }[] | null>;
};

const landing = await import(new URL("./web/frame.js", import.meta.url).href);
const { fmtTime, readTrack, readPlayback, readQueue, entityToTrack, applyAnchor, nowMs } = landing as {
  fmtTime(ms: number): string;
  readTrack(msg: any): { title: string; artist: string; album: string; durationMs: number; art: string } | null;
  readPlayback(msg: any): { positionMs: number | null; timestampMs: number | null; speed: number | null; playing?: boolean; volume: number | null };
  readQueue(msg: any): { title: string; artist: string; album: string; durationMs: number; art: string }[] | null;
  entityToTrack(item: any): { uri: string; title: string; artist: string; album: string; durationMs: number; art: string } | null;
  applyAnchor(anchor: { anchorMs: number; anchorAt: number; speed: number }, p: any): void;
  nowMs(anchor: { anchorMs: number; anchorAt: number; speed: number }): number;
};

// Web-app tests reach into the Vue source in ways a plain backend run can't satisfy: raw .ts
// imported via Node's on-the-fly type-stripping (needs Node >=22.18 / 24), plus the vite-build
// manifest. `test:backend` sets SOLOIST_TEST_BACKEND_ONLY to skip both for a fast tsc-only run,
// and loadRawTs skips these tests on a Node that can't load .ts at all instead of aborting the
// whole file. Any other load error (a real syntax error or a throw in the module) still
// propagates and fails loudly — only the "no type-stripping" case is swallowed.
const BACKEND_ONLY = process.env.SOLOIST_TEST_BACKEND_ONLY === "1";
async function loadRawTs(spec: string): Promise<unknown> {
  if (BACKEND_ONLY) return null;
  try {
    return await import(new URL(spec, import.meta.url).href);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ERR_UNKNOWN_FILE_EXTENSION") throw e;
    console.error(`SKIP  raw-.ts import ${spec}: type-stripping unavailable on this Node`);
    return null;
  }
}

// Escape-safe JSON highlighter (ADR-0016). Unlike the ./web/*.js imports above (prebuilt
// browser JS copied into dist/), this reaches into the raw Vue-app .ts source, which
// tsc excludes from dist/ — Node's on-the-fly type-stripping runs it at runtime. That way
// the selftest exercises the exact helper the Debug chunk ships, not a re-implementation.
// Computed specifier so tsc leaves the import as `any` rather than trying to resolve it.
const hl = await loadRawTs("../src/web-vue/lib/highlight.ts");
const { highlightJson } = (hl ?? {}) as { highlightJson(src: string): Promise<string> };

// useAppControl composable (T8): same raw-.ts, computed-specifier import as highlight.ts —
// exercised headlessly here (Vue reactivity is DOM-free) against a fake socket, so the tests
// drive the exact App-Control client the app ships, not a re-implementation.
const appctl = await loadRawTs("../src/web-vue/composables/useAppControl.ts");
const useConfigMod = await loadRawTs("../src/web-vue/composables/useConfig.ts");
const { useConfig: loadUseConfig, beforeUnloadGuard } = (useConfigMod ?? {}) as {
  useConfig(): { config: Record<string, unknown>; trySave(): void; save(): Promise<void>; restartSoloist(): Promise<void>; dirty: { value: boolean }; dirtyCount: { value: number }; status: { value: string }; error: { value: string } };
  beforeUnloadGuard(e: { preventDefault(): void; returnValue: unknown }): void;
};
type AppControlSub = { frames: any[]; clients: any[]; webhooks: any[]; dispose(): void };
type AppControlApi = {
  status: { value: any };
  connected: { value: boolean };
  stale: { value: boolean };
  bluetoothPrompt: { value: any };
  answerBluetoothPrompt(value: string | boolean | null): void;
  subscribe(streams: string[]): AppControlSub;
  start(): void;
  stop(): void;
};
const { createAppControl } = (appctl ?? {}) as {
  createAppControl(opts?: {
    url?: string;
    socketFactory?: (url: string) => any;
    staleMs?: number;
    frameRing?: number;
    webhookRing?: number;
    backoffBaseMs?: number;
    backoffMaxMs?: number;
  }): AppControlApi;
};

const menuStatusMod = await loadRawTs("../src/web-vue/lib/menuStatus.ts");
const { badgeLevel: mBadge, soloistLevel: mSoloist, relayLevel: mRelay, webhookLevel: mWebhook, worstBadge: mWorst, soloistText: mText, icecastText: mIceText } = (menuStatusMod ?? {}) as {
  icecastText(i: any, appLive: boolean): string;
  badgeLevel(i: any): string;
  soloistLevel(s: any, appLive: boolean, dataConnected: boolean): string;
  relayLevel(r: any, appLive: boolean): string;
  webhookLevel(ok: boolean | null, appLive: boolean): string;
  worstBadge(levels: string[]): string;
  soloistText(s: any, appLive: boolean, dataConnected: boolean): string;
};

interface FakeSocket {
  url: string;
  readyState: number;
  sent: string[];
  onopen: ((ev?: unknown) => void) | null;
  onclose: ((ev?: unknown) => void) | null;
  onerror: ((ev?: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  send(d: string): void;
  close(): void;
  open(): void;
  deliver(stream: string, data: unknown): void;
  raw(data: unknown): void;
}
function fakeSocketFactory() {
  const sockets: FakeSocket[] = [];
  const factory = (url: string): FakeSocket => {
    const s: FakeSocket = {
      url, readyState: 0, sent: [], onopen: null, onclose: null, onerror: null, onmessage: null,
      send(d) { this.sent.push(d); },
      close() { if (this.readyState === 3) return; this.readyState = 3; this.onclose?.(); },
      open() { this.readyState = 1; this.onopen?.(); },
      deliver(stream, data) { this.onmessage?.({ data: JSON.stringify({ stream, data }) }); },
      raw(data) { this.onmessage?.({ data }); },
    };
    sockets.push(s);
    return s;
  };
  return { factory, sockets };
}
const emptyRelay = { enabled: false, connected: false, lastConnectAt: null, lastError: null };

function req(headers: Record<string, string>, url = "/"): IncomingMessage {
  return { headers, url, socket: { remoteAddress: "test" } } as unknown as IncomingMessage;
}

// listenParts rejects port 0, so makeServer can't bind an OS-assigned ephemeral port directly.
const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

// Claiming a free port with a throwaway listener then handing it to makeServer is a TOCTOU another
// process can win between close() and listen() (EADDRINUSE). Retry on a fresh port instead of
// failing flakily (TEST-H3). Sets cfg.proxy.listen and returns the port the caller connects to.
async function freeEphemeralPort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", () => r()));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>((r) => probe.close(() => r()));
  return port;
}
async function makeServerOnFreePort(
  cfg: Config,
  cfgPath: string,
): Promise<{ running: Awaited<ReturnType<typeof makeServer>>; port: number }> {
  for (let attempt = 0; ; attempt++) {
    const port = await freeEphemeralPort();
    cfg.proxy.listen = `127.0.0.1:${port}`;
    try {
      return { running: await makeServer(cfg, cfgPath), port };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EADDRINUSE" && attempt < 20) continue;
      throw e;
    }
  }
}

let passed = 0, failed = 0, skipped = 0;

// Per-test timeout (TEST-H2). Integration tests await real socket events; a WS that
// never opens would leave the await pending forever and hang the whole run silently
// until the outer CI job timeout kills it with no failing-test diagnostic. Racing each
// test against a timer makes a stuck test fail loudly by name instead.
const TEST_TIMEOUT_MS = 15_000;
async function test(name: string, fn: () => void | Promise<void>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`test timed out after ${TEST_TIMEOUT_MS}ms`)), TEST_TIMEOUT_MS);
  });
  try { await Promise.race([Promise.resolve().then(fn), timeout]); passed++; }
  catch (e) { failed++; console.error(`FAIL  ${name}\n      ${(e as Error).stack ?? (e as Error).message}`); }
  finally { clearTimeout(timer); }
}

// Fire-and-forget work in the harness (e.g. `void hub.run()`) detaches promises whose
// rejections would otherwise vanish while test() still records a pass. Count them as real
// failures so detached faults can't hide behind a green run (TEST-M6).
process.on("unhandledRejection", (reason) => {
  failed++;
  const e = reason as Error;
  console.error(`FAIL  unhandledRejection\n      ${e?.stack ?? String(reason)}`);
});

// Runs a test only when its web-layer dependency is present; otherwise records a skip. Keeps a
// backend-only run (or one on a Node without type-stripping) green instead of failing on deps
// that are intentionally absent.
async function webTest(name: string, dep: unknown, fn: () => void | Promise<void>) {
  if (!dep) { skipped++; console.log(`SKIP  ${name}`); return; }
  await test(name, fn);
}

function assertNoLeak(label: string, obj: unknown, secrets: string[]): void {
  const j = typeof obj === "string" ? obj : JSON.stringify(obj);
  for (const s of secrets) assert.ok(!j.includes(s), `${label} leaked ${s}`);
}


await test("detectArch", async () => {
assert.equal(detectArch("x64"), "x86_64");
assert.equal(detectArch("arm64"), "arm64");
assert.equal(detectArch("arm"), "arm32");
assert.throws(() => detectArch("sparc"), AcquisitionError);
assert.equal(tarballUrl("arm64", "https://x/y/"), "https://x/y/soloist_release_arm64.tar.gz");
});


await test("binaryIsFresh", async () => {
  const dir = tempDir("soloist-fresh-");
  try {
    const fresh = join(dir, "fresh");
    writeFileSync(fresh, "x");
    assert.equal(binaryIsFresh(fresh), true);

    const old = join(dir, "old");
    writeFileSync(old, "x");
    const oldSecs = (Date.now() - (MAX_AGE_DAYS + 10) * 86_400_000) / 1000;
    utimesSync(old, oldSecs, oldSecs);
    assert.equal(binaryIsFresh(old), false);
    assert.equal(binaryIsFresh(old, MAX_AGE_DAYS + 20), true);

    assert.equal(binaryIsFresh(join(dir, "missing")), false);
    assert.equal(binaryIsFresh(dir), false);

    const borderline = join(dir, "borderline");
    writeFileSync(borderline, "x");
    const borderlineSecs = (Date.now() - 10 * 86_400_000) / 1000;
    utimesSync(borderline, borderlineSecs, borderlineSecs);
    assert.equal(binaryIsFresh(borderline, 5), false);
    assert.equal(binaryIsFresh(borderline, 30), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


const CT = "s3cret";
const RT = "readonly-tok";
const AUTH_SECRET = "authsess";
const authCfg = (token: string, readonlyToken = "", web = { username: "", password: "", sessionSecret: AUTH_SECRET }): Config =>
  ({ proxy: { token, readonlyToken }, web }) as unknown as Config;
await test("checkAuth token/tier resolution", async () => {
  for (const [hdr, url, cfg, want, msg] of [
    [{ authorization: `Bearer ${CT}` }, "/", authCfg(CT, RT), "control", "auth token -> control"],
    [{}, `/?token=${CT}`, authCfg(CT, RT), "control", "query auth token -> control"],
    [{ authorization: `Bearer ${RT}` }, "/", authCfg(CT, RT), "readonly", "readonly token -> readonly"],
    [{ authorization: "Bearer nope" }, "/", authCfg(CT, RT), "none", "bad token -> none"],
    [{}, "/", authCfg(CT, RT), "none", "missing token -> none"],
    [{ authorization: "Bearer " + CT + "x" }, "/", authCfg(CT, RT), "none", "wrong length -> none"],
    [{}, "/?token=", authCfg(CT, ""), "none", "empty presented never matches empty readonly"],
    [{}, "/?token=", authCfg("", ""), "none", "setup mode: empty proxy.token never grants control"],
  ] as const) {
    assert.equal(resolveAuth(req(hdr, url), cfg).tier, want, msg);
  }
  assert.equal(
    resolveAuth(req({ cookie: `${SESSION_COOKIE}=${signSession("admin", AUTH_SECRET, "pw")}` }), authCfg(CT, RT, { username: "admin", password: "pw", sessionSecret: AUTH_SECRET })).tier,
    "control",
    "valid web session -> control",
  );
});


await test("sameOrigin CSWSH guard", async () => {
assert.equal(sameOrigin(req({ origin: "http://host:8687", host: "host:8687" })), true, "matching origin/host");
assert.equal(sameOrigin(req({ origin: "http://evil.example", host: "host:8687" })), false, "cross-origin rejected");
assert.equal(sameOrigin(req({ host: "host:8687" })), false, "missing Origin rejected (browsers always send it)");
assert.equal(sameOrigin(req({ origin: "http://host:8687" })), false, "missing Host rejected");
assert.equal(sameOrigin(req({ origin: "::not a url::", host: "host:8687" })), false, "unparseable Origin rejected");
// Normalized: hostname case-folded, and default ports (none/80/443) treated as equal — so
// a TLS-terminated https Origin still matches the plain Host we were reached on (host-only,
// no scheme compare). A different explicit port still fails.
assert.equal(sameOrigin(req({ origin: "http://HOST:8687", host: "host:8687" })), true, "hostname case-insensitive");
assert.equal(sameOrigin(req({ origin: "https://host", host: "host:443" })), true, "default ports equivalent (https origin / :443 host)");
assert.equal(sameOrigin(req({ origin: "https://host:8687", host: "host:8687" })), true, "scheme mismatch is not a rejection (host-only)");
assert.equal(sameOrigin(req({ origin: "http://host:9999", host: "host:8687" })), false, "explicit port mismatch rejected");
});


const buf = (s: string): RawData => Buffer.from(s) as unknown as RawData;
await test("wire parsing: decodeFrame + listenParts", async () => {
assert.deepEqual(decodeFrame(buf('{"type":"auth_state","logged_in":true}'), false), {
  type: "auth_state",
  message: { type: "auth_state", logged_in: true },
  raw: '{"type":"auth_state","logged_in":true}',
});
assert.equal(decodeFrame(buf("{"), false), null, "malformed JSON skipped");
assert.equal(decodeFrame(buf('{"no":"type"}'), false), null, "type-less frame skipped");
assert.equal(decodeFrame(buf('"a string"'), false), null, "non-object JSON skipped");
assert.equal(decodeFrame(buf('{"type":"x"}'), true), null, "binary frame skipped");
assert.deepEqual(listenParts("0.0.0.0:8687"), { host: "0.0.0.0", port: 8687 }, "host:port splits normally");
assert.deepEqual(listenParts(":8687"), { host: "0.0.0.0", port: 8687 }, "no host defaults to 0.0.0.0");
assert.deepEqual(listenParts("[::1]:8687"), { host: "::1", port: 8687 }, "IPv6 literal splits at the port colon and sheds its brackets for server.listen");
assert.throws(() => listenParts("8687"), /invalid proxy.listen/, "no colon: clear error, not NaN");
assert.throws(() => listenParts("host:notaport"), /invalid proxy.listen/, "non-numeric port: clear error");
assert.deepEqual(effectiveListen("0.0.0.0:80", {}), { host: "0.0.0.0", port: 80 }, "no ENCORE_PORT: config port");
assert.deepEqual(effectiveListen("127.0.0.1:80", { ENCORE_PORT: "8687" }), { host: "127.0.0.1", port: 8687 }, "ENCORE_PORT overrides the port, keeps the host");
assert.deepEqual(effectiveListen("0.0.0.0:80", { ENCORE_PORT: " " }), { host: "0.0.0.0", port: 80 }, "blank ENCORE_PORT is ignored");
assert.throws(() => effectiveListen("0.0.0.0:80", { ENCORE_PORT: "70000" }), /invalid ENCORE_PORT/, "out-of-range ENCORE_PORT: clear error");
assert.throws(() => listenParts("host:0"), /invalid proxy.listen/, "port 0: clear error");
});


await test("coerce* helpers (bool/int/float)", async () => {
assert.equal(coerceBool("true", false), true);
assert.equal(coerceBool("NO", true), false);
assert.equal(coerceBool("1", false), true);
assert.equal(coerceBool("", true), true, "empty falls back to default");
assert.equal(coerceBool(undefined, false), false, "unset falls back to default");
assert.equal(coerceBool("garbage", true), true, "unrecognized falls back to default");
assert.equal(coerceBool("  YES  ", false), true, "surrounding whitespace tolerated");
assert.equal(coerceInt("42", 0), 42);
assert.equal(coerceInt("  42 ", 0), 42, "surrounding whitespace tolerated");
assert.equal(coerceInt("-7", 0), -7, "negative integer parsed");
assert.equal(coerceInt("", 5), 5, "empty falls back to default");
assert.equal(coerceInt("nope", 7), 7, "non-numeric falls back to default");
assert.equal(coerceFloat("0.35", 1), 0.35, "parses a fractional value");
assert.equal(coerceFloat("  0.35 ", 1), 0.35, "surrounding whitespace tolerated");
assert.equal(coerceFloat("-1.5", 0), -1.5, "negative float parsed");
assert.equal(coerceFloat("", 0.5), 0.5, "empty falls back to default");
assert.equal(coerceFloat(undefined, 0.5), 0.5, "unset falls back to default");
assert.equal(coerceFloat("nope", 0.25), 0.25, "non-numeric falls back to default");
});


await test("safeStrEqual constant-time compare", async () => {
assert.equal(safeStrEqual("abc", "abc"), true, "equal strings match");
assert.equal(safeStrEqual("abc", "abd"), false, "same-length mismatch rejected");
assert.equal(safeStrEqual("abc", "abcd"), false, "different lengths rejected without throwing");
assert.equal(safeStrEqual("", ""), true, "empty equals empty");
});

await test("deferred external-resolve promise", async () => {
  const d = deferred();
  let settled = false;
  const waiter = d.promise.then(() => { settled = true; });
  await Promise.resolve();
  assert.equal(settled, false, "promise stays pending until resolve() is called");
  d.resolve();
  await waiter;
  assert.equal(settled, true, "resolve() wakes the awaiter");
  assert.doesNotThrow(() => d.resolve(), "a second resolve() is a harmless no-op");
});

await test("makeLog scoped, timestamped, forwards args", async () => {
  const out: unknown[][] = [];
  const err: unknown[][] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...a: unknown[]) => { out.push(a); };
  console.error = (...a: unknown[]) => { err.push(a); };
  try {
    const log = makeLog("relay");
    const extra = { detail: 1 };
    log("hello", extra, 42);
    assert.equal(out.length, 1, "one console.log per info call");
    const [line, ...rest] = out[0] as [string, ...unknown[]];
    assert.match(line, /^\d{4}-\d{2}-\d{2}T[\d:.]+Z soloist\.relay info hello$/, "ISO timestamp + soloist.<scope> + info level + message");
    assert.deepEqual(rest, [extra, 42], "extra args forwarded through unchanged");

    log.warn("careful %s", "now");
    log.error("broke", extra);
    assert.equal(out.length, 1, "warn/error do not go to stdout");
    assert.equal(err.length, 2, "warn and error both go to stderr");
    assert.match(err[0][0] as string, /^\d{4}-\d{2}-\d{2}T[\d:.]+Z soloist\.relay warn careful %s$/, "warn level tag");
    assert.match(err[1][0] as string, /^\d{4}-\d{2}-\d{2}T[\d:.]+Z soloist\.relay error broke$/, "error level tag");
    assert.deepEqual(err[1].slice(1), [extra], "error forwards extra args");

    assert.equal(log.info, log, "bare log is the info logger");
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
});


await test("backoffStep crash-loop backoff", async () => {
assert.deepEqual(backoffStep(BACKOFF_BASE, 0), { sleep: BACKOFF_BASE, next: BACKOFF_BASE * 2 }, "quick crash sleeps current, doubles next");
assert.deepEqual(backoffStep(BACKOFF_MAX, 0), { sleep: BACKOFF_MAX, next: BACKOFF_MAX }, "doubling is capped at BACKOFF_MAX");
assert.deepEqual(backoffStep(BACKOFF_MAX, 999), { sleep: BACKOFF_BASE, next: BACKOFF_BASE * 2 }, "a run past HEALTHY_SECONDS resets to base");
});


const frame = (msg: Record<string, unknown>): UpstreamFrame => ({
  type: String(msg.type),
  message: msg,
  raw: JSON.stringify(msg),
});
const loggedIn = frame({ type: "auth_state", logged_in: true });
await test("autoplay: shouldAutoplay gate + AUTOPLAY_FRAMES envelopes", async () => {
assert.equal(shouldAutoplay({ fired: false }, frame({ type: "auth_state", logged_in: false })), false, "not logged in: no autoplay");
assert.equal(shouldAutoplay({ fired: false }, loggedIn), true, "false->true fires");
assert.equal(shouldAutoplay({ fired: false }, loggedIn), true, "already-true on connect fires");
assert.equal(shouldAutoplay({ fired: true }, loggedIn), false, "once-per-connection guard");
assert.equal(shouldAutoplay({ fired: false }, frame({ type: "playback_state", logged_in: true })), false, "non-auth_state ignored");
assert.deepEqual(
  AUTOPLAY_FRAMES,
  [{ type: "command", command: "activate" }, { type: "command", command: "play" }],
  "autoplay injects Soloist command envelopes (activate then play)",
);
assert.deepEqual(
  autoplayFrames(null),
  [{ type: "command", command: "activate" }, { type: "command", command: "play" }],
  "unknown volume: activate then play only",
);
assert.deepEqual(
  autoplayFrames(40),
  [
    { type: "command", command: "activate" },
    { type: "command", command: "play" },
    { type: "command", command: "set_volume", volume: 40 },
  ],
  "known volume: restore it after play (activate resets to 100%)",
);
assert.deepEqual(
  autoplayFrames(0),
  [
    { type: "command", command: "activate" },
    { type: "command", command: "play" },
    { type: "command", command: "set_volume", volume: 0 },
  ],
  "volume 0 is preserved, not treated as unknown",
);
});


const whCfg = { defaultUrl: "http://def", urls: { track_changed: "http://tc", error: "http://err" }, secret: "", delayMs: 0 };
await test("resolveWebhookUrl", async () => {
assert.equal(resolveWebhookUrl("auth_state", whCfg), "http://def", "state event -> default_url");
assert.equal(resolveWebhookUrl("track_changed", whCfg), "http://tc", "override replaces default");
assert.equal(resolveWebhookUrl("error", whCfg), "http://err", "error only with explicit override");
assert.equal(resolveWebhookUrl("command_result", whCfg), null, "command_result without override -> none");
assert.equal(resolveWebhookUrl("auth_state", { defaultUrl: "", urls: {}, secret: "", delayMs: 0 }), null, "no default/override -> none");
});


await test("WebhookQueue spacing/FIFO/cap-drop/sync/error-isolation", async () => {
  const fires: number[] = [];
  const spaced: (() => void)[] = [];
  const q1 = new WebhookQueue(100, { schedule: (fn, ms) => { assert.equal(ms, 100, "throttle spacing == delayMs"); spaced.push(fn); } });
  q1.push(() => fires.push(1));
  assert.deepEqual(fires, [1], "first task fires immediately");
  q1.push(() => fires.push(2));
  q1.push(() => fires.push(3));
  assert.deepEqual(fires, [1], "throttle holds queued tasks");
  spaced.shift()!();
  spaced.shift()!();
  assert.deepEqual(fires, [1, 2, 3], "queued tasks drain FIFO");

  const order: string[] = [];
  const drops: number[] = [];
  const held: (() => void)[] = [];
  const qCap = new WebhookQueue(50, { cap: 3, schedule: (fn) => held.push(fn), onDrop: () => drops.push(1) });
  for (const c of ["A", "B", "C", "D", "E"]) qCap.push(() => order.push(c));
  assert.equal(qCap.size(), 3, "queue bounded at cap");
  assert.equal(drops.length, 1, "one drop at cap");
  while (held.length) held.shift()!();
  assert.deepEqual(order, ["A", "C", "D", "E"], "oldest queued (B) dropped, rest FIFO");

  const sync: number[] = [];
  const q0 = new WebhookQueue(0, { schedule: () => assert.fail("no timer when delayMs is 0") });
  q0.push(() => sync.push(1));
  q0.push(() => sync.push(2));
  assert.deepEqual(sync, [1, 2], "delayMs 0 drains synchronously in order");

  const seen: number[] = [];
  const qThrow = new WebhookQueue(0, { schedule: () => assert.fail("no timer when delayMs is 0") });
  qThrow.push(() => { throw new Error("boom"); });
  qThrow.push(() => seen.push(1));
  assert.deepEqual(seen, [1], "drain continues past a task that throws");
  assert.equal(qThrow.size(), 0, "queue fully drained despite the throw");
});


function fakeFetch(status: number, headers: Record<string, string>, body: string): typeof fetch {
  return (async () => new Response(body, { status, headers })) as unknown as typeof fetch;
}

await test("postWebhook records delivery capture shape", async () => {
  const h = new WebhookHistory();
  await postWebhook(h, "track_changed", "http://t", "{}", "sek", fakeFetch(200, { "content-type": "application/json" }, "ok"));
  const d = h.last();
  assert.ok(d, "delivery recorded");
  assert.equal(d!.type, "track_changed", "type recorded");
  assert.equal(d!.url, "http://t", "url recorded");
  assert.equal(d!.status, 200, "status recorded");
  assert.equal(d!.error, null, "no error on success");
  assert.equal(d!.respBody, "ok", "response body recorded");
  assert.equal(typeof d!.at, "number", "at is a number");
  assert.ok(d!.at > 0, "at is a real timestamp");
  assert.ok(d!.durationMs >= 0, "durationMs recorded");
});

await test("postWebhook redaction (request secret + response allowlist)", async () => {
  const hReq = new WebhookHistory();
  await postWebhook(hReq, "track_changed", "http://t", "{}", "supersecret", fakeFetch(200, { "content-type": "application/json" }, "ok"));
  const dReq = hReq.last()!;
  assert.equal(dReq.reqHeaders.authorization, "Bearer ***", "authorization header redacted");
  assert.equal(dReq.reqHeaders["content-type"], "application/json", "content-type request header preserved");
  assertNoLeak("postWebhook delivery", dReq, ["supersecret"]);

  const hResp = new WebhookHistory();
  await postWebhook(hResp, "track_changed", "http://t", "{}", "", fakeFetch(200, {
    "content-type": "application/json",
    "date": "Fri, 04 Sep 2026 00:00:00 GMT",
    "set-cookie": "sid=leak; HttpOnly",
    "x-api-key": "leak",
    "x-vendor-sig": "sig",
  }, "ok"));
  const dResp = hResp.last()!;
  assert.ok(dResp.respHeaders["content-type"], "allowlisted content-type kept");
  assert.ok(dResp.respHeaders["date"], "allowlisted date kept");
  assert.ok(!("set-cookie" in dResp.respHeaders), "non-allowlisted set-cookie dropped (session-fixation vector)");
  assert.ok(!("x-api-key" in dResp.respHeaders), "non-allowlisted x-api-key dropped");
  assert.ok(!("x-vendor-sig" in dResp.respHeaders), "non-allowlisted x-vendor-sig dropped");
  assertNoLeak("postWebhook respHeaders", dResp.respHeaders, ["leak", "sig"]);
});

await test("postWebhook response-body cap boundaries", async () => {
  const cap = async (body: string) => {
    const h = new WebhookHistory();
    await postWebhook(h, "track_changed", "http://t", "{}", "", fakeFetch(200, {}, body));
    return h.last()!.respBody;
  };

  const big = await cap("x".repeat(WEBHOOK_RESP_BODY_CAP + 5000));
  assert.ok(big.includes("…[truncated]"), "truncation marker present");
  const capped = big.slice(0, WEBHOOK_RESP_BODY_CAP);
  assert.ok(/^x+$/.test(capped) && capped.length === WEBHOOK_RESP_BODY_CAP, "body content capped at WEBHOOK_RESP_BODY_CAP");
  assert.equal(big.length, WEBHOOK_RESP_BODY_CAP + "…[truncated]".length, "total length is cap + marker length");

  const short = await cap("short body");
  assert.equal(short, "short body", "short body recorded verbatim");
  assert.ok(!short.includes("…[truncated]"), "no truncation marker for a short body");

  const exactIn = "x".repeat(WEBHOOK_RESP_BODY_CAP);
  const exact = await cap(exactIn);
  assert.equal(exact, exactIn, "body exactly at the cap recorded verbatim");
  assert.ok(!exact.includes("…[truncated]"), "no marker when body length equals the cap");
});

await test("WebhookHistory ring + listener lifecycle", async () => {
  const mkDelivery = (i: number): WebhookDelivery =>
    ({ at: i, type: "t", url: "u" + i, status: 200, durationMs: 0, reqHeaders: {}, respHeaders: {}, respBody: "", error: null });

  const hL = new WebhookHistory();
  let n = 0;
  let m = 0;
  const off = hL.onEntry(() => n++);
  hL.onEntry(() => m++);
  hL.record(mkDelivery(0));
  assert.equal(n, 1, "listener fires on first record");
  off();
  hL.record(mkDelivery(1));
  assert.equal(n, 1, "disposed listener does not fire again");
  assert.doesNotThrow(() => off(), "calling the disposer a second time does not throw");
  hL.record(mkDelivery(2));
  assert.equal(n, 1, "still disposed after a second off() call");
  assert.equal(m, 3, "the other, still-registered listener keeps firing after the first is disposed");

  const hR = new WebhookHistory();
  for (let i = 0; i < 12; i++) hR.record(mkDelivery(i));
  const entries = hR.entries();
  assert.equal(entries.length, 10, "ring buffer capped at 10");
  assert.equal(entries[0].url, "u2", "oldest surviving entry is the 3rd recorded");
  assert.equal(hR.last()!.url, "u11", "last() returns the most recent entry");
});


await test("relayView (reports url/auth-presence/status, hides auth; disabled)", async () => {
  const relayCfg = { relay: { url: "wss://relay.example/x", authorization: "Bearer topsecret" } } as unknown as Config;
  const rStatus = { enabled: true, connected: true, lastConnectAt: 123, lastError: null };
  const rView = relayView(relayCfg, rStatus) as { config: { url: string; hasAuth: boolean }; status: typeof rStatus };
  assert.equal(rView.config.url, "wss://relay.example/x", "relay url reported");
  assert.equal(rView.config.hasAuth, true, "auth presence exposed as boolean");
  assertNoLeak("relayView", rView, ["topsecret"]);
  assert.deepEqual(rView.status, rStatus, "live status passed through");

  const rViewOff = relayView({ relay: { url: "", authorization: "" } } as unknown as Config) as { config: { hasAuth: boolean }; status: { enabled: boolean } };
  assert.equal(rViewOff.config.hasAuth, false, "empty auth -> hasAuth false");
  assert.equal(rViewOff.status.enabled, false, "no url + no status -> disabled");
});


await test("Lyrics fetch: transient failures aren't cached, misses are, requests are shared", async () => {
  const store = new Map<string, string>();
  const g = globalThis as Record<string, unknown>;
  const saved = { fetch: g.fetch, localStorage: g.localStorage };
  g.localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
  let calls = 0;
  let respond: (url: string) => { status: number; body?: unknown } = () => ({ status: 500 });
  g.fetch = async (url: string) => {
    calls++;
    const { status, body } = respond(url);
    return { status, ok: status < 400, headers: new Headers({ "Retry-After": "0" }), json: async () => body };
  };
  try {
    const t = { uri: "spotify:track:a", title: "A", artist: "B" };
    assert.equal(await fetchSyncedLyrics(t), null, "500 -> no lyrics");
    assert.equal(store.size, 0, "a transient failure is not cached");

    calls = 0;
    respond = () => ({ status: 429 });
    await fetchSyncedLyrics(t);
    assert.equal(calls, 3, "429 retries are capped at 3 tries");
    assert.equal(store.size, 0, "a rate-limited lookup is not cached");

    calls = 0;
    respond = (url) => (url.includes("/get?") ? { status: 404 } : { status: 200, body: [] });
    const [x, y] = await Promise.all([fetchSyncedLyrics(t), fetchSyncedLyrics(t)]);
    assert.equal(x, null, "404 + empty search -> no lyrics");
    assert.equal(y, null, "second concurrent caller gets the same result");
    assert.equal(calls, 2, "concurrent callers share one get + one search");
    assert.equal(JSON.parse([...store.values()][0]).syncedLyrics, null, "a definitive miss is cached");
    await fetchSyncedLyrics(t);
    assert.equal(calls, 2, "a cached miss doesn't refetch");
  } finally {
    g.fetch = saved.fetch;
    g.localStorage = saved.localStorage;
  }
});

await test("Lyrics overlay parseLRC + currentIndex", async () => {
  const lrc = ["[ar:The Weeknd]", "[00:12.50]First line", "[00:15.00]Second line", "[00:15.00]Same time echo", "not a timed line", "[01:03.20]Later"].join("\n");
  const lines = parseLRC(lrc);
  assert.deepEqual(lines.map((l) => l.time), [12.5, 15, 15, 63.2], "parseLRC extracts sorted numeric timestamps, drops metadata + untimed");
  assert.equal(lines[0].text, "First line", "parseLRC strips the timestamp tag");
  assert.deepEqual(parseLRC("[00:05.00][00:20.00]Chorus").map((l) => l.time), [5, 20], "multi-timestamp line splits into one entry each");
  assert.equal(parseLRC("").length, 0, "empty text -> no lines");

  assert.equal(currentIndex(lines, 0), -1, "before the first line: no active index");
  assert.equal(currentIndex(lines, 12.5), 0, "exact timestamp is active");
  assert.equal(currentIndex(lines, 14), 0, "holds a line until the next fires");
  assert.equal(currentIndex(lines, 15), 2, "ties resolve to the last matching line");
  assert.equal(currentIndex(lines, 999), 3, "past the last line stays on it");
  assert.equal(currentIndex([], 10), -1, "no lines -> -1");
});


await test("overlayBootstrap token + overlay only", async () => {
  const ovCfg = {
    proxy: { token: "CONTROL-SECRET", readonlyToken: "RO-TOKEN", listen: "x" },
    soloist: { apiKey: "SPOTIFY-KEY" },
    web: { password: "webpass", sessionSecret: "sess" },
    webhooks: { secret: "whsecret" },
    overlay: { ...DEFAULT_OVERLAY, effect: "</script><x>" },
  } as unknown as Config;
  const boot = overlayBootstrap(ovCfg);
  assert.match(boot, /RO-TOKEN/, "read-only token embedded");
  assertNoLeak("overlayBootstrap", boot, ["CONTROL-SECRET", "SPOTIFY-KEY", "webpass", "sess", "whsecret"]);
  assert.equal(boot.indexOf("</script>"), boot.lastIndexOf("</script>"), "only the wrapper's closing tag — no </script> breakout from config");
  assert.match(boot, /\\u003c\/script>/, "`<` in overlay config escaped");
});


function freshConfigDir(): { dir: string; cfgPath: string } {
  const dir = tempDir("cfgtest-");
  const cfgPath = join(dir, "config.yaml");
  writeFileSync(
    cfgPath,
    [
      "# hand-written comment that must survive a save",
      "soloist:",
      '  device_name: "Party Speaker"  # inline note',
      '  api_key: "key123"',
      "  extra_args: []",
      "proxy:",
      '  token: "tok123"',
      "  listen: 127.0.0.1:9000",
    ].join("\n"),
  );
  return { dir, cfgPath };
}

await test("loadConfig: literals, section defaults, missing file", async () => {
  const { dir, cfgPath } = freshConfigDir();
  const cfg = loadConfig(cfgPath);
  assert.equal(cfg.soloist.deviceName, "Party Speaker", "literal device_name, no interpolation");
  assert.equal(cfg.soloist.apiKey, "key123", "literal value, no env");
  assert.equal(cfg.proxy.token, "tok123");
  assert.equal(cfg.proxy.listen, "127.0.0.1:9000");
  assert.equal(cfg.autoplay, false, "autoplay defaults off when absent");
  assert.equal(cfg.webhooks.defaultUrl, "", "webhooks absent -> empty default_url");
  assert.deepEqual(cfg.webhooks.urls, {}, "webhooks absent -> no urls");
  assert.equal(cfg.webhooks.delayMs, 0, "delay_ms default 0");
  assert.equal(cfg.proxy.readonlyToken, "", "readonly_token absent -> empty");
  assert.equal(cfg.web.username, "", "web.username absent -> empty");
  assert.equal(cfg.web.sessionSecret, "", "web.session_secret absent -> empty");
  assert.deepEqual(cfg.audio.outputs, [], "audio.outputs absent -> []");
  assert.equal(cfg.audio.snapcast, true, "audio.snapcast defaults on");
  assert.equal(cfg.snapweb, true, "snapcast.snapweb defaults on");
  assert.equal(cfg.listener, false, "snapcast.listener defaults off, independent of snapweb");
  assert.equal(cfg.snapcastServerConfig, DEFAULT_SNAPSERVER_CONFIG, "snapcast.server_config absent -> default template");
  assert.deepEqual(cfg.audio.outputDelays, {}, "audio.output_delays absent -> {}");
  assert.equal(cfg.relay.url, "", "relay.url absent -> empty (off)");
  assert.equal(cfg.relay.authorization, "", "relay.authorization absent -> empty");
  assert.equal(cfg.relay.pusher, false, "relay.pusher defaults off");
  assert.equal(cfg.relay.channel, "", "relay.channel absent -> empty");
  assert.deepEqual(cfg.audio.externalSnapcast, { mode: "off", host: "", port: 4953 }, "audio.external_snapcast absent -> off, default port");
  assert.deepEqual(cfg.overlay, DEFAULT_OVERLAY, "overlay absent -> defaults");
  assert.equal(cfg.listenerSource, "snapcast", "snapcast.listener_source absent -> snapcast");
  assert.deepEqual(cfg.audio.icecast, {
    enabled: false, host: "", port: 8000, tls: false, mount: "/soloist", username: "source", password: "",
    format: "mp3", bitrate: 192, name: "", genre: "", description: "", sendTitles: true, public: false, listenUrl: "",
  }, "audio.icecast absent -> off, defaults");
  const litPath = join(dir, "literal.yaml");
  writeFileSync(litPath, ['soloist:', '  device_name: "d"', '  api_key: "${API}"', "  extra_args: []", "proxy:", '  token: "t"'].join("\n"));
  assert.equal(loadConfig(litPath).soloist.apiKey, "${API}", "no interpolation: ${VAR} kept literal");
  assert.throws(() => loadConfig(join(dir, "nope.yaml")), ConfigError, "missing file fails fast");
});


await test("overlay enum values coerce to defaults", async () => {
  const dir = tempDir("enum-");
  const badPath = join(dir, "config.yaml");
  writeFileSync(badPath, ["overlay:", "  motion: nonsense", "  effect: bogus", "  alignment: sideways", "  anchor: middle"].join("\n"));
  const bad = loadConfig(badPath);
  assert.equal(bad.overlay.motion, DEFAULT_OVERLAY.motion, "unknown motion -> default");
  assert.equal(bad.overlay.effect, DEFAULT_OVERLAY.effect, "unknown effect -> default");
  assert.equal(bad.overlay.alignment, DEFAULT_OVERLAY.alignment, "unknown alignment -> default");
  assert.equal(bad.overlay.anchor, DEFAULT_OVERLAY.anchor, "unknown anchor -> default");

  const okPath = join(dir, "ok.yaml");
  writeFileSync(okPath, ["overlay:", "  motion: pop", "  effect: glow", "  alignment: left", "  anchor: top"].join("\n"));
  const ok = loadConfig(okPath);
  assert.equal(ok.overlay.motion, "pop", "valid motion preserved (coercion isn't always-default)");
  assert.equal(ok.overlay.effect, "glow", "valid effect preserved");
  assert.equal(ok.overlay.alignment, "left", "valid alignment preserved");
  assert.equal(ok.overlay.anchor, "top", "valid anchor preserved");
  rmSync(dir, { recursive: true, force: true });
});


await test("renderSnapserverConf + write paths", async () => {
  const base = defaultConfig();
  const on = renderSnapserverConf({ ...base, streamName: "Party", snapweb: true });
  assert.ok(on.includes(snapStreamSource({ ...base, streamName: "Party" })), "{{stream}} expands to the capture source for the stream name");
  assert.ok(/name=Party&/.test(on), "stream name is interpolated into the source");
  assert.ok(on.includes("enabled = true"), "{{snapweb}} true when snapweb on");
  assert.ok(!on.includes("{{"), "no unresolved placeholders remain");

  const off = renderSnapserverConf({ ...base, snapweb: false });
  assert.ok(off.includes("enabled = false"), "{{snapweb}} false when snapweb off");

  const empty = renderSnapserverConf({ ...base, snapcastServerConfig: "" });
  assert.equal(empty, renderSnapserverConf({ ...base, snapcastServerConfig: DEFAULT_SNAPSERVER_CONFIG }), "empty template -> default");

  const { dir, cfgPath } = freshConfigDir();
  const cfg = loadConfig(cfgPath);
  const outA = join(dir, "snap-a.conf");
  writeSnapserverConf(cfg, outA);
  assert.equal(readFileSync(outA, "utf8"), renderSnapserverConf(cfg), "writeSnapserverConf writes exactly the rendered conf");
  const outB = join(dir, "snap-b.conf");
  renderConfToFileFromPath(cfgPath, outB);
  assert.equal(readFileSync(outB, "utf8"), renderSnapserverConf(loadConfig(cfgPath)), "renderConfToFileFromPath loads the config then writes the rendered conf");
});


await test("saveConfig round-trip, atomicity, rejection", async () => {
  const { dir, cfgPath } = freshConfigDir();
  const cfg = loadConfig(cfgPath);
  cfg.soloist.deviceName = "Renamed Speaker";
  cfg.audio.outputs = ["alsa_output.hw_0"];
  cfg.audio.outputDelays = { "alsa_output.hw_0": 250, over_range: MAX_OUTPUT_DELAY_MS + 1000 };
  cfg.overlay.fontSize = 72;
  saveConfig(cfgPath, cfg);

  const savedText = readFileSync(cfgPath, "utf8");
  assert.match(savedText, /hand-written comment that must survive/, "block comment preserved");
  assert.match(savedText, /inline note/, "inline comment preserved");

  const reloaded = loadConfig(cfgPath);
  assert.equal(reloaded.soloist.deviceName, "Renamed Speaker", "changed value persisted");
  assert.deepEqual(reloaded.audio.outputs, ["alsa_output.hw_0"], "list persisted");
  assert.equal(reloaded.audio.outputDelays["alsa_output.hw_0"], 250, "output_delays round-trips through save/load");
  assert.equal(reloaded.audio.outputDelays.over_range, MAX_OUTPUT_DELAY_MS, "output_delays clamped to MAX_OUTPUT_DELAY_MS on load");
  assert.equal(reloaded.overlay.fontSize, 72, "overlay value persisted");

  assert.deepEqual(readdirSync(dir).filter((f) => f.includes(".tmp-")), [], "no temp file left after save");

  const before = readFileSync(cfgPath, "utf8");
  const bad = loadConfig(cfgPath);
  (bad.soloist as { extraArgs: unknown }).extraArgs = "not-a-list";
  assert.throws(() => saveConfig(cfgPath, bad), ConfigError, "invalid config rejected");
  assert.equal(readFileSync(cfgPath, "utf8"), before, "file untouched after rejected save");
});


await test("ensureSecrets mint/persist/idempotent/fresh", async () => {
  const { dir, cfgPath } = freshConfigDir();
  const secretsCfg = loadConfig(cfgPath);
  assert.equal(secretsCfg.web.sessionSecret, "", "precondition: no session_secret");
  assert.equal(ensureSecrets(cfgPath, secretsCfg), true, "first boot writes secrets");
  assert.notEqual(secretsCfg.web.sessionSecret, "", "session_secret generated");
  assert.notEqual(secretsCfg.proxy.readonlyToken, "", "readonly_token generated");

  const persisted = loadConfig(cfgPath);
  assert.equal(persisted.web.sessionSecret, secretsCfg.web.sessionSecret, "session_secret persisted");
  assert.equal(persisted.proxy.readonlyToken, secretsCfg.proxy.readonlyToken, "readonly_token persisted");
  assert.equal(ensureSecrets(cfgPath, persisted), false, "already-set secrets: no rewrite");

  const freshPath = join(dir, "fresh.yaml");
  const fresh = defaultConfig();
  assert.equal(fresh.proxy.token, "", "precondition: default config has no proxy.token");
  assert.equal(ensureSecrets(freshPath, fresh), true, "fresh config: secrets minted");
  assert.notEqual(fresh.proxy.token, "", "proxy.token minted");
  assert.notEqual(fresh.web.sessionSecret, "", "session_secret minted");
  assert.equal(loadConfig(freshPath).proxy.token, fresh.proxy.token, "proxy.token persisted");
});


await test("config API secret handling (mask/summary/apply/webhook-replace)", async () => {
  const { cfgPath } = freshConfigDir();
  const sCfg = loadConfig(cfgPath);
  sCfg.soloist.apiKey = "SECRET_API";
  sCfg.proxy.token = "SECRET_TOK";
  sCfg.proxy.readonlyToken = "SECRET_RO";
  sCfg.webhooks.secret = "SECRET_WH";
  sCfg.relay.authorization = "SECRET_RELAY";
  sCfg.relay.appSecret = "SECRET_RELAY_APP";
  sCfg.web.password = "SECRET_PW";
  sCfg.web.sessionSecret = "SECRET_SESS";
  const SECRETS = ["SECRET_API", "SECRET_TOK", "SECRET_RO", "SECRET_WH", "SECRET_RELAY", "SECRET_RELAY_APP", "SECRET_PW", "SECRET_SESS"];

  const masked = maskConfig(sCfg) as any;
  assertNoLeak("maskConfig", masked, SECRETS);
  assert.equal(masked.soloist.apiKey, true, "set secret masks to true");
  assert.equal(masked.proxy.readonlyToken, true, "set secret masks to true");
  assert.equal(masked.soloist.deviceName, sCfg.soloist.deviceName, "non-secret preserved in mask");

  const summary = configSummary(sCfg) as any;
  assertNoLeak("configSummary", summary, SECRETS);
  assert.equal(summary.secrets.apiKey, true, "summary flags set secret");
  assert.equal(summary.deviceName, sCfg.soloist.deviceName, "summary reports device name");
  assert.equal(summary.soloistWs, sCfg.soloistWs, "summary reports soloist_ws");
  assert.equal(summary.wsUrl, `ws://${sCfg.soloistWs}`, "summary reports WS URL");
  assert.equal((configSummary(loadConfig(cfgPath)) as any).secrets.webPassword, false, "unset secret flags false");

  const applied = applyApiConfig(sCfg, {
    autoplay: true,
    proxy: { token: true, readonlyToken: "NEW_RO", listen: "9.9.9.9:1" },
    soloist: { apiKey: true, deviceName: "Renamed", dataDir: "/hacked" },
    web: { password: false, sessionSecret: "" },
  });
  assert.equal(applied.proxy.token, "SECRET_TOK", "masked-true secret keeps stored value");
  assert.equal(applied.proxy.readonlyToken, "NEW_RO", "fresh string secret updates");
  assert.equal(applied.soloist.apiKey, "SECRET_API", "masked-true apiKey keeps stored value");
  assert.equal(applied.web.password, "SECRET_PW", "masked-false secret keeps stored value");
  assert.equal(applied.web.sessionSecret, "SECRET_SESS", "empty-string secret keeps stored value");
  assert.equal(applied.autoplay, true, "hot field applies");
  assert.equal(applied.soloist.deviceName, "Renamed", "editable field applies");
  assert.equal(applied.proxy.listen, sCfg.proxy.listen, "locked proxy.listen unchanged");
  assert.equal(applied.soloist.dataDir, sCfg.soloist.dataDir, "locked data_dir unchanged");
  assert.throws(() => applyApiConfig(sCfg, "nope"), ConfigError, "non-object body rejected");
  assert.throws(() => applyApiConfig(sCfg, { webhooks: { urls: "nope" } }), ConfigError, "invalid result rejected");

  const cleared = applyApiConfig(sCfg, {
    soloist: { apiKey: "" },
    webhooks: { secret: "" },
    relay: { authorization: "", appSecret: "" },
    proxy: { token: "", readonlyToken: "" },
    web: { password: "" },
  });
  assert.equal(cleared.soloist.apiKey, "", "empty-string apiKey clears it");
  assert.equal(cleared.webhooks.secret, "", "empty-string webhook secret clears it");
  assert.equal(cleared.relay.authorization, "", "empty-string relay authorization clears it");
  assert.equal(cleared.relay.appSecret, "", "empty-string relay app secret clears it");
  assert.equal(cleared.proxy.token, "SECRET_TOK", "auth token can't be cleared (required, regenerated at boot)");
  assert.equal(cleared.web.password, "SECRET_PW", "web password can't be cleared (would reopen Setup)");
  assert.equal(cleared.proxy.readonlyToken, "SECRET_RO", "read-only token can't be cleared (overlays would 401)");
  assert.throws(() => applyApiConfig({ ...sCfg, web: { ...sCfg.web, username: "dj" } }, { web: { username: "  " } }), ConfigError, "blank username rejected (would reopen Setup)");
  assert.throws(() => applyApiConfig(sCfg, { web: { password: "short" } }), ConfigError, "PUT password below the setup minimum rejected");
  assert.throws(() => applyApiConfig(sCfg, { streamName: "Kitchen & Lounge" }), ConfigError, "stream name with URI query chars rejected");
  assert.equal(applyApiConfig(sCfg, { streamName: "Küche 2" }).streamName, "Küche 2", "plain stream name accepted");

  const pwApplied = applyApiConfig(sCfg, { web: { password: "plaintext-pw" } });
  assert.ok(isPasswordHashed(pwApplied.web.password), "PUT plaintext password stored hashed");
  assert.ok(await verifyPassword("plaintext-pw", pwApplied.web.password), "hashed password verifies");
  assert.notEqual(pwApplied.web.password, "plaintext-pw", "cleartext password not stored");

  const whCfgBase = loadConfig(cfgPath);
  whCfgBase.webhooks.urls = { track_changed: "http://a", error: "http://b" };
  const whApplied = applyApiConfig(whCfgBase, { webhooks: { urls: { track_changed: "http://a" } } });
  assert.deepEqual(whApplied.webhooks.urls, { track_changed: "http://a" }, "removed webhook URL dropped from config");
  saveConfig(cfgPath, whApplied);
  assert.deepEqual(loadConfig(cfgPath).webhooks.urls, { track_changed: "http://a" }, "webhook URL removal persisted to file");
});


// applyApiConfig must never let a PUT body's __proto__/constructor/prototype keys reach
// Object.prototype via deepMerge (item 1 fix). Kept standalone: burying this in a round-trip
// test would hide a pollution regression behind unrelated green assertions.
await test("applyApiConfig rejects prototype pollution", async () => {
  const { cfgPath } = freshConfigDir();
  const sCfg = loadConfig(cfgPath);
  for (const evilJson of [
    '{"autoplay":true,"__proto__":{"polluted":"yes"},"soloist":{"__proto__":{"polluted":"yes"}}}',
    '{"constructor":{"prototype":{"polluted":"yes"}}}',
    '{"soloist":{"constructor":{"prototype":{"polluted":"yes"}}}}',
  ]) {
    applyApiConfig(sCfg, JSON.parse(evilJson));
    assert.equal(({} as any).polluted, undefined, `Object.prototype not polluted by ${evilJson}`);
    assert.equal((sCfg as any).polluted, undefined, "target itself not polluted");
  }
});


const SECRET = "sessionsecret";
const signed = signSession("admin", SECRET);
await test("session cookie sign/verify/tamper/expiry", async () => {
  // Mirror web.ts's key derivation (secret + password binding) so we can forge a cookie with a
  // chosen issued-at. Default binding "" matches an unbound signSession/verifySession.
  const mkMac = (encPayload: string, pw = "") => {
    const key = createHmac("sha256", SECRET).update("pw\0").update(pw).digest();
    return createHmac("sha256", key).update(encPayload).digest("base64url");
  };
  const forge = (rawPayload: string, pw = "") => {
    const enc = Buffer.from(rawPayload).toString("base64url");
    return `${enc}.${mkMac(enc, pw)}`;
  };

  assert.equal(verifySession(signed, SECRET), "admin", "cookie round-trips the username");
  assert.equal(verifySession(signed, "othersecret"), null, "wrong secret rejected");
  // Flip the MAC's FIRST char to a different one. The last base64url char of a 32-byte HMAC
  // carries only 4 significant bits, so flipping it can land on an equivalent encoding that
  // still verifies (an intermittent failure since the MAC changes every run); the first char
  // carries a full 6 bits, so a distinct char always yields distinct decoded bytes.
  const macAt = signed.lastIndexOf(".") + 1;
  const tampered = signed.slice(0, macAt) + (signed[macAt] === "A" ? "B" : "A") + signed.slice(macAt + 1);
  assert.equal(verifySession(tampered, SECRET), null, "tampered signature rejected");
  const originalMac = signed.slice(signed.lastIndexOf(".") + 1);
  assert.equal(verifySession(`${Buffer.from(`root|${Date.now()}`).toString("base64url")}.${originalMac}`, SECRET), null, "tampered payload rejected");
  assert.equal(verifySession("nodot", SECRET), null, "malformed cookie rejected");
  assert.equal(verifySession(forge("admin|not-a-number"), SECRET), null, "non-finite issued-at rejected");

  assert.equal(verifySession(forge(`admin|${Date.now() - 31 * 24 * 60 * 60 * 1000}`), SECRET), null, "expired session rejected");
  assert.equal(verifySession(forge(`admin|${Date.now() - 24 * 60 * 60 * 1000}`), SECRET), "admin", "1-day-old session still valid");

  assert.equal(verifySession(signSession("admin", SECRET, "pw-A"), SECRET, "pw-B"), null, "session signed under a different password is rejected");
});


const webReq = (cookie?: string) => ({ headers: cookie ? { cookie } : {} }) as unknown as IncomingMessage;
const webCfg = (u: string, p: string): Config => ({ web: { username: u, password: p, sessionSecret: SECRET } }) as unknown as Config;

await test("sessionUser gating (parseCookies/webConfigured/fail-closed/rotation)", async () => {
  assert.deepEqual(parseCookies("a=1; soloist_session=xyz"), { a: "1", soloist_session: "xyz" }, "cookie header parsed");
  assert.deepEqual(parseCookies(undefined), {}, "no cookie header -> empty");

  assert.equal(webConfigured(webCfg("admin", "pw")), true, "creds set -> configured");
  assert.equal(webConfigured(webCfg("", "")), false, "creds unset -> not configured");
  assert.equal(webConfigured(webCfg("admin", "")), false, "half-set creds -> not configured");

  const cfgSet = webCfg("admin", "pw");
  assert.equal(sessionUser(webReq(`${SESSION_COOKIE}=${signSession("admin", SECRET, "pw")}`), cfgSet), "admin", "valid cookie -> user");
  assert.equal(sessionUser(webReq(`${SESSION_COOKIE}=${signSession("admin", "wrong", "pw")}`), cfgSet), null, "bad-secret cookie -> null");
  assert.equal(sessionUser(webReq(`${SESSION_COOKIE}=${signSession("mallory", SECRET, "pw")}`), cfgSet), null, "cookie for other user -> null");
  assert.equal(sessionUser(webReq(), cfgSet), null, "no cookie -> null");
  assert.equal(sessionUser(webReq(`${SESSION_COOKIE}=${signSession("admin", SECRET, "pw")}`), webCfg("", "")), null, "fail-closed: unset creds reject valid cookie");

  assert.equal(sessionUser(webReq(`${SESSION_COOKIE}=${signSession("admin", SECRET, "old-pw")}`), webCfg("admin", "new-pw")), null, "password change revokes existing session");
});


const meta = (over: Partial<import("./hub.js").ClientMeta> = {}): import("./hub.js").ClientMeta =>
  ({ id: "id", remoteAddr: "127.0.0.1", tier: "control", auth: "auth-token", connectedAt: 0, userAgent: "ua", ...over });

await test("Hub read-only drop + state replay, against a real in-process upstream", async () => {
  const upstream = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(upstream, "listening");
  const port = (upstream.address() as { port: number }).port;
  const gotUpstream: string[] = [];
  upstream.on("connection", (ws) => ws.on("message", (d: RawData) => gotUpstream.push(d.toString())));

  const hub = new SoloistHub(`ws://127.0.0.1:${port}`);
  void hub.run();
  const [upstreamConn] = (await once(upstream, "connection")) as [WebSocket];

  // Wait until the hub has cached the frame before registering a client to read the replay,
  // rather than betting a fixed sleep is long enough (TEST-H3). onUpstream caches into
  // latestState before invoking observers, so an observer firing proves the frame is cached.
  let cached = false;
  hub.observe(() => { cached = true; });
  upstreamConn.send('{"type":"playback_state","playing":true}');
  for (let i = 0; i < 400 && !cached; i++) await new Promise((r) => setTimeout(r, 5));

  const fake = () => ({ readyState: WebSocket.OPEN, sent: [] as unknown[], send(d: unknown) { this.sent.push(d); } });

  const ro = fake();
  hub.register(ro as unknown as WebSocket, meta({ tier: "readonly", auth: "readonly-token" }));
  assert.deepEqual(ro.sent, ['{"type":"playback_state","playing":true}'], "read-only client gets state replay on connect");
  await hub.forward(ro as unknown as WebSocket, Buffer.from('{"type":"command","command":"pause"}') as unknown as RawData, false);

  const ctrl = fake();
  hub.register(ctrl as unknown as WebSocket, meta());
  assert.deepEqual(ctrl.sent, ['{"type":"playback_state","playing":true}'], "control client gets state replay on connect");
  await hub.forward(ctrl as unknown as WebSocket, Buffer.from('{"type":"command","command":"play"}') as unknown as RawData, false);
  // Poll until the forwarded frame lands upstream instead of a fixed settle sleep (TEST-H3).
  for (let i = 0; i < 400 && gotUpstream.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
  // Frames reach upstream in send order, so a leaked read-only "pause" would land before
  // "play"; the extra settle catches one that somehow lands after.
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(gotUpstream, ['{"type":"command","command":"play"}'], "control frame forwarded; read-only frame never reaches upstream");

  hub.stop();
  upstream.close();
});


await test("reconnectLoop heartbeat drops a connection that stops answering pings", async () => {
  const silent = new WebSocketServer({ host: "127.0.0.1", port: 0, autoPong: false });
  await once(silent, "listening");
  const port = (silent.address() as { port: number }).port;
  let stopped = false;
  let settled = 0;
  const loop = reconnectLoop({
    backoffBase: 60, backoffMax: 60, heartbeatMs: 20,
    isStopped: () => stopped,
    getWake: () => ({ promise: new Promise<void>(() => {}) }),
    shouldDial: () => true,
    connect: () => new WebSocket(`ws://127.0.0.1:${port}`),
    onOpen() {}, onMessage() {}, onError() {},
    onSettled: () => { settled++; stopped = true; },
  });
  for (let i = 0; i < 200 && !settled; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(settled, 1, "unanswered ping terminates the socket");
  await loop;
  silent.close();
});

await test("Hub holds off dialing until Soloist is running", async () => {
  const upstream = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(upstream, "listening");
  const port = (upstream.address() as { port: number }).port;
  let connections = 0;
  upstream.on("connection", () => connections++);

  const control = new SoloistControl();
  const hub = new SoloistHub(`ws://127.0.0.1:${port}`, control);
  void hub.run();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(connections, 0, "parked (waiting): no dial");

  control.setState("running");
  for (let i = 0; i < 200 && !hub.upstreamConnected; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(hub.upstreamConnected, true, "running: dials promptly on state change");

  hub.stop();
  upstream.close();
});

await test("Hub getters + buildProxyStatus summary", async () => {
  const RAWTOK = "CONTROL-SECRET-RAW";
  const cfg = authCfg(RAWTOK, "RO-RAW");
  assert.deepEqual(resolveAuth(req({ authorization: `Bearer ${RAWTOK}` }, "/"), cfg), { tier: "control", auth: "auth-token" }, "control token -> auth-token enum");
  assert.deepEqual(resolveAuth(req({ authorization: `Bearer RO-RAW` }, "/"), cfg), { tier: "readonly", auth: "readonly-token" }, "readonly token -> readonly-token enum");
  assert.deepEqual(resolveAuth(req({}, "/"), cfg), { tier: "none", auth: null }, "no creds -> none/null");
  const wc = authCfg(RAWTOK, "RO-RAW", { username: "admin", password: "pw", sessionSecret: AUTH_SECRET });
  assert.deepEqual(resolveAuth(req({ cookie: `${SESSION_COOKIE}=${signSession("admin", AUTH_SECRET, "pw")}` }, "/"), wc), { tier: "control", auth: "session-cookie" }, "cookie -> session-cookie enum");
  // A bogus token alongside a valid cookie still resolves to session-cookie, so the
  // upgrade handler's same-origin gate (keyed on auth) is not bypassed by a junk token.
  assert.deepEqual(resolveAuth(req({ cookie: `${SESSION_COOKIE}=${signSession("admin", AUTH_SECRET, "pw")}` }, "/?token=garbage"), wc), { tier: "control", auth: "session-cookie" }, "bogus token + cookie -> session-cookie (CSWSH gate stays armed)");

  const hub = new SoloistHub("ws://127.0.0.1:1");
  assert.equal(hub.upstreamConnected, false, "upstream not connected");
  assert.equal(hub.loggedIn(), null, "loggedIn() is null while upstream is down");
  assert.equal(hub.clientCount(), 0, "no clients yet");
  const fakeWs = { readyState: WebSocket.OPEN, send() {} };
  hub.register(fakeWs as unknown as WebSocket, meta({ id: "c1", remoteAddr: "10.0.0.5", tier: "readonly", auth: "readonly-token", connectedAt: 123, userAgent: "TestUA" }));
  assert.equal(hub.clientCount(), 1, "one client registered");
  const list = hub.clientList();
  assert.equal(list.length, 1, "clientList has one entry");
  assert.deepEqual(list[0], { id: "c1", remoteAddr: "10.0.0.5", tier: "readonly", auth: "readonly-token", connectedAt: 123, userAgent: "TestUA" }, "clientList entry is the full ClientMeta");
  assert.ok(!JSON.stringify(list).includes(RAWTOK), "raw token never stored in client metadata");
  hub.stop();

  const hub2 = new SoloistHub("ws://127.0.0.1:1");
  const history = new WebhookHistory();
  const relay = { enabled: true, connected: false, lastConnectAt: null, lastError: "boom" };
  const control = new SoloistControl();
  control.setState("running");

  const empty = buildProxyStatus(hub2, relay, history, control);
  assert.equal(empty.webhook, null, "no webhook history -> null summary");
  assert.deepEqual(empty.soloist, { state: "running", upstream: false, loggedIn: null }, "soloist snapshot");
  assert.equal(empty.clients, 0, "no downstream clients");
  assert.equal(empty.relay, relay, "relay status passed straight through");
  assert.equal(buildProxyStatus(hub2, relay, history).soloist.state, null, "no control -> state null");

  const delivery: WebhookDelivery = {
    at: 1000, type: "now_playing", url: "http://hook.example/deliver", status: 200, durationMs: 5,
    reqHeaders: { authorization: "Bearer ***", "x-token": "REQSECRET" },
    respHeaders: { "content-type": "application/json" },
    respBody: "RESPSECRETBODY", error: null,
  };
  history.record(delivery);
  const s = buildProxyStatus(hub2, relay, history, control);
  assert.deepEqual(s.webhook, { at: 1000, type: "now_playing", status: 200, ok: true }, "compact 4-field summary");
  assertNoLeak("proxy_status webhook summary", s, ["REQSECRET", "RESPSECRETBODY", "hook.example", "application/json"]);

  history.record({ ...delivery, at: 2000, status: 500 });
  assert.equal(buildProxyStatus(hub2, relay, history, control).webhook?.ok, false, "5xx -> not ok");
  history.record({ ...delivery, at: 3000, status: null, error: "timeout" });
  assert.deepEqual(buildProxyStatus(hub2, relay, history, control).webhook, { at: 3000, type: "now_playing", status: null, ok: false }, "network error -> status null, not ok");
  hub2.stop();
});


await test("wire contract is single-sourced", () => {
  assert.strictEqual(DEBUG_STREAMS, WIRE_DEBUG_STREAMS, "appcontrol re-exports the shared DEBUG_STREAMS, not a hand-copied fork");
  const relay = { enabled: false, connected: false, lastConnectAt: null, lastError: null };
  const status: ProxyStatus = buildProxyStatus(new SoloistHub("ws://127.0.0.1:1"), relay, new WebhookHistory());
  assert.deepEqual(Object.keys(status).sort(), ["clients", "icecast", "relay", "soloist", "webhook"], "ProxyStatus carries exactly the five wire fields");
  assert.equal(status.icecast, null, "no Icecast status outside Docker");
  assert.deepEqual(Object.keys(status.soloist).sort(), ["loggedIn", "state", "upstream"], "soloist sub-shape matches the client contract");
});


await test("appControlAllowed session+same-host gate", async () => {
  const cfg = authCfg(CT, RT, { username: "admin", password: "pw", sessionSecret: AUTH_SECRET });
  const cookie = `${SESSION_COOKIE}=${signSession("admin", AUTH_SECRET, "pw")}`;
  assert.equal(appControlAllowed(req({ cookie, origin: "http://host:8687", host: "host:8687" }), cfg), true, "session cookie + same host accepted");
  assert.equal(appControlAllowed(req({ cookie, origin: "https://host:8687", host: "host:8687" }), cfg), true, "scheme mismatch is not a rejection");
  assert.equal(appControlAllowed(req({ authorization: `Bearer ${CT}`, origin: "http://host:8687", host: "host:8687" }), cfg), false, "token-only (no session cookie) rejected");
  assert.equal(appControlAllowed(req({ cookie, origin: "http://evil.example", host: "host:8687" }), cfg), false, "host mismatch rejected");
  assert.equal(appControlAllowed(req({ cookie, host: "host:8687" }), cfg), false, "missing Origin rejected");
  assert.equal(appControlAllowed(req({ cookie, origin: "::bad::", host: "host:8687" }), cfg), false, "malformed Origin rejected");
});


await test("AppControl Debug Subscriber (seed/subscribe/backpressure/logout/recheck/cookieless)", async () => {
  const webCfg = { username: "admin", password: "pw", sessionSecret: AUTH_SECRET };
  const cfg = authCfg(CT, RT, webCfg);
  const cookie = `${SESSION_COOKIE}=${signSession("admin", AUTH_SECRET, "pw")}`;

  type FakeWs = {
    readyState: number; bufferedAmount: number; sent: string[]; closed: { code: number; reason: string } | null;
    on(ev: string, fn: (...a: any[]) => void): FakeWs; emit(ev: string, ...a: any[]): void;
    send(d: string): void; close(code: number, reason: string): void;
  };
  const fakeWs = (): FakeWs => {
    const ls: Record<string, ((...a: any[]) => void)[]> = {};
    return {
      readyState: WebSocket.OPEN, bufferedAmount: 0, sent: [], closed: null,
      on(ev, fn) { (ls[ev] ??= []).push(fn); return this; },
      emit(ev, ...a) { (ls[ev] ?? []).forEach((f) => f(...a)); },
      send(d) { this.sent.push(d); },
      close(code, reason) { this.closed = { code, reason }; this.readyState = WebSocket.CLOSED; },
    };
  };

  const acSeed = new AppControl(cfg);
  acSeed.onSubscribe((stream, send) => {
    if (stream === "frame") throw new Error("boom"); // isolated: must not stop clients being seeded
    send({ snapshot: stream });
  });
  const seedWs = fakeWs();
  acSeed.register(seedWs as unknown as WebSocket, cookie);
  seedWs.emit("message", buf(JSON.stringify({ type: "subscribe", streams: ["frame", "clients"] })), false);
  assert.deepEqual(seedWs.sent, [JSON.stringify({ stream: "clients", data: { snapshot: "clients" } })], "clients seeded once; frame hook throw isolated");
  seedWs.emit("message", buf(JSON.stringify({ type: "subscribe", streams: ["clients"] })), false);
  assert.equal(seedWs.sent.length, 1, "repeat subscribe re-fires no snapshot");
  await acSeed.stop();

  const ac = new AppControl(cfg);

  const a = fakeWs();
  ac.register(a as unknown as WebSocket, cookie);
  assert.equal(ac.count(), 1, "one debug subscriber registered");
  a.emit("message", buf(JSON.stringify({ type: "subscribe", streams: ["frame", "nope", "clients"] })), false);
  a.emit("message", buf(JSON.stringify({ type: "subscribe", streams: ["frame"] })), false);
  ac.publish("frame", { n: 1 });
  assert.deepEqual(a.sent, [JSON.stringify({ stream: "frame", data: { n: 1 } })], "frame delivered once (idempotent subscribe, no duplicate send)");
  ac.publish("proxy_status", { up: true });
  assert.equal(a.sent.length, 1, "not delivered a stream it never subscribed to");

  a.emit("message", buf("not json"), false);
  a.emit("message", buf(JSON.stringify({ type: "subscribe", streams: ["proxy_status"] })), true);
  a.emit("message", buf(JSON.stringify({ type: "command", command: "play" })), false);
  ac.publish("proxy_status", { up: true });
  assert.equal(a.sent.length, 1, "binary subscribe ignored; malformed/command frames inert");

  a.bufferedAmount = BUFFER_DROP_BYTES + 1;
  a.emit("message", buf(JSON.stringify({ type: "subscribe", streams: ["clients"] })), false);
  ac.publish("frame", { n: 2 });
  assert.equal(a.sent.length, 1, "frame update dropped under buffer pressure");
  ac.publish("clients", []);
  assert.equal(a.sent.length, 2, "non-frame stream still flows under drop threshold");
  a.bufferedAmount = BUFFER_CLOSE_BYTES + 1;
  ac.publish("frame", { n: 3 });
  assert.deepEqual(a.closed, { code: 1013, reason: "slow consumer" }, "hopeless slow consumer closed");
  assert.equal(ac.count(), 0, "closed subscriber removed");

  const hub = new SoloistHub("ws://127.0.0.1:1");
  const b = fakeWs();
  ac.register(b as unknown as WebSocket, cookie);
  assert.equal(ac.count(), 1, "debug subscriber counted by AppControl");
  assert.equal(hub.clientCount(), 0, "debug subscriber excluded from the Client Count");
  hub.stop();

  ac.closeForRequest(req({ cookie }));
  assert.deepEqual(b.closed, { code: 1008, reason: "logged out" }, "logout closed the matching subscriber");
  assert.equal(ac.count(), 0, "logged-out subscriber removed");

  const c = fakeWs();
  ac.register(c as unknown as WebSocket, cookie);
  ac.recheck();
  assert.equal(c.closed === null, true, "valid session survives re-check");
  webCfg.password = "rotated";
  ac.recheck();
  assert.equal(c.closed?.code, 1008, "re-check closes a session revoked by password rotation");

  // A registration with no session cookie is refused outright (defence in depth: the upgrade
  // gate already requires one, but register never trusts a cookieless socket).
  const acC = new AppControl(cfg);
  let closedC: number | null = null;
  const wsC = { readyState: WebSocket.OPEN, on() { return this; }, close(code: number) { closedC = code; } };
  acC.register(wsC as unknown as WebSocket, "");
  assert.equal(acC.count(), 0, "no subscriber registered without a session cookie");
  assert.equal(closedC, 1008, "cookieless socket closed 1008");
  assert.equal(sessionFingerprint(""), null, "empty cookie has no fingerprint");
  assert.equal(DEBUG_STREAMS.includes("frame"), true, "fixed stream set includes frame");
  await acC.stop();

  await ac.stop();
});


await test("AppControl real-socket round-trip + oversized frame closed safely", async () => {
  const cfg = authCfg(CT, RT, { username: "admin", password: "pw", sessionSecret: AUTH_SECRET });
  const cookie = `${SESSION_COOKIE}=${signSession("admin", AUTH_SECRET, "pw")}`;
  const ac = new AppControl(cfg);
  const server = createServer();
  server.on("upgrade", (r, socket, head) => {
    if (appControlAllowed(r, cfg)) ac.handleUpgrade(r, socket, head);
    else socket.destroy();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as { port: number }).port;

  const client = new WebSocket(`ws://127.0.0.1:${port}${APP_CONTROL_PATH}`, {
    headers: { cookie, origin: `http://127.0.0.1:${port}` },
  });
  await once(client, "open");
  for (let i = 0; i < 100 && ac.count() === 0; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(ac.count(), 1, "real upgrade registered a debug subscriber");

  client.send(JSON.stringify({ type: "subscribe", streams: ["proxy_status"] }));
  const gotMsg = once(client, "message");
  let received: RawData | undefined;
  for (let i = 0; i < 400 && !received; i++) {
    ac.publish("proxy_status", { ok: true });
    received = await Promise.race([
      gotMsg.then((m) => (m as [RawData])[0]),
      new Promise<undefined>((r) => setTimeout(() => r(undefined), 5)),
    ]);
  }
  assert.ok(received, "subscribed client received a published frame");
  assert.deepEqual(JSON.parse(received.toString()), { stream: "proxy_status", data: { ok: true } }, "published frame arrives over the real socket");

  const closed = once(client, "close");
  client.send("x".repeat(APP_CONTROL_MAX_PAYLOAD + 100));
  const [code] = (await closed) as [number];
  assert.equal(code, 1009, "oversized frame closed with 1009 (message too big)");
  for (let i = 0; i < 100 && ac.count() !== 0; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(ac.count(), 0, "subscriber removed after the oversized-frame close");

  await ac.stop();
  server.close();
});


await test("AppControl.stop() clears the interval, terminates subscribers, and awaits server close", async () => {
  const cfg = authCfg(CT, RT, { username: "admin", password: "pw", sessionSecret: AUTH_SECRET });
  const cookie = `${SESSION_COOKIE}=${signSession("admin", AUTH_SECRET, "pw")}`;
  const ac = new AppControl(cfg);
  let closed: { code: number; reason: string } | null = null;
  const ws = {
    readyState: WebSocket.OPEN,
    on() { return this; },
    close(code: number, reason: string) { closed = { code, reason }; },
  };
  ac.register(ws as unknown as WebSocket, cookie); // registering a subscriber arms the re-check interval
  assert.equal(ac.count(), 1, "subscriber registered");
  await ac.stop();
  assert.deepEqual(closed, { code: 1001, reason: "shutting down" }, "subscriber socket terminated on stop");
  assert.equal(ac.count(), 0, "no subscribers after stop");
  await ac.stop(); // idempotent: a second stop (interval already cleared, no subscribers) still resolves
});


await test("makeServer App-Control lifecycle: logout-close + close teardown", async () => {
  const prevDocker = isDockerMode();
  setDockerMode(false); // no PipeWire fan-out / sink polling under test
  const dir = tempDir("lifecycle-");
  const cfgPath = join(dir, "config.yaml");
  const cfg = defaultConfig();
  cfg.web.username = "admin";
  cfg.web.password = "pw";
  cfg.web.sessionSecret = AUTH_SECRET;
  cfg.soloistWs = "127.0.0.1:1"; // upstream is unreachable; the Hub retries until close() stops it
  const { running, port } = await makeServerOnFreePort(cfg, cfgPath);
  const cookie = `${SESSION_COOKIE}=${signSession("admin", AUTH_SECRET, "pw")}`;
  const connect = async () => {
    const client = new WebSocket(`ws://127.0.0.1:${port}${APP_CONTROL_PATH}`, {
      headers: { cookie, origin: `http://127.0.0.1:${port}` },
    });
    await once(client, "open");
    for (let i = 0; i < 100 && running.appControl.count() === 0; i++) await new Promise((r) => setTimeout(r, 5));
    return client;
  };
  try {
    const c1 = await connect();
    assert.equal(running.appControl.count(), 1, "debug subscriber connected");
    const c1Closed = once(c1, "close");
    const res = await fetch(`http://127.0.0.1:${port}/logout`, { method: "POST", headers: { cookie }, redirect: "manual" });
    assert.equal(res.status, 302, "logout redirects to /login");
    const [logoutCode] = (await c1Closed) as [number];
    assert.equal(logoutCode, 1008, "App-Control socket closed with 1008 (logged out)");
    for (let i = 0; i < 100 && running.appControl.count() !== 0; i++) await new Promise((r) => setTimeout(r, 5));
    assert.equal(running.appControl.count(), 0, "no debug subscribers after logout");

    const c2 = await connect();
    assert.equal(running.appControl.count(), 1, "debug subscriber connected before close");
    const c2Closed = once(c2, "close");
    await running.close();
    await c2Closed;
    assert.equal(running.appControl.count(), 0, "no debug subscribers after close");
    const dead = new WebSocket(`ws://127.0.0.1:${port}/`);
    await assert.rejects(once(dead, "open"), "server no longer accepts connections after close");
  } finally {
    setDockerMode(prevDocker);
    rmSync(dir, { recursive: true, force: true });
  }
});


await test("makeServer / upgrade gate: 401 without auth, 403 for a cross-origin cookie", async () => {
  const prevDocker = isDockerMode();
  setDockerMode(false);
  const dir = tempDir("gate-");
  const cfgPath = join(dir, "config.yaml");
  const cfg = defaultConfig();
  cfg.web.username = "admin";
  cfg.web.password = "pw";
  cfg.web.sessionSecret = AUTH_SECRET;
  cfg.soloistWs = "127.0.0.1:1";
  const { running, port } = await makeServerOnFreePort(cfg, cfgPath);
  const cookie = `${SESSION_COOKIE}=${signSession("admin", AUTH_SECRET, "pw")}`;
  const status = async (headers: Record<string, string>): Promise<number> => {
    const c = new WebSocket(`ws://127.0.0.1:${port}/`, { headers });
    c.on("error", () => {});
    const [, res] = (await Promise.race([once(c, "unexpected-response"), once(c, "open").then(() => [null, { statusCode: 101 }])])) as [unknown, { statusCode: number }];
    c.terminate();
    return res.statusCode;
  };
  try {
    assert.equal(await status({}), 401, "no token, no cookie -> 401");
    assert.equal(await status({ cookie, origin: "http://evil.example" }), 403, "session cookie from another origin -> 403");
    assert.equal(await status({ cookie, origin: `http://127.0.0.1:${port}` }), 101, "same-origin session cookie upgrades");
  } finally {
    await running.close();
    setDockerMode(prevDocker);
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("integration purity: diagnostics stay on App-Control; genuine frames reach / and Relay verbatim", async () => {
  const prevDocker = isDockerMode();
  setDockerMode(false);
  const dir = tempDir("purity-");
  const cfgPath = join(dir, "config.yaml");

  const upstream = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  const relaySrv = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await Promise.all([once(upstream, "listening"), once(relaySrv, "listening")]);
  const upPort = (upstream.address() as { port: number }).port;
  const relayPort = (relaySrv.address() as { port: number }).port;

  const gotRelay: string[] = [];
  // makeServer's Hub/Relay dial these during construction, so capture the connections with
  // listeners armed up front — an `await once(...)` after makeServer would miss the event.
  const upReady = new Promise<WebSocket>((res) => upstream.once("connection", res));
  const relayReady = new Promise<void>((res) => relaySrv.once("connection", () => res()));
  relaySrv.on("connection", (ws) => ws.on("message", (d: RawData) => gotRelay.push(d.toString())));

  let hookHit = false;
  const hookSrv = createServer((_req, res) => { hookHit = true; res.writeHead(200, { "content-type": "text/plain" }).end("ok"); });
  await new Promise<void>((r) => hookSrv.listen(0, "127.0.0.1", () => r()));
  const hookPort = (hookSrv.address() as { port: number }).port;

  const cfg = defaultConfig();
  cfg.web.username = "admin";
  cfg.web.password = "pw";
  cfg.web.sessionSecret = AUTH_SECRET;
  cfg.proxy.token = CT;
  cfg.soloistWs = `127.0.0.1:${upPort}`;
  cfg.relay.url = `ws://127.0.0.1:${relayPort}`;
  cfg.relay.authorization = "";
  cfg.webhooks.defaultUrl = `http://127.0.0.1:${hookPort}/hook`;
  cfg.webhooks.delayMs = 0;

  const { running, port } = await makeServerOnFreePort(cfg, cfgPath);
  const upConn = await upReady;
  await relayReady;

  const cookie = `${SESSION_COOKIE}=${signSession("admin", AUTH_SECRET, "pw")}`;
  // Debug Subscriber (App-Control) + Downstream Client (`/`); closed in finally before
  // running.close(), since server.close() blocks on any still-open inbound socket.
  const debug = new WebSocket(`ws://127.0.0.1:${port}${APP_CONTROL_PATH}`, {
    headers: { cookie, origin: `http://127.0.0.1:${port}` },
  });
  const down = new WebSocket(`ws://127.0.0.1:${port}/`, { headers: { authorization: `Bearer ${CT}` } });
  try {
    const debugMsgs: { stream: string; data: unknown }[] = [];
    debug.on("message", (d: RawData) => debugMsgs.push(JSON.parse(d.toString())));
    await once(debug, "open");
    debug.send(JSON.stringify({ type: "subscribe", streams: [...DEBUG_STREAMS] }));
    for (let i = 0; i < 100 && running.appControl.count() === 0; i++) await new Promise((r) => setTimeout(r, 5));

    // Downstream Client on `/` (control tier via token) connected before any frame, so it
    // receives exactly what is broadcast afterwards (no cached-state replay in play).
    const gotDownstream: string[] = [];
    down.on("message", (d: RawData) => gotDownstream.push(d.toString()));
    await once(down, "open");
    for (let i = 0; i < 100 && running.hub.clientCount() === 0; i++) await new Promise((r) => setTimeout(r, 5));

    const streamsSeen = () => new Set(debugMsgs.map((m) => m.stream));
    const liveWebhook = () => debugMsgs.some((m) => m.stream === "webhooks" && !Array.isArray(m.data));
    // The outbound mirror drops frames while the proxy's Relay socket isn't OPEN, so wait for a
    // proxy_status showing the Relay connected before emitting the frame (bounded, like the rest).
    const relayUp = () => debugMsgs.some((m) => m.stream === "proxy_status" && (m.data as { relay?: { connected?: boolean } }).relay?.connected === true);
    for (let i = 0; i < 200 && !relayUp(); i++) await new Promise((r) => setTimeout(r, 10));

    const GENUINE = '{"type":"track_changed","item":{"uri":"spotify:x"}}';
    upConn.send(GENUINE);

    for (let i = 0; i < 300; i++) {
      if (gotDownstream.length && gotRelay.length && DEBUG_STREAMS.every((s) => streamsSeen().has(s)) && liveWebhook()) break;
      await new Promise((r) => setTimeout(r, 10));
    }

    assert.deepEqual(gotDownstream, [GENUINE], "Downstream `/` client receives only the genuine frame, verbatim");
    assert.deepEqual(gotRelay, [GENUINE], "Relay Server receives only the genuine frame, verbatim");
    for (const raw of [...gotDownstream, ...gotRelay]) {
      assert.ok(!("stream" in JSON.parse(raw)), `no diagnostic envelope leaked to / or Relay: ${raw}`);
    }

    for (const s of DEBUG_STREAMS) assert.ok(streamsSeen().has(s), `Debug Subscriber received the ${s} diagnostic`);
    assert.ok(hookHit, "the genuine frame fired the webhook");
    assert.ok(liveWebhook(), "a live webhook delivery reached the App-Control socket");
  } finally {
    debug.terminate();
    down.terminate();
    await running.close();
    upstream.close();
    relaySrv.close();
    hookSrv.close();
    setDockerMode(prevDocker);
    rmSync(dir, { recursive: true, force: true });
  }
});


await test("Relay bridge republishes frames", async () => {
  const upstream = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  const relaySrv = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await Promise.all([once(upstream, "listening"), once(relaySrv, "listening")]);
  const upPort = (upstream.address() as { port: number }).port;
  const relayPort = (relaySrv.address() as { port: number }).port;

  const gotUpstream: string[] = [];
  upstream.on("connection", (ws) => ws.on("message", (d: RawData) => gotUpstream.push(d.toString())));
  const gotRelay: string[] = [];
  let relayConn: WebSocket | null = null;
  relaySrv.on("connection", (ws) => { relayConn = ws; ws.on("message", (d: RawData) => gotRelay.push(d.toString())); });

  const hub = new SoloistHub(`ws://127.0.0.1:${upPort}`);
  void hub.run();
  const [upConn] = (await once(upstream, "connection")) as [WebSocket];

  const relayCfg = { relay: { url: `ws://127.0.0.1:${relayPort}`, authorization: "" } } as unknown as Config;
  const relay = new SoloistRelay(hub, relayCfg);
  void relay.run();
  await once(relaySrv, "connection");
  // Poll until the relay socket reports OPEN before sending, rather than a fixed settle (TEST-H3).
  for (let i = 0; i < 400 && !relay.status.connected; i++) await new Promise((r) => setTimeout(r, 5));

  upConn.send('{"type":"track_changed","item":{"uri":"x"}}');
  for (let i = 0; i < 100 && !gotRelay.length; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(gotRelay, ['{"type":"track_changed","item":{"uri":"x"}}'], "Soloist frame republished to Relay Server verbatim");
  assert.equal(relay.status.connected, true, "relay reports connected");
  assert.equal(relay.status.enabled, true, "relay reports enabled");

  relayConn!.send('{"type":"command","command":"pause"}');
  for (let i = 0; i < 100 && !gotUpstream.length; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(gotUpstream, ['{"type":"command","command":"pause"}'], "Relay Server frame forwarded raw upstream");

  relay.stop();
  hub.stop();
  upstream.close();
  relaySrv.close();
});


await test("pusherSubscribe signs private/presence channels like Reverb verifies them", async () => {
  assert.deepEqual(JSON.parse(pusherSubscribe("soloist", "1.2", "", "")), { event: "pusher:subscribe", data: { channel: "soloist" } }, "public channel: no auth");
  const sig = createHmac("sha256", "s3cret").update("1.2:private-soloist").digest("hex");
  assert.deepEqual(JSON.parse(pusherSubscribe("private-soloist", "1.2", "key", "s3cret")), { event: "pusher:subscribe", data: { channel: "private-soloist", auth: `key:${sig}` } }, "private: key:HMAC(socket_id:channel)");
  const pres = JSON.parse(pusherSubscribe("presence-soloist", "1.2", "key", "s3cret")).data;
  const psig = createHmac("sha256", "s3cret").update(`1.2:presence-soloist:${pres.channel_data}`).digest("hex");
  assert.equal(pres.auth, `key:${psig}`, "presence: signature covers channel_data");
  assert.equal(JSON.parse(pres.channel_data).user_id, "soloist-1.2", "presence: user_id set");
});


await test("Relay bridge in Pusher mode (Reverb semantics)", async () => {
  const pWait = async (pred: () => boolean): Promise<void> => {
    for (let i = 0; i < 400 && !pred(); i++) await new Promise((r) => setTimeout(r, 10));
  };
  const upstream = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  const relaySrv = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await Promise.all([once(upstream, "listening"), once(relaySrv, "listening")]);
  const upPort = (upstream.address() as { port: number }).port;
  const relayPort = (relaySrv.address() as { port: number }).port;

  const gotUpstream: string[] = [];
  upstream.on("connection", (ws) => ws.on("message", (d: RawData) => gotUpstream.push(d.toString())));
  const gotRelay: Record<string, unknown>[] = [];
  let relayConn: WebSocket | null = null;
  let dials = 0;
  relaySrv.on("connection", (ws) => {
    dials++;
    relayConn = ws;
    ws.on("message", (d: RawData) => gotRelay.push(JSON.parse(d.toString())));
    ws.send(JSON.stringify({ event: "pusher:connection_established", data: JSON.stringify({ socket_id: "1.2", activity_timeout: 30 }) }));
  });

  const hub = new SoloistHub(`ws://127.0.0.1:${upPort}`);
  void hub.run();
  const [upConn] = (await once(upstream, "connection")) as [WebSocket];

  const cfg = defaultConfig();
  cfg.relay.url = `ws://127.0.0.1:${relayPort}`;
  cfg.relay.pusher = true;
  cfg.relay.channel = "private-soloist";
  cfg.relay.appKey = "key";
  cfg.relay.appSecret = "s3cret";
  const relay = new SoloistRelay(hub, cfg);
  const running = relay.run();
  try {
    await pWait(() => gotRelay.length > 0);
    const authSig = createHmac("sha256", "s3cret").update("1.2:private-soloist").digest("hex");
    assert.deepEqual(gotRelay.shift(), { event: "pusher:subscribe", data: { channel: "private-soloist", auth: `key:${authSig}` } }, "signed subscribe using the socket_id from connection_established");

    upConn.send('{"type":"paused"}');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(gotRelay.length, 0, "nothing published before subscription_succeeded");

    relayConn!.send(JSON.stringify({ event: "pusher_internal:subscription_succeeded", channel: "private-soloist", data: "{}" }));
    await pWait(() => relay.status.connected);
    await new Promise((r) => setTimeout(r, 20));
    upConn.send('{"type":"track_changed","item":{"uri":"x"}}');
    await pWait(() => gotRelay.length > 0);
    assert.deepEqual(gotRelay.shift(), { event: "client-track_changed", channel: "private-soloist", data: { type: "track_changed", item: { uri: "x" } } }, "frame wrapped as a client- event on the channel");

    relayConn!.send(JSON.stringify({ event: "pusher:ping" }));
    await pWait(() => gotRelay.length > 0);
    assert.deepEqual(gotRelay.shift(), { event: "pusher:pong" }, "answers pusher:ping");

    relayConn!.send(JSON.stringify({ event: "pusher:error", data: JSON.stringify({ code: 4009, message: "The client is not a member of the specified channel." }) }));
    await pWait(() => relay.status.lastError !== null);
    assert.equal(relay.status.lastError, "pusher error 4009: The client is not a member of the specified channel.", "pusher:error surfaces as lastError");

    relayConn!.send(JSON.stringify({ event: "client-command", channel: "other", data: { type: "command", command: "skip" } }));
    relayConn!.send(JSON.stringify({ event: "App\\Events\\Pause", channel: "private-soloist", data: '{"type":"command","command":"pause"}' }));
    relayConn!.send(JSON.stringify({ event: "client-command", channel: "private-soloist", data: { type: "command", command: "play" } }));
    await pWait(() => gotUpstream.length >= 2);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(gotUpstream, ['{"type":"command","command":"pause"}', '{"type":"command","command":"play"}'], "channel event data unwrapped upstream; other channels ignored");

    cfg.relay.appSecret = "";
    relay.apply();
    await pWait(() => relay.status.lastError === "Private and presence channels need the app key and secret");
    assert.equal(relay.status.connected, false, "private channel without secret -> not connected");
    cfg.relay.channel = "";
    relay.apply();
    await pWait(() => relay.status.lastError === "Pusher mode needs a channel");
    assert.equal(relay.status.connected, false, "no channel -> not connected");
    assert.equal(dials, 1, "misconfigured -> never re-dials");
  } finally {
    relay.stop();
    await running;
    hub.stop();
    upstream.close();
    relaySrv.close();
  }
});


await test("buildArgv Soloist command line", async () => {
  const base = { soloist: { deviceName: "d", apiKey: "k", dataDir: "/data", extraArgs: [], pipewireDevice: "" }, soloistWs: "127.0.0.1:3678" } as unknown as Config;
  assert.deepEqual(
    buildArgv(base),
    ["-w", "127.0.0.1:3678", "--device-name", "d", "--api-key", "k", "--data-dir", "/data"],
    "buildArgv renders the Soloist command line",
  );

  // try/finally so a failed assertion can't leak the process-global pin into later tests (TEST-M2).
  try {
    setPipewireDeviceOverride("soloist-sink");
    assert.ok(
      buildArgv(base).join(" ").endsWith("--pipewire-device soloist-sink"),
      "buildArgv appends the Docker pipewire pin when config leaves it empty",
    );
    const pinned = { ...base, soloist: { ...(base as any).soloist, pipewireDevice: "alsa_x" } } as unknown as Config;
    assert.ok(buildArgv(pinned).includes("alsa_x") && !buildArgv(pinned).includes("soloist-sink"),
      "explicit pipewire_device overrides the Docker pin");
  } finally {
    setPipewireDeviceOverride(""); // reset so later assertions see no pin
  }
});

await test("buildEnv pins standalone device with node.dont-fallback and node.linger; Docker and auto untouched", async () => {
  const mk = (d: string) => ({ soloist: { pipewireDevice: d } }) as unknown as Config;
  try {
    assert.equal(buildEnv(mk("")).PIPEWIRE_PROPS, process.env.PIPEWIRE_PROPS, "no device: unchanged");
    assert.match(buildEnv(mk("alsa_x")).PIPEWIRE_PROPS ?? "", /node\.dont-fallback=true/, "standalone device: no fallback");
    const prev = process.env.PIPEWIRE_PROPS;
    try {
      for (const [given, want] of [
        ["{ media.role=Music }", "{ media.role=Music node.dont-fallback=true node.linger=true }"],
        ["media.role=Music", "{ media.role=Music node.dont-fallback=true node.linger=true }"],
        ["  ", "{ node.dont-fallback=true node.linger=true }"],
      ]) {
        process.env.PIPEWIRE_PROPS = given;
        assert.equal(buildEnv(mk("alsa_x")).PIPEWIRE_PROPS, want, `existing ${JSON.stringify(given)}`);
      }
    } finally {
      if (prev === undefined) delete process.env.PIPEWIRE_PROPS;
      else process.env.PIPEWIRE_PROPS = prev;
    }
    setDockerMode(true);
    assert.equal(buildEnv(mk("soloist-sink")).PIPEWIRE_PROPS, process.env.PIPEWIRE_PROPS, "Docker: unchanged");
  } finally {
    setDockerMode(false);
  }
});

const onPath = (bin: string) => (process.env.PATH ?? "").split(":").some((d) => d !== "" && existsSync(join(d, bin)));
const hasPipewire = ["pipewire", "wireplumber", "pw-cli", "pw-cat", "pw-link", "pw-dump", "dbus-daemon"].every(onPath);

async function gatedTest(name: string, ok: boolean, fn: () => Promise<void>) {
  if (!ok) { skipped++; console.log(`SKIP  ${name}`); return; }
  await test(name, fn);
}

await gatedTest("standalone: a vanished chosen sink goes silent (no fallback) and relinks when it returns, against real PipeWire", hasPipewire, async () => {
  const run = mkdtempSync(join(tmpdir(), "pw-"));
  const base: NodeJS.ProcessEnv = { ...process.env, XDG_RUNTIME_DIR: run, DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(run, "bus")}` };
  delete base.PIPEWIRE_PROPS;
  const procs: ChildProcess[] = [];
  const bg = (cmd: string, args: string[], env = base) => {
    const p = spawn(cmd, args, { env, stdio: [cmd === "pw-cat" ? "pipe" : "ignore", "ignore", "ignore"] });
    procs.push(p);
    return p;
  };
  const out = (cmd: string, args: string[]) => new Promise<string>((resolve, reject) => {
    const p = spawn(cmd, args, { env: base, stdio: ["ignore", "pipe", "ignore"] });
    let s = "";
    p.stdout!.on("data", (d) => { s += d; });
    p.on("error", reject);
    p.on("close", () => resolve(s));
  });
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const until = async (what: string, cond: () => Promise<boolean>) => {
    for (let i = 0; i < 40; i++) { if (await cond()) return; await sleep(100); }
    assert.fail(`timed out waiting for ${what}`);
  };
  const linksOf = async (node: string) => {
    const lines = (await out("pw-link", ["-lo"])).split("\n");
    const targets: string[] = [];
    let mine = false;
    for (const l of lines) {
      if (!/^\s/.test(l)) mine = l.startsWith(`${node}:`);
      else if (mine) { const m = /->\s*([^:]+):/.exec(l); if (m) targets.push(m[1]); }
    }
    return [...new Set(targets)];
  };
  const nodeId = async (name: string) => {
    const objs = JSON.parse(await out("pw-dump", [])) as { id: number; info?: { props?: Record<string, unknown> } }[];
    return objs.find((o) => o.info?.props?.["node.name"] === name)?.id;
  };
  const mkSink = (name: string, priority: number) => out("pw-cli", ["create-node", "adapter",
    `{ factory.name=support.null-audio-sink node.name=${name} media.class=Audio/Sink object.linger=true audio.position=[FL FR] priority.session=${priority} }`]);
  const play = (name: string, env: NodeJS.ProcessEnv) =>
    bg("pw-cat", ["-p", "--target", "chosen", "-P", `{ node.name=${name} }`, "--raw", "--format", "s16", "--rate", "48000", "--channels", "2", "-"], env);
  try {
    bg("dbus-daemon", ["--session", `--address=${base.DBUS_SESSION_BUS_ADDRESS}`, "--nofork", "--nopidfile"]);
    await until("the session bus", async () => readdirSync(run).includes("bus"));
    bg("pipewire", []);
    await until("pipewire", async () => readdirSync(run).includes("pipewire-0"));
    bg("wireplumber", []);
    await mkSink("fallback", 2000);
    await mkSink("chosen", 1000);
    await until("both sinks", async () => (await nodeId("chosen")) !== undefined && (await nodeId("fallback")) !== undefined);

    const pinnedEnv = { ...base, PIPEWIRE_PROPS: buildEnv({ soloist: { pipewireDevice: "chosen" } } as unknown as Config).PIPEWIRE_PROPS };
    const pinned = play("pinned", pinnedEnv);
    const control = play("control", base);
    const zeros = Buffer.alloc(48000 * 4);
    const feed = setInterval(() => { for (const p of [pinned, control]) p.stdin?.writable && p.stdin.write(zeros); }, 200);
    pinned.stdin?.on("error", () => {});
    control.stdin?.on("error", () => {});
    try {
      await until("both streams linked to the chosen sink", async () =>
        (await linksOf("pinned")).join() === "chosen" && (await linksOf("control")).join() === "chosen");

      await out("pw-cli", ["destroy", String(await nodeId("chosen"))]);
      await until("the unpinned control stream to fall back", async () => (await linksOf("control")).join() === "fallback");
      assert.deepEqual(await linksOf("pinned"), [], "pinned stream is linked to no sink: silent");
      assert.notEqual(await nodeId("pinned"), undefined, "pinned stream still exists (not destroyed)");
      assert.equal(pinned.exitCode, null, "the player was not stopped");

      await mkSink("chosen", 1000);
      await until("the pinned stream to relink to the returned sink", async () => (await linksOf("pinned")).join() === "chosen");
      assert.equal(pinned.exitCode, null, "relinked without a restart");
    } finally {
      clearInterval(feed);
    }
  } finally {
    for (const p of procs.reverse()) p.kill("SIGKILL");
    rmSync(run, { recursive: true, force: true });
  }
});

// Run mode is explicit (--docker), never inferred from --pipewire-device — so a standalone
// user can pin Soloist's output device without turning on the Docker fan-out (ADR-0015).
await test("run mode is explicit, not inferred from --pipewire-device", async () => {
  assert.equal(isDockerMode(), false, "default is standalone");
  // try/finally so a failed assertion can't leak the docker-mode / pipewire-pin globals (TEST-M2).
  try {
    setPipewireDeviceOverride("hw:0");
    assert.equal(isDockerMode(), false, "a --pipewire-device (standalone output pin) does not imply Docker mode");
    const cfg = { soloist: { deviceName: "d", apiKey: "k", dataDir: "/data", extraArgs: [], pipewireDevice: "" }, soloistWs: "x" } as unknown as Config;
    assert.ok(buildArgv(cfg).join(" ").endsWith("--pipewire-device hw:0"), "standalone --pipewire-device still flows to Soloist argv");
    setDockerMode(true);
    assert.equal(isDockerMode(), true, "--docker turns on Docker mode");
  } finally {
    setDockerMode(false);
    setPipewireDeviceOverride("");
  }
  assert.equal(isDockerMode(), false, "reset to standalone");
});


// ADR-0022: APPLY_STRATEGY is the single source of truth for how each config field takes
// effect. This pins its restart classifications to real behaviour — every restart-soloist
// field must move buildArgv and nothing else; every restart-snapcast field must move
// renderSnapserverConf and nothing else; live/callback/restart-process fields must move
// neither. A field added to buildArgv or the conf renderer without the matching strategy
// fails here. (Table completeness itself is enforced at compile time by satisfies.)
await test("APPLY_STRATEGY matches the real restart detectors", async () => {
  setPipewireDeviceOverride(""); // no Docker pin, so pipewireDevice drives buildArgv directly

  const leaves: { path: string[]; strategy: ApplyStrategy }[] = [];
  for (const [k, v] of Object.entries(APPLY_STRATEGY)) {
    if (typeof v === "string") leaves.push({ path: [k], strategy: v as ApplyStrategy });
    else for (const [k2, v2] of Object.entries(v)) leaves.push({ path: [k, k2], strategy: v2 as ApplyStrategy });
  }

  for (const { path, strategy } of leaves) {
    const base = defaultConfig();
    if (path.join(".") === "listener") base.snapweb = false;
    const mut = structuredClone(base) as Record<string, any>;
    let o: any = mut;
    for (let i = 0; i < path.length - 1; i++) o = o[path[i]];
    const key = path[path.length - 1];
    const v = o[key];
    if (typeof v === "string") o[key] = v + "CHANGED";
    else if (typeof v === "number") o[key] = v + 1;
    else if (typeof v === "boolean") o[key] = !v;
    else if (Array.isArray(v)) o[key] = [...v, "x"];
    else o[key] = { ...v, "x": 1 };

    const argvChanged = JSON.stringify(buildArgv(base)) !== JSON.stringify(buildArgv(mut as unknown as Config));
    const confChanged = renderSnapserverConf(base) !== renderSnapserverConf(mut as unknown as Config);
    assert.equal(argvChanged, strategy === "restart-soloist", `${path.join(".")}: buildArgv sensitivity vs strategy ${strategy}`);
    assert.equal(confChanged, strategy === "restart-snapcast", `${path.join(".")}: snapserver conf sensitivity vs strategy ${strategy}`);
  }
});

await test("SoloistControl pending vs applied", async () => {
  const cfg = { soloist: { deviceName: "d", apiKey: "k", dataDir: "/data", extraArgs: [], pipewireDevice: "" }, soloistWs: "127.0.0.1:3678" } as unknown as Config;
  const control = new SoloistControl();
  assert.equal(control.pendingRestart(cfg), false, "no spawn yet -> not pending");
  control.markApplied(cfg);
  assert.equal(control.pendingRestart(cfg), false, "fresh spawn matches config -> not pending");
  cfg.soloist.deviceName = "renamed";
  assert.equal(control.pendingRestart(cfg), true, "device name change -> pending");
  cfg.soloist.deviceName = "d";
  assert.equal(control.pendingRestart(cfg), false, "reverted change -> not pending");
  cfg.soloistWs = "127.0.0.1:9999";
  assert.equal(control.pendingRestart(cfg), true, "soloist_ws change -> pending");
  control.restart(cfg);
  assert.equal(control.pendingRestart(cfg), false, "restart clears pending optimistically");
});


await test("supervise restart aborts current run", async () => {
  const sdir = tempDir("sup-");
  const logf = join(sdir, "runs.log");
  const script = join(sdir, "fake-soloist.sh");
  writeFileSync(script, `#!/bin/sh\necho run >> ${logf}\nexec sleep 30\n`, { mode: 0o755 });
  const supCfg = { soloist: { deviceName: "d", apiKey: "k", dataDir: sdir, extraArgs: [], pipewireDevice: "" }, soloistWs: "127.0.0.1:1", web: { username: "u", password: "p", sessionSecret: "" } } as unknown as Config;
  const control = new SoloistControl();
  const ac = new AbortController();
  const runs = () => { try { return readFileSync(logf, "utf8").trim().split("\n").filter(Boolean).length; } catch { return 0; } };
  const waitFor = async (n: number) => { for (let i = 0; i < 150 && runs() < n; i++) await new Promise((r) => setTimeout(r, 20)); };

  const supP = supervise(supCfg, { signal: ac.signal, control, acquire: async () => script });
  let supErr: unknown = null;
  supP.catch((e) => (supErr = e));

  await waitFor(1);
  assert.equal(runs(), 1, "soloist spawned once");
  assert.equal(control.pendingRestart(supCfg), false, "fresh spawn -> not pending");

  supCfg.soloist.deviceName = "renamed";
  assert.equal(control.pendingRestart(supCfg), true, "soloist-arg change -> pending restart");

  control.restart(supCfg);
  await waitFor(2);
  assert.equal(runs(), 2, "restart re-spawned soloist without ending the loop");
  assert.equal(supErr, null, "supervise stays running across a restart");

  ac.abort();
  await supP.catch(() => {});
  const finalErr: unknown = supErr;
  assert.ok(finalErr instanceof Aborted, "shutdown ends the supervise loop with Aborted");
  rmSync(sdir, { recursive: true, force: true });
});


await test("supervise state machine transitions + readiness gate", async () => {
  const sdir = tempDir("sup-state-");
  // First build "expires" (exit 10 -> re-acquire), second "crashes" (exit 1 -> backoff);
  // each runs ~200ms so the running phase is observable before it exits.
  const expires = join(sdir, "expires.sh");
  const crashes = join(sdir, "crashes.sh");
  writeFileSync(expires, `#!/bin/sh\nsleep 0.2\nexit 10\n`, { mode: 0o755 });
  writeFileSync(crashes, `#!/bin/sh\nsleep 0.2\nexit 1\n`, { mode: 0o755 });
  const builds = [expires, crashes];
  let acq = 0;
  const stCfg = { soloist: { deviceName: "d", apiKey: "k", dataDir: sdir, extraArgs: [], pipewireDevice: "" }, soloistWs: "127.0.0.1:1", web: { username: "", password: "", sessionSecret: "" } } as unknown as Config;
  const control = new SoloistControl();
  const history: string[] = [];
  control.onStateChange(() => history.push(control.soloistStatus().state));
  const ac = new AbortController();
  const waitState = async (s: string) => { for (let i = 0; i < 300 && control.soloistStatus().state !== s; i++) await new Promise((r) => setTimeout(r, 20)); };

  const supP = supervise(stCfg, { signal: ac.signal, control, acquire: async () => builds[Math.min(acq++, builds.length - 1)] });
  supP.catch(() => {});

  await new Promise((r) => setTimeout(r, 50));
  assert.equal(control.soloistStatus().state, "waiting", "parks in waiting before config is ready");
  assert.equal(acq, 0, "readiness gate: no acquire/spawn attempted while web creds are unset");
  stCfg.web.username = "dj";
  stCfg.web.password = "pw";

  await waitState("backoff");
  ac.abort();
  await waitState("stopped");
  await supP.catch(() => {});

  assert.deepEqual(
    history,
    ["waiting", "acquiring", "starting", "running", "expired-reacquiring", "starting", "running", "backoff", "stopped"],
    "state machine visits each loop boundary in order",
  );
  assert.deepEqual(control.soloistStatus(), { state: "stopped" }, "soloistStatus exposes the live terminal state");
  rmSync(sdir, { recursive: true, force: true });
});


// A bare fetch with no timeout parks the acquirer on a stalled CDN forever. download()
// now caps the transfer with AbortSignal.timeout; a hung origin rejects with a timeout error
// (env-overridable so this stays a sub-second test) instead of hanging.
await test("acquire: a hung download times out instead of wedging", async () => {
  const server = createServer(() => { /* accept the socket, never send a response */ });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as { port: number }).port;
  const cache = tempDir("acq-timeout-");
  const prevBase = process.env.SOLOIST_DOWNLOAD_BASE;
  const prevTimeout = process.env.SOLOIST_DOWNLOAD_TIMEOUT_MS;
  process.env.SOLOIST_DOWNLOAD_BASE = `http://127.0.0.1:${port}`;
  process.env.SOLOIST_DOWNLOAD_TIMEOUT_MS = "150";
  try {
    await assert.rejects(
      acquireSoloist(cache, { force: true }),
      (e: unknown) => e instanceof AcquisitionError && /timed out/.test((e as Error).message),
      "a stalled origin rejects with a timeout AcquisitionError rather than hanging",
    );
  } finally {
    if (prevBase === undefined) delete process.env.SOLOIST_DOWNLOAD_BASE; else process.env.SOLOIST_DOWNLOAD_BASE = prevBase;
    if (prevTimeout === undefined) delete process.env.SOLOIST_DOWNLOAD_TIMEOUT_MS; else process.env.SOLOIST_DOWNLOAD_TIMEOUT_MS = prevTimeout;
    server.close();
    rmSync(cache, { recursive: true, force: true });
  }
});


// The supervisor threads its shutdown signal into acquire so a graceful SIGTERM cancels
// an in-flight download instead of blocking on it. Abort a hung acquire and assert it rejects.
await test("acquire: a caller signal aborts an in-flight download", async () => {
  const server = createServer(() => { /* never responds */ });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as { port: number }).port;
  const cache = tempDir("acq-abort-");
  const prevBase = process.env.SOLOIST_DOWNLOAD_BASE;
  const prevTimeout = process.env.SOLOIST_DOWNLOAD_TIMEOUT_MS;
  process.env.SOLOIST_DOWNLOAD_BASE = `http://127.0.0.1:${port}`;
  // A long timeout so a rejection here can only come from the caller signal, not the timer:
  // if signal threading regressed, the fetch would hang the full 30s instead of aborting at ~50ms.
  process.env.SOLOIST_DOWNLOAD_TIMEOUT_MS = "30000";
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 50);
  try {
    const started = Date.now();
    await assert.rejects(
      acquireSoloist(cache, { force: true, signal: ac.signal }),
      (e: unknown) => !(e instanceof AcquisitionError && /timed out/.test((e as Error).message)),
      "an aborted download rejects via the caller signal, not the download timeout",
    );
    assert.ok(Date.now() - started < 5000, "the caller signal aborts the in-flight fetch promptly, not after the timeout");
  } finally {
    if (prevTimeout === undefined) delete process.env.SOLOIST_DOWNLOAD_TIMEOUT_MS; else process.env.SOLOIST_DOWNLOAD_TIMEOUT_MS = prevTimeout;
    if (prevBase === undefined) delete process.env.SOLOIST_DOWNLOAD_BASE; else process.env.SOLOIST_DOWNLOAD_BASE = prevBase;
    server.close();
    rmSync(cache, { recursive: true, force: true });
  }
});


// The boot acquire runs before the restart loop, so a transient fault there used to
// wedge startup. It now retries with backoff — one failure then success recovers to `running`
// without ending the loop.
await test("supervise retries a transient boot acquire failure instead of wedging", async () => {
  const sdir = tempDir("sup-acq-");
  const script = join(sdir, "sleep.sh");
  writeFileSync(script, `#!/bin/sh\nexec sleep 30\n`, { mode: 0o755 });
  const cfg = { soloist: { deviceName: "d", apiKey: "k", dataDir: sdir, extraArgs: [], pipewireDevice: "" }, soloistWs: "127.0.0.1:1", web: { username: "u", password: "p", sessionSecret: "" } } as unknown as Config;
  const control = new SoloistControl();
  const ac = new AbortController();
  let attempts = 0;
  const acquire = async () => { attempts++; if (attempts < 2) throw new AcquisitionError("transient boot fault"); return script; };
  const waitState = async (s: string) => { for (let i = 0; i < 300 && control.soloistStatus().state !== s; i++) await new Promise((r) => setTimeout(r, 20)); };

  const supP = supervise(cfg, { signal: ac.signal, control, acquire });
  let supErr: unknown = null;
  supP.catch((e) => (supErr = e));

  await waitState("running");
  assert.equal(control.soloistStatus().state, "running", "supervise recovers to running after a failed boot acquire");
  assert.equal(attempts, 2, "the failed boot acquire was retried, not fatal");
  assert.equal(supErr, null, "a transient boot fault does not end the supervise loop");

  ac.abort();
  await supP.catch(() => {});
  const finalErr: unknown = supErr;
  assert.ok(finalErr instanceof Aborted, "shutdown still ends the loop cleanly");
  rmSync(sdir, { recursive: true, force: true });
});


await test("supervise abort during boot-acquire backoff shuts down promptly", async () => {
  const sdir = tempDir("sup-acq-abort-");
  const cfg = { soloist: { deviceName: "d", apiKey: "k", dataDir: sdir, extraArgs: [], pipewireDevice: "" }, soloistWs: "127.0.0.1:1", web: { username: "u", password: "p", sessionSecret: "" } } as unknown as Config;
  const control = new SoloistControl();
  const ac = new AbortController();
  let attempts = 0;
  const acquire = async () => { attempts++; throw new AcquisitionError("always fails at boot"); };
  const waitState = async (s: string) => { for (let i = 0; i < 300 && control.soloistStatus().state !== s; i++) await new Promise((r) => setTimeout(r, 20)); };

  const supP = supervise(cfg, { signal: ac.signal, control, acquire });
  let supErr: unknown = null;
  supP.catch((e) => (supErr = e));

  await waitState("backoff");
  ac.abort();
  await supP.catch(() => {});
  const finalErr: unknown = supErr;
  assert.ok(finalErr instanceof Aborted, "abort during acquire backoff ends the loop with Aborted");
  assert.ok(attempts >= 1, "at least one acquire attempt was made before shutdown");
  rmSync(sdir, { recursive: true, force: true });
});


await test("supervise restart wakes crash-loop backoff early", async () => {
  const sdir = tempDir("sup-wake-");
  const logf = join(sdir, "runs.log");
  const script = join(sdir, "crash.sh");
  writeFileSync(script, `#!/bin/sh\necho run >> ${logf}\nexit 1\n`, { mode: 0o755 });
  const cfg = { soloist: { deviceName: "d", apiKey: "k", dataDir: sdir, extraArgs: [], pipewireDevice: "" }, soloistWs: "127.0.0.1:1", web: { username: "u", password: "p", sessionSecret: "" } } as unknown as Config;
  const control = new SoloistControl();
  const ac = new AbortController();
  const runs = () => { try { return readFileSync(logf, "utf8").trim().split("\n").filter(Boolean).length; } catch { return 0; } };
  const waitFor = async (n: number) => { for (let i = 0; i < 200 && runs() < n; i++) await new Promise((r) => setTimeout(r, 10)); };
  const waitState = async (s: string) => { for (let i = 0; i < 300 && control.soloistStatus().state !== s; i++) await new Promise((r) => setTimeout(r, 10)); };

  const supP = supervise(cfg, { signal: ac.signal, control, acquire: async () => script });
  supP.catch(() => {});

  await waitFor(1);
  await waitState("backoff");
  const t0 = Date.now();
  control.restart(cfg);
  await waitFor(2);
  const elapsed = Date.now() - t0;
  assert.equal(runs() >= 2, true, "restart re-spawned soloist during backoff");
  assert.ok(elapsed < 500, `restart woke the backoff sleep early (${elapsed}ms << 1000ms cap)`);

  ac.abort();
  await supP.catch(() => {});
  rmSync(sdir, { recursive: true, force: true });
});


const pwDump = JSON.stringify([
  { info: { props: { "media.class": "Audio/Sink", "node.name": "soloist-sink", "node.description": "Soloist" } } },
  { info: { props: { "media.class": "Audio/Sink", "node.name": "Spotify", "node.description": "Snapserver" } } },
  { info: { props: { "media.class": "Audio/Sink", "node.name": "alsa_output.hw_0", "node.description": "Speakers" } } },
  { info: { props: { "media.class": "Audio/Sink", "node.name": "bare" } } },
  { info: { props: { "media.class": "Audio/Source", "node.name": "mic" } } },
  { info: { props: { "media.class": "Audio/Sink", "node.name": "bluez_output.4C_87_5D_12_A0_3F.1", "node.description": "JBL Flip 6", "device.api": "bluez5" } } },
  { other: true },
]);
const outputRowsMod = await loadRawTs("../src/web-vue/lib/outputRows.ts");
await webTest("output rows: absent bluez node becomes a disconnected Bluetooth row", outputRowsMod, async () => {
  const { buildOutputRows } = outputRowsMod as { buildOutputRows: (s: unknown[], o: string[], k: string) => unknown };
  const live = { name: "bluez_output.4C_87_5D_12_A0_3F.1", description: "JBL Flip 6", bluetooth: true };
  const gone = "bluez_output.F4_4E_FD_61_0B_92.1";
  const rows = buildOutputRows([live], [live.name, gone, "alsa_output.dac", "snapcast"], "snapcast");
  assert.deepEqual(rows, [
    live,
    { name: gone, description: "F4:4E:FD:61:0B:92", mac: "F4:4E:FD:61:0B:92", bluetooth: true, gone: true },
    { name: "alsa_output.dac", description: "alsa_output.dac (not detected)" },
  ], "connected sink kept; vanished bluez node flagged gone with its MAC; other absent sinks keep '(not detected)'; snapcast key skipped");
  assert.deepEqual(buildOutputRows([live], [], "snapcast"), [live], "unselected sink needs no extra row");
});
await test("pipewire sink listing + cache", async () => {
  assert.deepEqual(
    parseSinks(pwDump, ["Spotify"]),
    [
      { name: "alsa_output.hw_0", description: "Speakers" },
      { name: "bare", description: "bare" },
      { name: "bluez_output.4C_87_5D_12_A0_3F.1", description: "JBL Flip 6", bluetooth: true },
    ],
    "parseSinks: Audio/Sink only, Bluetooth sinks flagged; soloist-sink + Snapserver capture node excluded; description falls back to name",
  );
  assert.deepEqual(parseSinks("not json"), [], "parseSinks: bad JSON -> []");

  const standalone = parseSinks(pwDump);
  assert.ok(!standalone.some((s) => s.name === SNAPCAST_KEY), "standalone list has no synthetic Snapcast entry");
  assert.ok(standalone.some((s) => s.name === "Spotify"), "standalone list keeps sinks Docker would exclude as the Snapserver node");
  assert.ok(standalone.some((s) => s.name === "alsa_output.hw_0"), "standalone list includes real hardware sinks");

  assert.deepEqual(getSinkCache(), { sinks: [], refreshedAt: 0 }, "getSinkCache: empty until first poll, refreshedAt 0 = never");
});


// Sink-cache refresh (TEST-M3): with the Runner seam threaded through refreshSinkCache, drive
// cache population + refreshedAt stamping against a fake runner instead of a real pw-dump. Runs
// after the empty-cache assertion above so it doesn't pollute it.
await test("refreshSinkCache: populates the cache and stamps refreshedAt via an injected runner", async () => {
  const cfg = defaultConfig();
  cfg.streamName = "Party"; // the Snapserver capture node registers under the stream name; excluded
  const dump = JSON.stringify([
    { info: { props: { "media.class": "Audio/Sink", "node.name": "alsa_output.hw_0", "alsa.card_name": "Card Zero" } } },
    { info: { props: { "media.class": "Audio/Sink", "node.name": "soloist-sink" } } }, // internal, filtered
    { info: { props: { "media.class": "Audio/Sink", "node.name": "Party" } } },        // capture node, excluded
  ]);
  let calls = 0;
  const fakeRun: Runner = async (cmd) => { calls++; assert.equal(cmd, "pw-dump", "cache refresh shells pw-dump"); return dump; };

  const before = Date.now();
  const cache = await refreshSinkCache(cfg, fakeRun);
  assert.equal(calls, 1, "refreshSinkCache invokes the injected runner exactly once");
  assert.ok(cache.refreshedAt >= before, "refreshedAt stamped to the dump time (no longer 0)");
  assert.deepEqual(cache.sinks, [
    { name: SNAPCAST_KEY, description: "Snapcast" },
    { name: "alsa_output.hw_0", description: "Card Zero" },
  ], "cache holds the synthetic Snapcast toggle + real sinks, minus soloist-sink and the capture node");
  assert.deepEqual(getSinkCache(), cache, "getSinkCache returns the freshly populated cache");
});


const dcfg = (snapcast: boolean, outputs: string[], streamName = "Spotify", externalMode = "off"): Config =>
  ({ audio: { snapcast, outputs, externalSnapcast: { mode: externalMode, host: "", port: 4953 }, icecast: { enabled: false, host: "" } }, streamName }) as unknown as Config;
const monitorListing = [
  "soloist-sink:monitor_FL",
  "  |-> old_sink:playback_FL",
  "soloist-sink:monitor_FR",
  "  |-> old_sink:playback_FR",
  "other-node:capture_FL",
  "  |-> unrelated:playback_FL",
].join("\n");

await test("pipewire routing helpers (targets/monitors/delays/tokens/filter-conf)", async () => {
  assert.deepEqual(desiredTargets(dcfg(true, ["alsa_x"])), ["Spotify", "alsa_x"], "desiredTargets: snapcast->streamName + hardware");
  assert.deepEqual(desiredTargets(dcfg(false, ["alsa_x"])), ["alsa_x"], "desiredTargets: snapcast off drops stream node");
  assert.deepEqual(
    desiredTargets(dcfg(true, ["snapcast", "soloist-sink", "alsa_x", "alsa_x"])),
    ["Spotify", "alsa_x"],
    "desiredTargets: reserved/internal names filtered, deduped",
  );

  assert.deepEqual(parseMonitorTargets(monitorListing), ["old_sink"], "parseMonitorTargets: only soloist-sink monitor links");
  assert.deepEqual(parseMonitorTargets(""), [], "parseMonitorTargets: empty -> []");

  assert.deepEqual(desiredDelays(dcfg(true, ["alsa_x", "alsa_y"])), {}, "desiredDelays: no outputDelays configured -> {}");
  const withDelay = { audio: { snapcast: true, outputs: ["alsa_x", "alsa_y", "snapcast"], outputDelays: { alsa_x: 250, alsa_y: 0, ghost: 10 }, externalSnapcast: { mode: "off" }, icecast: { enabled: false } }, streamName: "Spotify" } as unknown as Config;
  assert.deepEqual(desiredDelays(withDelay), { alsa_x: 250 }, "desiredDelays: only enabled hardware outputs with >0ms; snapcast/absent excluded");

  const tokens = buildDelayTokens({ "alsa_output.hw:0": 250, "alsa/weird name!": 100 });
  assert.equal(tokens.get("alsa_output.hw:0"), "alsa-output-hw-0", "buildDelayTokens: sanitizes to safe token");
  assert.equal(tokens.get("alsa/weird name!"), "alsa-weird-name", "buildDelayTokens: strips/collapses unsafe chars");
  const collide = buildDelayTokens({ "a!b": 1, "a?b": 2 });
  assert.equal(collide.get("a!b"), "a-b", "buildDelayTokens: first owner keeps the base token");
  assert.equal(collide.get("a?b"), "a-b-2", "buildDelayTokens: collision gets a -2 suffix");

  const conf = generateFilterChainConf({ alsa_x: 250 }, buildDelayTokens({ alsa_x: 250 }));
  assert.ok(conf.includes("libpipewire-module-protocol-native"), "generateFilterChainConf: self-contained (protocol-native)");
  assert.ok(conf.includes("libpipewire-module-client-node"), "generateFilterChainConf: self-contained (client-node)");
  assert.ok(conf.includes("libpipewire-module-adapter"), "generateFilterChainConf: adapter module (filter node needs it)");
  assert.ok(conf.includes("audioconvert/libspa-audioconvert"), "generateFilterChainConf: spa-libs for audio.convert");
  assert.ok(conf.includes("node.autoconnect = false"), "generateFilterChainConf: autoconnect off (no leak to default sink)");
  assert.ok(conf.includes(`node.name = "${DELAY_PREFIX}alsa-x"`), "generateFilterChainConf: node.name is soloist-delay-<token>");
  assert.ok(conf.includes('"Delay (s)" = 0.250'), "generateFilterChainConf: ms converted to seconds");
});


await test("reconcileOutputs link/unlink/missing", async () => {
  const calls: string[] = [];
  const run: Runner = async (cmd, args) => {
    calls.push([cmd, ...args].join(" "));
    if (args[0] === "-i") return "Spotify:playback_FL\nalsa_x:playback_FL\n";
    if (args.includes("-l")) return monitorListing;
    return "";
  };
  const res = await reconcileOutputs(dcfg(true, ["alsa_x"]), { run, retries: 1, intervalMs: 0 });
  assert.deepEqual(res.linked, ["Spotify", "alsa_x"], "reconcile: enabled outputs linked");
  assert.deepEqual(res.removed, ["old_sink"], "reconcile: deselected link removed");
  assert.deepEqual(res.missing, [], "reconcile: nothing missing when nodes present");
  assert.ok(calls.includes("pw-link soloist-sink:monitor_FL Spotify:playback_FL"), "reconcile: snapcast FL linked");
  assert.ok(calls.includes("pw-link soloist-sink:monitor_FR alsa_x:playback_FR"), "reconcile: hardware FR linked");
  assert.ok(calls.includes("pw-link -d soloist-sink:monitor_FL old_sink:playback_FL"), "reconcile: deselected FL unlinked");

  const runAbsent: Runner = async (_cmd, args) => (args.includes("-l") ? "" : "");
  const resAbsent = await reconcileOutputs(dcfg(false, ["ghost"]), { run: runAbsent, retries: 1, intervalMs: 0 });
  assert.deepEqual(resAbsent.missing, ["ghost"], "reconcile: absent node flagged missing");
  assert.deepEqual(resAbsent.linked, [], "reconcile: absent node not linked");
});


await test("reconcileOutputs links the External Snapcast capture node on its input ports", async () => {
  const calls: string[] = [];
  const run: Runner = async (cmd, args) => {
    calls.push([cmd, ...args].join(" "));
    if (args[0] === "-i") return "soloist-snapcast-external:input_FL\nsoloist-snapcast-external:input_FR\n";
    if (args.includes("-l")) return "";
    return "";
  };
  const res = await reconcileOutputs(dcfg(false, [], "Spotify", "push"), { run, retries: 1, intervalMs: 0 });
  assert.deepEqual(res.linked, ["soloist-snapcast-external"], "external node linked when mode != off");
  assert.ok(calls.includes("pw-link soloist-sink:monitor_FL soloist-snapcast-external:input_FL"), "FL -> input_FL");
  assert.ok(calls.includes("pw-link soloist-sink:monitor_FR soloist-snapcast-external:input_FR"), "FR -> input_FR");

  const linked = "soloist-sink:monitor_FL\n  |-> soloist-snapcast-external:input_FL\nsoloist-sink:monitor_FR\n  |-> soloist-snapcast-external:input_FR\n";
  const calls2: string[] = [];
  const run2: Runner = async (cmd, args) => { calls2.push([cmd, ...args].join(" ")); return args.includes("-l") ? linked : ""; };
  const res2 = await reconcileOutputs(dcfg(false, [], "Spotify", "off"), { run: run2, retries: 1, intervalMs: 0 });
  assert.deepEqual(res2.removed, ["soloist-snapcast-external"], "mode off -> external node unlinked");
  assert.ok(calls2.includes("pw-link -d soloist-sink:monitor_FL soloist-snapcast-external:input_FL"), "unlinks input_FL");
});


await test("ExternalSnapcast push and pull feed captured PCM over TCP", async () => {
  const until = async (pred: () => boolean): Promise<void> => {
    for (let i = 0; i < 400 && !pred(); i++) await new Promise((r) => setTimeout(r, 10));
  };
  const fakes: (EventEmitter & { stdout: PassThrough; kill: () => void })[] = [];
  const spawnFake = () => {
    const f = Object.assign(new EventEmitter(), { stdout: new PassThrough(), kill: () => {} });
    fakes.push(f);
    return f as unknown as ChildProcess;
  };
  let relinks = 0;

  // Push: we dial the external server's tcp source.
  const got: Buffer[] = [];
  const srv = createTcpServer((sock) => sock.on("data", (d: Buffer) => got.push(d)));
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const cfg = defaultConfig();
  cfg.audio.externalSnapcast = { mode: "push", host: "127.0.0.1", port: (srv.address() as { port: number }).port };
  const ext = new ExternalSnapcast(cfg, () => relinks++, spawnFake);
  try {
    ext.apply();
    assert.equal(fakes.length, 1, "pw-record spawned");
    assert.equal(relinks, 1, "relink requested for the new capture node");
    await until(() => ext.status.connected);
    assert.equal(ext.status.connected, true, "push connects");
    fakes[0].stdout.write(Buffer.from([1, 2, 3, 4]));
    await until(() => got.length > 0);
    assert.deepEqual(Buffer.concat(got), Buffer.from([1, 2, 3, 4]), "PCM pushed verbatim");

    ext.apply();
    assert.equal(fakes.length, 1, "unchanged config is a no-op");

    // Pull: the external server dials us.
    const probe = createTcpServer();
    await new Promise<void>((r) => probe.listen(0, "127.0.0.1", () => r()));
    const pullPort = (probe.address() as { port: number }).port;
    await new Promise<void>((r) => probe.close(() => r()));
    cfg.audio.externalSnapcast = { mode: "pull", host: "", port: pullPort };
    ext.apply();
    assert.equal(fakes.length, 2, "mode change respawns capture");
    assert.equal(ext.status.connected, false, "pull has no outbound connection");
    let client: import("node:net").Socket | null = null;
    for (let i = 0; i < 100 && !client; i++) {
      client = await new Promise((res) => {
        const c = createTcpConnection({ host: "127.0.0.1", port: pullPort });
        c.once("connect", () => res(c));
        c.once("error", () => setTimeout(() => res(null), 10));
      });
    }
    const pulled: Buffer[] = [];
    client!.on("data", (d: Buffer) => pulled.push(d));
    await until(() => ext.status.clients === 1);
    fakes[1].stdout.write(Buffer.from([9, 8]));
    await until(() => pulled.length > 0);
    assert.deepEqual(Buffer.concat(pulled), Buffer.from([9, 8]), "PCM served to the pulling server");
    client!.destroy();

    cfg.audio.externalSnapcast = { mode: "push", host: "", port: 4953 };
    ext.apply();
    assert.equal(ext.status.lastError, "Push mode needs a host", "push without host explains why");
    assert.equal(fakes.length, 2, "push without host never spawns capture");
  } finally {
    ext.stop();
    srv.close();
  }
});



await test("Icecast config, masking and source request", async () => {
  const cfg = normalizeConfig({
    ...defaultConfig(),
    listenerSource: "icecast",
    audio: { ...defaultConfig().audio, icecast: { ...defaultConfig().audio.icecast, enabled: true, host: "radio.lan", mount: "live//", format: "opus", bitrate: 999, password: "pw", name: "Party\r\nX-Evil: 1" } },
  } as Config);
  assert.equal(cfg.listenerSource, "icecast", "listener_source round-trips");
  assert.equal(cfg.audio.icecast.mount, "/live//", "mount gets a leading slash");
  assert.equal(cfg.audio.icecast.bitrate, 192, "unknown bitrate falls back to 192");
  assert.equal(icecastListenUrl(cfg.audio.icecast), "http://radio.lan:8000/live//", "listen URL keeps a non-default port");
  assert.equal(icecastListenUrl({ ...cfg.audio.icecast, tls: true, port: 443, mount: "/m" }), "https://radio.lan/m", "default TLS port omitted");
  assert.equal(icecastListenerUrl(cfg.audio.icecast), "http://radio.lan:8000/live//", "listener falls back to the source URL");
  assert.equal(icecastListenerUrl({ ...cfg.audio.icecast, listenUrl: "https://stream.example.net/party" }), "https://stream.example.net/party", "listener uses the public URL");
  const withUrl = (listenUrl: string) => normalizeConfig({ ...cfg, audio: { ...cfg.audio, icecast: { ...cfg.audio.icecast, listenUrl } } } as Config).audio.icecast.listenUrl;
  assert.equal(withUrl(" https://stream.example.net/party "), "https://stream.example.net/party", "listen_url round-trips trimmed");
  assert.equal(withUrl("javascript:alert(1)"), "", "non-http listen_url is dropped");

  const masked = maskConfig(cfg) as any;
  assert.equal(masked.audio.icecast.password, true, "icecast password masked");
  assert.equal(cfg.audio.icecast.password, "pw", "masking leaves the live config alone");
  assert.equal((configSummary(cfg).secrets as Record<string, boolean>).icecastPassword, true, "summary reports the secret");
  assert.equal(applyApiConfig(cfg, { audio: { icecast: { password: true, host: "b" } } }).audio.icecast.password, "pw", "masked true keeps the password");
  assert.equal(applyApiConfig(cfg, { audio: { icecast: { password: "new" } } }).audio.icecast.password, "new", "a string replaces it");

  const req = sourceRequest(cfg.audio.icecast);
  assert.match(req, /^PUT \/live\/\/ HTTP\/1\.1\r\n/, "PUT to the mount");
  assert.ok(req.includes(`Authorization: Basic ${Buffer.from("source:pw").toString("base64")}`), "Basic auth with source credentials");
  assert.ok(req.includes("Content-Type: audio/ogg\r\n"), "Opus goes out as Ogg");
  assert.ok(req.includes("Ice-Name: Party X-Evil: 1\r\n") && !req.includes("\r\nX-Evil"), "CR/LF in a header value can't inject a header");
  assert.ok(req.endsWith("\r\n\r\n"), "headers terminated");
  assert.ok(encoderArgs({ format: "mp3", bitrate: 128 }).join(" ").endsWith("-c:a libmp3lame -b:a 128k -flush_packets 1 -f mp3 pipe:1"), "MP3 via LAME");
  assert.ok(encoderArgs({ format: "aac", bitrate: 96 }).join(" ").includes("-c:a aac -b:a 96k -flush_packets 1 -f adts pipe:1"), "AAC as ADTS");

  const targets = desiredTargets({ ...cfg, audio: { ...cfg.audio, snapcast: false, outputs: ["soloist-icecast"] } });
  assert.deepEqual(targets, ["soloist-icecast"], "enabled Icecast links its capture node once; not via outputs");
});

await test("Icecast lag, listeners and titles helpers", async () => {
  assert.equal(burstLagMs(24_000 + 4 * 24_000, 24_000, 4000), 1000, "1s of burst beyond the live rate = 1s lag");
  assert.equal(burstLagMs(1000, 24_000, 4000), 0, "never negative");
  assert.equal(burstLagMs(1000, 0, 4000), null, "no rate -> unknown");
  const stats = JSON.stringify({ icestats: { source: [{ listenurl: "http://h:8000/other", listeners: 9 }, { listenurl: "http://h:8000/soloist", listeners: 3 }] } });
  assert.equal(listenersFromStats(stats, "/soloist"), 3, "listeners for our mount");
  assert.equal(listenersFromStats(JSON.stringify({ icestats: { source: { listenurl: "http://h/soloist", listeners: 1 } } }), "/soloist"), 1, "single source object");
  assert.equal(listenersFromStats("not json", "/soloist"), null, "bad body -> null");
  const item = { decorations: { identity: { name: "Song" }, creators: [{ entity: { decorations: { identity: { name: "A" } } } }, { entity: { decorations: { identity: { name: "B" } } } }] } };
  assert.equal(nowPlayingTitle({ item }), "A, B - Song", "Artist - Title");
  assert.equal(nowPlayingTitle({}), "", "no item -> empty");
});

await test("IcecastOutput streams encoded audio after 100 Continue and reports auth failures", async () => {
  const until = async (pred: () => boolean): Promise<void> => {
    for (let i = 0; i < 400 && !pred(); i++) await new Promise((r) => setTimeout(r, 10));
  };
  type Fake = EventEmitter & { stdout: PassThrough; stdin: PassThrough; stderr: PassThrough; kill: () => void };
  const fake = (): Fake => Object.assign(new EventEmitter(), { stdout: new PassThrough(), stdin: new PassThrough(), stderr: new PassThrough(), kill: () => {} });
  const captures: Fake[] = [];
  const encoders: Fake[] = [];
  let relinks = 0;
  const spawners = {
    capture: () => { const f = fake(); captures.push(f); return f as unknown as ChildProcess; },
    encoder: () => { const f = fake(); encoders.push(f); return f as unknown as ChildProcess; },
  };

  let reply = "HTTP/1.1 100 Continue\r\n\r\n";
  let head = "";
  const body: Buffer[] = [];
  const srv = createTcpServer((sock) => {
    let buf = Buffer.alloc(0);
    let inBody = false;
    sock.on("data", (d: Buffer) => {
      if (inBody) return void body.push(d);
      buf = Buffer.concat([buf, d]);
      const end = buf.indexOf("\r\n\r\n");
      if (end < 0) return;
      const h = buf.subarray(0, end).toString();
      if (h.startsWith("GET ")) return void sock.end("HTTP/1.1 404 Not Found\r\n\r\n");
      head = h;
      inBody = true;
      if (buf.length > end + 4) body.push(buf.subarray(end + 4));
      sock.write(reply);
      if (!reply.includes(" 100 ")) sock.end();
    });
    sock.on("error", () => {});
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const cfg = defaultConfig();
  cfg.audio.icecast = { ...cfg.audio.icecast, enabled: true, host: "127.0.0.1", port: (srv.address() as { port: number }).port, password: "pw", sendTitles: false };
  const out = new IcecastOutput(cfg, () => relinks++, spawners);
  try {
    out.apply();
    assert.equal(captures.length, 1, "pw-record spawned");
    assert.equal(encoders.length, 1, "ffmpeg spawned");
    assert.equal(relinks, 1, "relink requested for the capture node");

    const pcm: Buffer[] = [];
    encoders[0].stdin.on("data", (d: Buffer) => pcm.push(d));
    captures[0].stdout.write(Buffer.from([1, 2]));
    await until(() => pcm.length > 0);
    assert.deepEqual(Buffer.concat(pcm), Buffer.from([1, 2]), "PCM goes to the encoder");

    await until(() => out.status.connected);
    assert.equal(out.status.connected, true, "100 Continue -> connected");
    assert.match(head, /^PUT \/soloist HTTP\/1\.1/, "source PUT");
    encoders[0].stdout.write(Buffer.from("mp3data"));
    await until(() => body.length > 0);
    assert.equal(Buffer.concat(body).toString(), "mp3data", "encoded bytes streamed after Continue");

    encoders[0].emit("close", 1);
    await until(() => encoders.length === 2);
    assert.equal(encoders.length, 2, "a dead encoder restarts the pipeline");
    assert.equal(captures.length, 2, "...capture too");

    reply = "HTTP/1.1 401 Authentication Required\r\n\r\n";
    cfg.audio.icecast = { ...cfg.audio.icecast, password: "wrong" };
    out.apply();
    await until(() => (out.status.lastError ?? "").startsWith("401"));
    assert.equal(out.status.connected, false, "401 never connects");
    assert.match(out.status.lastError ?? "", /^401 Authentication Required \(check the source username and password\)$/, "401 explained");

    cfg.audio.icecast = { ...cfg.audio.icecast, host: "" };
    out.apply();
    assert.equal(out.status.lastError, "Icecast needs a server host", "no host explains why");
    const spawned = encoders.length;
    cfg.audio.icecast = { ...cfg.audio.icecast, enabled: false };
    out.apply();
    assert.equal(encoders.length, spawned, "disabled never spawns");
    assert.deepEqual(out.status, { enabled: false, capturing: false, connected: false, listeners: null, lagMs: null, lagAt: null, lastError: null }, "off status");
  } finally {
    out.stop();
    srv.close();
  }
});

await test("ExternalSnapcast restarts a failed capture and retries a busy pull port", async () => {
  const until = async (pred: () => boolean | Promise<boolean>): Promise<void> => {
    for (let i = 0; i < 500 && !(await pred()); i++) await new Promise((r) => setTimeout(r, 10));
  };
  let spawns = 0;
  const failingSpawn = () => {
    spawns++;
    const f = Object.assign(new EventEmitter(), { stdout: new PassThrough(), kill: () => {} });
    setImmediate(() => {
      f.emit("error", new Error("spawn pw-record ENOENT"));
      f.emit("close", -2);
    });
    return f as unknown as ChildProcess;
  };
  const blocker = createTcpServer();
  await new Promise<void>((r) => blocker.listen(0, "0.0.0.0", () => r()));
  const port = (blocker.address() as { port: number }).port;
  const cfg = defaultConfig();
  cfg.audio.externalSnapcast = { mode: "pull", host: "", port };
  const ext = new ExternalSnapcast(cfg, () => {}, failingSpawn);
  const canConnect = () => new Promise<boolean>((resolve) => {
    const c = createTcpConnection({ host: "127.0.0.1", port }, () => { c.destroy(); resolve(true); });
    c.on("error", () => resolve(false));
  });
  try {
    ext.apply();
    await until(() => !ext.status.capturing);
    assert.equal(ext.status.capturing, false, "a failed spawn is not reported as capturing");
    await until(() => spawns >= 2);
    assert.ok(spawns >= 2, "capture respawns after a failed spawn (error + close, no exit)");
    await new Promise<void>((r) => blocker.close(() => r()));
    await until(canConnect);
    assert.equal(await canConnect(), true, "pull listener retries once the port frees up");
  } finally {
    ext.stop();
  }
});
await test("reconcileOutputs delay lifecycle + no-delay parity", async () => {
  const calls: string[] = [];
  const spawnedCmds: string[] = [];
  let killed = 0;
  const spawner: Spawner = (cmd, args) => {
    spawnedCmds.push([cmd, ...args].join(" "));
    return { kill: () => { killed++; }, on: () => {} } as unknown as ReturnType<Spawner>;
  };
  const run: Runner = async (_cmd, args) => {
    calls.push(["pw-link", ...args].join(" "));
    if (args[0] === "-i") return "input.soloist-delay-alsa-x:input_FL\nalsa_x:playback_FL\n";
    if (args.includes("-l")) return "";
    return "";
  };
  const delayedCfg = { audio: { snapcast: false, outputs: ["alsa_x"], outputDelays: { alsa_x: 250 }, externalSnapcast: { mode: "off" }, icecast: { enabled: false } }, streamName: "Spotify" } as unknown as Config;
  const res = await reconcileOutputs(delayedCfg, { run, spawn: spawner, retries: 1, intervalMs: 0 });
  assert.deepEqual(res.linked, ["alsa_x"], "reconcile+delay: reported linked under the real sink name");
  assert.equal(spawnedCmds.length, 1, "reconcile+delay: one filter-chain child spawned, not one per output");
  assert.ok(spawnedCmds[0].startsWith("pipewire -c "), "reconcile+delay: spawns pipewire -c <conf>");
  assert.ok(calls.includes("pw-link soloist-sink:monitor_FL input.soloist-delay-alsa-x:input_FL"), "reconcile+delay: monitor -> filter input");
  assert.ok(calls.includes("pw-link output.soloist-delay-alsa-x:output_FL alsa_x:playback_FL"), "reconcile+delay: filter output -> hw sink");
  assert.ok(!calls.includes("pw-link soloist-sink:monitor_FL alsa_x:playback_FL"), "reconcile+delay: no direct link for a delayed output");

  await reconcileOutputs(delayedCfg, { run, spawn: spawner, retries: 1, intervalMs: 0 });
  assert.equal(spawnedCmds.length, 1, "reconcile+delay: same delay map does not respawn the child");

  const undelayedCfg = { audio: { snapcast: false, outputs: ["alsa_x"], outputDelays: { alsa_x: 0 }, externalSnapcast: { mode: "off" }, icecast: { enabled: false } }, streamName: "Spotify" } as unknown as Config;
  const res3 = await reconcileOutputs(undelayedCfg, { run, spawn: spawner, retries: 1, intervalMs: 0 });
  assert.equal(killed, 1, "reconcile: delay dropped to 0 kills the running filter-chain child");
  assert.equal(spawnedCmds.length, 1, "reconcile: dropping to 0 does not spawn a new child");
  assert.deepEqual(res3.linked, ["alsa_x"], "reconcile: output relinks directly once its delay is gone");

  const noDelayCalls: string[] = [];
  const noDelayRun: Runner = async (cmd, args) => {
    noDelayCalls.push([cmd, ...args].join(" "));
    if (args[0] === "-i") return "alsa_x:playback_FL\n";
    if (args.includes("-l")) return "";
    return "";
  };
  const noSpawn: Spawner = () => { throw new Error("must not spawn a filter-chain child with no delays configured"); };
  const resND = await reconcileOutputs(dcfg(false, ["alsa_x"]), { run: noDelayRun, spawn: noSpawn, retries: 1, intervalMs: 0 });
  assert.deepEqual(resND.linked, ["alsa_x"], "reconcile no-delay: unchanged direct-link behaviour");
  assert.ok(noDelayCalls.includes("pw-link soloist-sink:monitor_FL alsa_x:playback_FL"), "reconcile no-delay: direct link, same as ADR-0011");
});


await test("outputsNeedRelink + delay child respawns after it exits", async () => {
  const cfg = dcfg(false, ["alsa_x"]);
  const graph = (inputs: string, links: string): Runner => async (_cmd, args) => (args[0] === "-i" ? inputs : args.includes("-l") ? links : "");
  const linkedToX = "soloist-sink:monitor_FL\n  |-> alsa_x:playback_FL\n";
  assert.equal(await outputsNeedRelink(cfg, graph("alsa_x:playback_FL\n", "")), true, "present but unlinked -> relink");
  assert.equal(await outputsNeedRelink(cfg, graph("alsa_x:playback_FL\n", linkedToX)), false, "present and linked -> no relink");
  assert.equal(await outputsNeedRelink(cfg, graph("", "")), false, "absent output -> no relink (no poll-loop churn)");

  const exits: (() => void)[] = [];
  let spawned = 0;
  const spawner: Spawner = () => {
    spawned++;
    return { kill() {}, on(ev: string, fn: () => void) { if (ev === "exit") exits.push(fn); } } as unknown as ReturnType<Spawner>;
  };
  const run = graph("input.soloist-delay-alsa-y:input_FL\nalsa_y:playback_FL\n", "");
  const delayedCfg = { audio: { snapcast: false, outputs: ["alsa_y"], outputDelays: { alsa_y: 100 }, externalSnapcast: { mode: "off" }, icecast: { enabled: false } }, streamName: "Spotify" } as unknown as Config;
  await reconcileOutputs(delayedCfg, { run, spawn: spawner, retries: 1, intervalMs: 0 });
  exits.at(-1)!();
  await reconcileOutputs(delayedCfg, { run, spawn: spawner, retries: 1, intervalMs: 0 });
  assert.equal(spawned, 2, "a dead delay child is respawned on the next reconcile");
  await reconcileOutputs({ ...delayedCfg, audio: { ...delayedCfg.audio, outputDelays: {} } } as Config, { run, spawn: spawner, retries: 1, intervalMs: 0 });
});

const entity = (name: string, artist: string, album: string, durationMs: number, covers: { url: string; size: string }[] = []) => ({
  uri: "spotify:track:x",
  entity_type: "track",
  decorations: {
    identity: { name },
    visual_identity: { cover: covers },
    parent: { entity: { decorations: { identity: { name: album } } } },
    creators: [{ entity: { decorations: { identity: { name: artist } } } }],
    playback: { duration_ms: durationMs },
  },
});

await test("frame.js wire decoders", async () => {
  assert.equal(fmtTime(0), "0:00");
  assert.equal(fmtTime(194000), "3:14");
  assert.equal(fmtTime(9000), "0:09", "seconds zero-padded");
  assert.equal(fmtTime(-5), "0:00", "negatives clamp to zero");
  assert.equal(fmtTime("nope" as unknown as number), "0:00", "non-numeric clamps to zero");

  const item = entity("Blinding Lights", "The Weeknd", "After Hours", 200000, [
    { url: "https://img/small", size: "small" },
    { url: "https://img/large", size: "large" },
  ]);
  assert.deepEqual(
    readTrack({ type: "track_changed", item }),
    { uri: "spotify:track:x", title: "Blinding Lights", artist: "The Weeknd", album: "After Hours", durationMs: 200000, art: "https://img/large" },
    "readTrack: Entity decorations, prefers large cover",
  );
  assert.equal(readTrack({ type: "auth_state", logged_in: true }), null, "readTrack: no item -> null");
  assert.equal(entityToTrack(null), null, "entityToTrack: null item -> null");
  assert.equal(entityToTrack(entity("", "", "", 0)), null, "entityToTrack: no title and no artist -> null");

  const cover = (covers: { url: string; size: string }[]) => entityToTrack(entity("t", "a", "", 0, covers))!.art;
  assert.equal(cover([{ url: "u-default", size: "default" }, { url: "u-xlarge", size: "xlarge" }]), "u-default", "pickCover: default beats xlarge");
  assert.equal(cover([{ url: "u-xlarge", size: "xlarge" }, { url: "u-small", size: "small" }]), "u-xlarge", "pickCover: xlarge beats small");
  assert.equal(cover([{ url: "u-small", size: "small" }]), "u-small", "pickCover: small when it's all that's sized");
  assert.equal(cover([{ url: "u-first", size: "weird" }]), "u-first", "pickCover: unknown size falls back to covers[0].url");
  assert.equal(cover([]), "", "pickCover: no covers -> empty string");

  assert.deepEqual(
    readPlayback({ type: "playback_state", status: "paused", position: { position_ms: 4200, timestamp_ms: 1788460353479, speed: 0 }, volume: 55 }),
    { positionMs: 4200, timestampMs: 1788460353479, speed: 0, playing: false, volume: 55 },
    "readPlayback: status/position anchor/volume",
  );
  const ps = readPlayback({ type: "position_sync", position: { position_ms: 10, timestamp_ms: 1788460353480, speed: 1 } });
  assert.deepEqual({ t: ps.timestampMs, s: ps.speed, pl: ps.playing }, { t: 1788460353480, s: 1, pl: undefined }, "readPlayback: position_sync carries timestamp_ms + speed, no status");
  assert.equal(readPlayback({ type: "playback_changed", status: "playing" }).playing, true, "readPlayback: status playing -> true");
  assert.equal(readPlayback({}).positionMs, null, "readPlayback: absent position -> null");
  assert.equal(readPlayback({}).timestampMs, null, "readPlayback: absent position -> null timestamp");
  assert.equal(readPlayback({}).volume, null, "readPlayback: absent volume -> null");
  assert.equal(readPlayback({ volume: "loud" }).volume, null, "readPlayback: non-number volume -> null");
  assert.equal(readPlayback({ position: { position_ms: 1, timestamp_ms: 2, speed: "fast" } }).speed, null, "readPlayback: non-number speed -> null");

  assert.deepEqual(
    readQueue({ type: "queue_changed", upcoming: [{ uid: "a", source: "context", item: entity("Levitating", "Dua Lipa", "", 203000) }] }),
    [{ uri: "spotify:track:x", title: "Levitating", artist: "Dua Lipa", album: "", durationMs: 203000, art: "" }],
    "readQueue: reads upcoming list",
  );
  assert.deepEqual(
    readQueue({ type: "queue_changed", upcoming: [{ uid: "b", source: "context" }] }),
    [{ uri: "", title: "", artist: "", album: "", durationMs: 0, art: "" }],
    "readQueue: an upcoming entry with no item becomes a placeholder track, not null",
  );
  assert.equal(readQueue({ type: "track_changed" }), null, "readQueue: no upcoming -> null");

  const anchor = { anchorMs: 0, anchorAt: 0, speed: 0 };
  applyAnchor(anchor, { positionMs: 5000, timestampMs: 111, speed: 1, playing: undefined, volume: null });
  assert.deepEqual({ ms: anchor.anchorMs, at: anchor.anchorAt, s: anchor.speed }, { ms: 5000, at: 111, s: 1 }, "applyAnchor: positioned frame re-anchors verbatim");

  const before = Date.now();
  applyAnchor(anchor, { positionMs: 8000, timestampMs: null, speed: null, playing: undefined, volume: null });
  assert.equal(anchor.anchorMs, 8000, "applyAnchor: positioned frame with no timestamp keeps its position");
  assert.equal(anchor.speed, 1, "applyAnchor: absent speed leaves the prior speed untouched");
  assert.ok(anchor.anchorAt >= before, "applyAnchor: absent timestamp anchors to now");

  const paused = { anchorMs: 3000, anchorAt: Date.now() - 1000, speed: 1 };
  const extrapolated = nowMs(paused);
  applyAnchor(paused, { positionMs: null, timestampMs: null, speed: null, playing: false, volume: null });
  assert.ok(paused.anchorMs >= extrapolated - 50 && paused.anchorMs <= extrapolated + 50, "applyAnchor: status-only frame re-anchors at the extrapolated position");
  assert.equal(paused.speed, 0, "applyAnchor: status playing=false -> speed 0");
  applyAnchor(paused, { positionMs: null, timestampMs: null, speed: null, playing: true, volume: null });
  assert.equal(paused.speed, 1, "applyAnchor: status playing=true -> speed 1");

  const untouched = { anchorMs: 42, anchorAt: 7, speed: 0 };
  applyAnchor(untouched, { positionMs: null, timestampMs: null, speed: null, playing: undefined, volume: null });
  assert.deepEqual(untouched, { anchorMs: 42, anchorAt: 7, speed: 0 }, "applyAnchor: a frame with neither position nor status is a no-op");
});

await test("hashPassword / verifyPassword", async () => {
  const h = hashPassword("hunter2");
  assert.ok(isPasswordHashed(h) && h.startsWith("scrypt$"), "hashPassword: scrypt-encoded");
  assert.equal(h.includes("hunter2"), false, "hashPassword: plaintext not present");
  assert.notEqual(hashPassword("hunter2"), h, "hashPassword: per-call random salt");
  assert.ok(await verifyPassword("hunter2", h), "verifyPassword: correct password");
  assert.equal(await verifyPassword("wrong", h), false, "verifyPassword: wrong password");
  assert.ok(await verifyPassword("legacy", "legacy"), "verifyPassword: legacy cleartext accepted");
  assert.equal(await verifyPassword("legacy", "other"), false, "verifyPassword: legacy cleartext mismatch");
});


function fakeRes() {
  let resolveDone!: () => void;
  const done = new Promise<void>((r) => (resolveDone = r));
  return {
    statusCode: 0,
    headers: {} as Record<string, string>,
    body: "",
    done,
    writeHead(code: number, hdrs?: Record<string, string>) {
      this.statusCode = code;
      if (hdrs) for (const [k, v] of Object.entries(hdrs)) this.headers[k.toLowerCase()] = v;
      return this;
    },
    setHeader(k: string, v: string) {
      this.headers[k.toLowerCase()] = v;
    },
    end(chunk?: string | Buffer) {
      if (chunk) this.body += chunk.toString();
      resolveDone();
      return this;
    },
  };
}
const setupReq = (method: string, url: string, body = ""): IncomingMessage => {
  const r = Readable.from(body ? [Buffer.from(body)] : []) as unknown as IncomingMessage & Record<string, unknown>;
  r.method = method;
  r.url = url;
  (r as { headers: Record<string, string> }).headers = {};
  (r as { socket: unknown }).socket = { remoteAddress: "test" };
  return r as IncomingMessage;
};

const listenUrlMod = await loadRawTs("../src/web-vue/lib/listenUrl.ts");
const { listenUrl: lUrl, isLoopbackHost: lLoop } = (listenUrlMod ?? {}) as {
  listenUrl(origin: string): string;
  isLoopbackHost(h: string): boolean;
};
if (listenUrlMod) {
  await test("listener: share URL and loopback detection", async () => {
    assert.equal(lUrl("http://pi.lan:8080"), "http://pi.lan:8080/listen");
    assert.equal(lLoop("localhost"), true);
    assert.equal(lLoop("127.0.0.1"), true);
    assert.equal(lLoop("pi.lan"), false);
    assert.equal(lLoop("192.168.1.5"), false);
  });
}

await test("listener: /listen gated by snapcast.listener", async () => {
  const lcfg = defaultConfig();
  lcfg.web.username = "u";
  lcfg.web.password = "p";
  lcfg.web.sessionSecret = "sess";
  const path = join(tempDir("listen-"), "config.yaml");
  const hit = () => {
    const r = fakeRes();
    const handled = handleWebRequest(setupReq("GET", "/listen"), r as unknown as ServerResponse, lcfg, path);
    return { r, handled };
  };
  let h = hit();
  assert.equal(h.handled, false, "flag off: /listen not handled (falls through to 404)");
  lcfg.listener = true;
  h = hit();
  assert.equal(h.handled, true, "flag on: /listen handled without a session");
  assert.equal(h.r.statusCode, 200, "flag on: /listen served unauthenticated");
  assert.match(h.r.body, /Encore — Listen/, "flag on: Listener shell served");
  assert.match(h.r.body, /window\.__SOLOIST_LISTEN__=/, "Listener embeds bootstrap server-side");
  assert.ok(h.r.body.includes(JSON.stringify(lcfg.proxy.readonlyToken)), "Listener embeds the Read-only Token");
  lcfg.proxy.token = "CONTROL-SECRET";
  assertNoLeak("listenBootstrap", listenBootstrap(lcfg), ["CONTROL-SECRET", "sess"]);
  assert.equal(configSummary(lcfg).listener, true, "listener reported in config summary");
  assert.equal(normalizeConfig(lcfg).listenerDisplayName, "", "display name defaults blank");
  lcfg.listenerDisplayName = "Party </script>";
  assert.equal(normalizeConfig(lcfg).listenerDisplayName, "Party </script>", "display name round-trips through config");
  assert.equal(normalizeConfig(lcfg).listenerAccent, "", "accent defaults blank (brand teal)");
  for (const [raw, want] of [["#AbCdEf", "#abcdef"], ["14b8a6", "#14b8a6"], ["red", ""], ["#12345", ""]] as const) {
    assert.equal(normalizeHexColor(raw), want, `accent ${raw}`);
  }
  lcfg.listenerAccent = "#8b5cf6";
  assert.ok(listenBootstrap(lcfg).includes('"accent":"#8b5cf6"'), "accent injected into Listener bootstrap");

  const login = () => {
    const r = fakeRes();
    handleWebRequest(setupReq("GET", "/login"), r as unknown as ServerResponse, lcfg, path);
    return r.body;
  };
  assert.match(login(), /window\.__ENCORE_LOGIN__=\{"listener":true\}/, "login page offers the Listener when it's on");
  lcfg.listener = false;
  assert.match(login(), /window\.__ENCORE_LOGIN__=\{"listener":false\}/, "...and not when it's off");
  lcfg.listener = true;
  const lb = listenBootstrap(lcfg);
  assert.ok(lb.includes("Party \\u003c/script>"), "display name injected into bootstrap, '<' escaped");
  assert.ok(!lb.includes("</script>Party") && lb.split("</script>").length === 2, "display name cannot close the script tag");
});

await test("snapcast stream framing (snapserver v0.35.0)", () => {
  const le = (n: number, bytes: number) => Array.from({ length: bytes }, (_, i) => (n >>> (8 * i)) & 0xff);
  const raw = new Uint8Array([...le(2, 2), ...le(7, 2), ...le(3, 2), ...le(10, 4), ...le(20, 4), ...le(30, 4), ...le(40, 4), ...le(0, 4)]);
  assert.equal(raw.length, BASE_HEADER_SIZE);
  assert.deepEqual(decodeHeader(raw), { type: 2, id: 7, refersTo: 3, sent: { sec: 10, usec: 20 }, received: { sec: 30, usec: 40 }, size: 0 });

  const hello = encodeHello(1, { sec: 1, usec: 2 }, { mac: "m", hostName: "h", version: "v", clientName: "c", os: "o", arch: "a", instance: 1, id: "i" });
  const hh = decodeHeader(hello);
  assert.equal(hh.type, MessageType.Hello);
  const hv = new DataView(hello.buffer);
  const jsonLen = hv.getUint32(BASE_HEADER_SIZE, true);
  assert.equal(hh.size, 4 + jsonLen, "hello payload is a u32-prefixed JSON string");
  const j = JSON.parse(new TextDecoder().decode(hello.subarray(BASE_HEADER_SIZE + 4)));
  assert.equal(j.SnapStreamProtocolVersion, 2);
  assert.equal(j.ID, "i");
  assert.equal(j.HostName, "h");

  const tr = encodeTimeRequest(5, { sec: 9, usec: 8 });
  assert.equal(tr.length, BASE_HEADER_SIZE + 8, "time request carries an 8-byte latency timeval");

  const str = (t: string) => [...new TextEncoder().encode(t)];
  const hdrPayload = [...le(4, 4), ...str("flac"), ...le(3, 4), 1, 2, 3];
  const ch = decodeMessage(encodeMessage(MessageType.CodecHeader, 1, 0, { sec: 0, usec: 0 }, new Uint8Array(hdrPayload)));
  assert.ok(ch.type === MessageType.CodecHeader);
  assert.equal(ch.type === MessageType.CodecHeader && ch.codec.codec, "flac");
  assert.deepEqual([...(ch.type === MessageType.CodecHeader ? ch.codec.payload : [])], [1, 2, 3]);

  const chunk = decodeMessage(encodeMessage(MessageType.WireChunk, 2, 0, { sec: 0, usec: 0 }, new Uint8Array([...le(100, 4), ...le(500000, 4), ...le(2, 4), 9, 8])));
  assert.ok(chunk.type === MessageType.WireChunk);
  assert.deepEqual(chunk.type === MessageType.WireChunk && chunk.chunk.timestamp, { sec: 100, usec: 500000 });
  assert.deepEqual([...(chunk.type === MessageType.WireChunk ? chunk.chunk.payload : [])], [9, 8]);

  const sj = [...new TextEncoder().encode('{"bufferMs":900,"latency":20,"volume":80,"muted":true}')];
  const ss = decodeMessage(encodeMessage(MessageType.ServerSettings, 3, 0, { sec: 0, usec: 0 }, new Uint8Array([...le(sj.length, 4), ...sj])));
  assert.ok(ss.type === MessageType.ServerSettings);
  assert.deepEqual(ss.type === MessageType.ServerSettings && ss.settings, { bufferMs: 900, latency: 20, volume: 80, muted: true });

  assert.throws(() => decodeMessage(raw.subarray(0, 10)), /short header/);
  assert.throws(() => decodeMessage(encodeMessage(MessageType.WireChunk, 1, 0, { sec: 0, usec: 0 }, new Uint8Array(20)).subarray(0, 30)), /truncated/);
});

await test("snapcast clock offset from one Time round trip", () => {
  const reply = { header: { type: 4, id: 1, refersTo: 1, sent: msToTimeval(6050), received: msToTimeval(0), size: 8 }, latency: msToTimeval(5040) };
  assert.equal(Math.round(clockOffsetMs(reply, 1090)), 5000);
});

await test("snapcast /stream proxy splices an upgrade to snapserver and strips credentials", async () => {
  let seen = "";
  const upstream = createTcpServer((s) => {
    s.on("data", (d) => {
      seen += d.toString();
      s.write("HTTP/1.1 101 Switching Protocols\r\n\r\nhello");
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  const port = (upstream.address() as { port: number }).port;
  const front = createServer();
  front.on("upgrade", (req, socket, head) => proxyStreamUpgrade(req, socket, head, port));
  await new Promise<void>((r) => front.listen(0, "127.0.0.1", r));
  const fport = (front.address() as { port: number }).port;
  const c = createTcpConnection(fport, "127.0.0.1");
  c.write(`GET ${SNAPSTREAM_PATH} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nCookie: soloist_session=secret\r\nAuthorization: Bearer t\r\nSec-WebSocket-Key: abc\r\n\r\n`);
  let got = "";
  await new Promise<void>((r) => c.on("data", (d) => { got += d.toString(); if (got.includes("hello")) r(); }));
  assert.match(got, /101 Switching Protocols/);
  assert.match(seen, /^GET \/stream HTTP\/1\.1/);
  assert.match(seen, /Sec-WebSocket-Key: abc/);
  assert.doesNotMatch(seen, /cookie|authorization|secret/i, "credentials never reach snapserver");
  c.destroy();
  front.close();
  upstream.close();
  const closed = createServer();
  closed.on("upgrade", (req, socket, head) => proxyStreamUpgrade(req, socket, head, 1));
  await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r));
  const c2 = createTcpConnection((closed.address() as { port: number }).port, "127.0.0.1");
  c2.write("GET /stream HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
  let bad = "";
  await new Promise<void>((r) => { c2.on("data", (d) => (bad += d.toString())); c2.on("close", () => r()); });
  assert.match(bad, /502/, "unreachable snapserver yields 502");
  closed.close();
});

await test("listener /jsonrpc allows only own-id Client.SetVolume", async () => {
  const sec = "s3cret";
  const me = mintListenerId(sec);
  const other = mintListenerId(sec);
  assert.ok(validListenerId(me, sec));
  assert.ok(!validListenerId(me, "other-secret"));
  assert.ok(!validListenerId(`${me.split(".")[0]}.AAAAAAAAAAAAAAAAAAAAAA`, sec));
  const call = (method: string, id: string, volume: unknown = { percent: 40 }) =>
    JSON.stringify({ id: 1, jsonrpc: "2.0", method, params: { id, volume } });
  assert.ok(scopeSetVolume(call("Client.SetVolume", me), me));
  assert.equal(scopeSetVolume(call("Client.SetVolume", other), me), null, "other id rejected");
  assert.equal(scopeSetVolume(call("Server.DeleteClient", me), me), null, "other method rejected");
  assert.equal(scopeSetVolume(call("Client.SetVolume", me, { percent: 101 }), me), null);
  assert.equal(scopeSetVolume(`[${call("Client.SetVolume", me)}]`, me), null, "batch rejected");
  let seen = "";
  const upstream = createServer((req, res) => {
    req.on("data", (d) => (seen += d));
    req.on("end", () => res.end('{"result":1}'));
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  const uport = (upstream.address() as { port: number }).port;
  const front = createServer((req, res) => {
    if (!handleListenerRequest(req, res, sec, uport)) res.writeHead(404).end();
  });
  await new Promise<void>((r) => front.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(front.address() as { port: number }).port}`;
  const ident = (await (await fetch(`${base}/listen/identity?id=junk`)).json()) as { id: string; name: string };
  assert.ok(validListenerId(ident.id, sec), "invalid sticky id is re-minted");
  assert.match(ident.name, /^Encore Listener \u2014 127\.0\.0\.1$/);
  const again = (await (await fetch(`${base}/listen/identity?id=${me}`)).json()) as { id: string };
  assert.equal(again.id, me, "valid sticky id is kept");
  const post = (id: string, body: string) =>
    fetch(`${base}/jsonrpc`, { method: "POST", headers: { "x-encore-listener": id }, body });
  assert.equal((await post(me, call("Client.SetVolume", me))).status, 200);
  assert.match(seen, /"percent":40/);
  assert.equal((await post(me, call("Client.SetVolume", other))).status, 403);
  assert.equal((await post("forged", call("Client.SetVolume", "forged"))).status, 403);
  assert.equal((await fetch(`${base}/jsonrpc`, { method: "POST", body: call("Client.SetVolume", me) })).status, 403, "no header");
  front.close();
  upstream.close();
});

await test("snapserver [http] is enabled by the listener even when snapweb is off", () => {
  const c = defaultConfig();
  c.snapweb = false;
  c.listener = false;
  assert.match(renderSnapserverConf(c), /enabled = false/);
  assert.match(renderSnapserverConf(c), /bind_to_address = 127\.0\.0\.1/, "listener alone stays on loopback");
  c.listener = true;
  assert.match(renderSnapserverConf(c), /enabled = true/);
  c.snapweb = true;
  assert.match(renderSnapserverConf(c), /bind_to_address = 0\.0\.0\.0/, "snapweb keeps the LAN bind");
});

await test("first-run setup gating", async () => {
  const call = (r: ReturnType<typeof fakeRes>, req: IncomingMessage, cfg: Config) =>
    handleWebRequest(req, r as unknown as ServerResponse, cfg, setupCfgPath);

  const setupDir = tempDir("setup-");
  const setupCfgPath = join(setupDir, "config.yaml");
  const scfg = defaultConfig();
  scfg.web.sessionSecret = "sess"; // as ensureSecrets would have minted on boot
  assert.equal(webConfigured(scfg), false, "fresh config: web not configured");
  assert.equal(soloistReady(scfg), false, "fresh config: soloist not ready");

  let r = fakeRes();
  assert.equal(call(r, setupReq("GET", "/setup"), scfg), true, "GET /setup handled in setup mode");
  assert.equal(r.statusCode, 200, "GET /setup served in setup mode");
  assert.match(r.body, /Encore — Setup/, "setup page shell served (Vue mounts the form client-side)");

  r = fakeRes();
  call(r, setupReq("GET", "/"), scfg);
  assert.equal(r.statusCode, 302, "root redirects in setup mode");
  assert.equal(r.headers.location, "/setup", "root redirects to /setup");

  for (const p of ["/api/config", "/api/config-summary", "/api/relay"]) {
    r = fakeRes();
    call(r, setupReq("GET", p), scfg);
    assert.equal(r.statusCode, 503, `${p} fails closed in setup mode`);
  }

  for (const p of ["/login", "/settings", "/lyrics"]) {
    r = fakeRes();
    call(r, setupReq("GET", p), scfg);
    assert.equal(r.statusCode, 302, `GET ${p} redirects in setup mode`);
    assert.equal(r.headers.location, "/setup", `GET ${p} -> /setup`);
  }

  r = fakeRes();
  call(r, setupReq("POST", "/setup", "username=admin&password=pw1&confirm=pw2"), scfg);
  await r.done;
  assert.equal(r.statusCode, 302, "mismatch redirects");
  assert.equal(r.headers.location, "/setup?error=1", "mismatch -> setup error");
  assert.equal(webConfigured(scfg), false, "mismatch did not set creds");

  r = fakeRes();
  call(r, setupReq("POST", "/setup", "username=admin&password=short&confirm=short"), scfg);
  await r.done;
  assert.equal(r.statusCode, 302, "short password redirects");
  assert.equal(r.headers.location, "/setup?error=1", "short password -> setup error");
  assert.equal(webConfigured(scfg), false, "short password did not set creds");

  r = fakeRes();
  call(r, setupReq("POST", "/setup", "username=dj&password=hunter2x&confirm=hunter2x"), scfg);
  await r.done;
  assert.equal(r.statusCode, 302, "valid setup redirects");
  assert.equal(r.headers.location, "/", "valid setup -> logged in at /");
  const setupCookie = r.headers["set-cookie"];
  assert.match(String(setupCookie), new RegExp(`^${SESSION_COOKIE}=[^;]+;`), "valid setup issues a session cookie");
  assert.equal(verifySession(String(setupCookie).slice(SESSION_COOKIE.length + 1).split(";")[0], scfg.web.sessionSecret, scfg.web.password), "dj", "setup session cookie authenticates the new user");
  assert.equal(scfg.web.username, "dj", "username set from setup");
  assert.ok(isPasswordHashed(scfg.web.password), "setup password stored hashed, not cleartext");
  assert.ok(await verifyPassword("hunter2x", scfg.web.password), "setup password verifies");
  assert.equal(webConfigured(scfg), true, "creds now configured");
  const savedSetup = loadConfig(setupCfgPath);
  assert.equal(savedSetup.web.username, "dj", "setup creds persisted to file");
  assert.ok(isPasswordHashed(savedSetup.web.password) && await verifyPassword("hunter2x", savedSetup.web.password), "setup password persisted hashed + verifies");
  assert.equal(soloistReady(scfg), false, "creds only: soloist still not ready (args absent)");

  r = fakeRes();
  call(r, setupReq("GET", "/setup"), scfg);
  assert.equal(r.statusCode, 302, "configured: /setup redirects");
  assert.equal(r.headers.location, "/", "configured: /setup -> /");

  scfg.soloist.deviceName = "Speaker";
  scfg.soloist.apiKey = "key";
  assert.equal(soloistReady(scfg), true, "web creds + soloist args -> ready");
});


await test("setup TOCTOU guard", async () => {
  const raceDir = tempDir("setup-race-");
  const racePath = join(raceDir, "config.yaml");
  const raceCfg = defaultConfig();
  raceCfg.web.sessionSecret = "sess";
  const body = "username=dj&password=hunter2x&confirm=hunter2x";

  const r1 = fakeRes();
  const r2 = fakeRes();
  handleWebRequest(setupReq("POST", "/setup", body), r1 as unknown as ServerResponse, raceCfg, racePath);
  handleWebRequest(setupReq("POST", "/setup", body), r2 as unknown as ServerResponse, raceCfg, racePath);
  await Promise.all([r1.done, r2.done]);

  // Node's fully-synchronous-after-readBody handler means one request's completion
  // (claim through save) always finishes atomically before the other's continuation
  // runs, so the loser may see either this latch or the pre-existing webConfigured()
  // check — either way, exactly one save must win and the account must be uncorrupted.
  assert.deepEqual([r1.statusCode, r2.statusCode], [302, 302], "both requests get a redirect response");
  const locations = [r1.headers.location, r2.headers.location];
  assert.ok(locations.includes("/"), "one request completes setup and is logged straight in at /");
  assert.ok(locations.every((l) => l === "/" || l === "/login" || l === "/setup?error=1"), "no other outcome for a concurrent setup POST");
  assert.equal(webConfigured(raceCfg), true, "the winner's creds were applied");
  assert.equal(loadConfig(racePath).web.username, "dj", "exactly one save persisted, uncorrupted");
  rmSync(raceDir, { recursive: true, force: true });
});


await test("POST /login: valid creds issue a bound session cookie; bad creds rejected", async () => {
  const dir = tempDir("login-");
  const cfgPath = join(dir, "config.yaml");
  const cfg = defaultConfig();
  cfg.web.username = "dj";
  cfg.web.password = hashPassword("hunter2x");
  cfg.web.sessionSecret = "sess";

  const login = (body: string) => {
    const r = fakeRes();
    handleWebRequest(setupReq("POST", "/login", body), r as unknown as ServerResponse, cfg, cfgPath);
    return r;
  };

  let r = login("username=dj&password=hunter2x");
  await r.done;
  assert.equal(r.statusCode, 302, "valid login redirects");
  assert.equal(r.headers.location, "/", "valid login -> /");
  const cookie = r.headers["set-cookie"];
  assert.match(String(cookie), new RegExp(`^${SESSION_COOKIE}=[^;]+;`), "valid login issues a session cookie");
  const token = String(cookie).slice(SESSION_COOKIE.length + 1).split(";")[0];
  assert.equal(verifySession(token, cfg.web.sessionSecret, cfg.web.password), "dj", "issued cookie authenticates the user");

  r = login("username=dj&password=wrong");
  await r.done;
  assert.equal(r.statusCode, 302, "bad password redirects");
  assert.equal(r.headers.location, "/login?error=1", "bad password -> /login?error=1");
  assert.equal(r.headers["set-cookie"], undefined, "bad password issues no cookie");

  r = login("username=mallory&password=hunter2x");
  await r.done;
  assert.equal(r.headers.location, "/login?error=1", "wrong username -> /login?error=1");
  assert.equal(r.headers["set-cookie"], undefined, "wrong username issues no cookie");

  for (let i = 0; i < 3; i++) { r = login("username=dj&password=wrong"); await r.done; }
  r = login("username=dj&password=hunter2x");
  await r.done;
  assert.equal(r.statusCode, 429, "5 failures lock the IP out, even for the right password");
  assert.equal(r.headers["set-cookie"], undefined, "locked-out login issues no cookie");
  rmSync(dir, { recursive: true, force: true });
});


await test("HTTP /api/* routes: authed PUT /api/config persists, unauth 401, GET /api/secret", async () => {
  const dir = tempDir("api-");
  const cfgPath = join(dir, "config.yaml");
  const cfg = defaultConfig();
  cfg.web.username = "dj";
  cfg.web.password = hashPassword("hunter2x");
  cfg.web.sessionSecret = "sess";
  cfg.proxy.token = "proxytok";
  saveConfig(cfgPath, cfg);
  const cookie = `${SESSION_COOKIE}=${signSession("dj", "sess", cfg.web.password)}`;

  const call = (method: string, url: string, opts: { cookie?: string; body?: string } = {}) => {
    const rq = setupReq(method, url, opts.body ?? "");
    if (opts.cookie) (rq as { headers: Record<string, string> }).headers.cookie = opts.cookie;
    const r = fakeRes();
    handleWebRequest(rq, r as unknown as ServerResponse, cfg, cfgPath);
    return r;
  };

  let r = call("PUT", "/api/config", { cookie, body: JSON.stringify({ autoplay: true }) });
  await r.done;
  assert.equal(r.statusCode, 200, "authed PUT /api/config -> 200");
  assert.equal(JSON.parse(r.body).autoplay, true, "PUT response reflects the change");
  assert.equal(cfg.autoplay, true, "PUT applied to the live config in place");
  assert.equal(loadConfig(cfgPath).autoplay, true, "PUT persisted to disk");

  r = call("PUT", "/api/config", { body: JSON.stringify({ autoplay: false }) });
  await r.done;
  assert.equal(r.statusCode, 401, "unauth PUT /api/config -> 401");
  assert.equal(cfg.autoplay, true, "unauth PUT did not mutate the live config");

  r = call("GET", "/api/secret?section=proxy&key=token", { cookie });
  assert.equal(r.statusCode, 200, "authed GET /api/secret -> 200");
  assert.equal(JSON.parse(r.body).value, "proxytok", "reveals the requested allowlisted secret");
  r = call("GET", "/api/secret?section=web&key=password", { cookie });
  assert.equal(r.statusCode, 404, "non-revealable key -> 404");
  rmSync(dir, { recursive: true, force: true });
});


await webTest("highlightJson escapes XSS payloads to inert text", hl, async () => {
  for (const payload of ['<img src=x onerror=alert(1)>', '</code></pre><script>alert(1)</script>']) {
    const out = await highlightJson(JSON.stringify({ v: payload }));
    // hljs wraps tokens in its own <span class="hljs-…"> tags; strip those and any of its
    // closing </span>, then assert no raw < or > from the input survives.
    const bare = out.replace(/<span class="hljs-[^"]*">/g, "").replace(/<\/span>/g, "");
    assert.ok(!bare.includes("<"), `escaped output leaked a raw '<': ${out}`);
    assert.ok(!bare.includes(">"), `escaped output leaked a raw '>': ${out}`);
    assert.ok(out.includes("&lt;") && out.includes("&gt;"), "payload angle brackets should render as entities");
    assert.ok(!out.includes("<img") && !out.includes("<script"), `live tag survived: ${out}`);
  }
});

await webTest("hljs + theme CSS live in the Debug async chunk, not any entry bundle", !BACKEND_ONLY, async () => {
  const webDir = new URL("./web/", import.meta.url);
  const manifest = JSON.parse(readFileSync(new URL(".vite/manifest.json", webDir), "utf8")) as Record<
    string,
    { file: string; isEntry?: boolean; isDynamicEntry?: boolean; imports?: string[]; dynamicImports?: string[]; css?: string[] }
  >;

  const debug = manifest["pages/Debug.vue"];
  assert.ok(debug, "Debug.vue must be its own chunk in the manifest");
  assert.equal(debug.isDynamicEntry, true, "Debug.vue must be a dynamic (lazy) chunk, not an entry");

  const hljsKeys = Object.keys(manifest).filter((k) => k.includes("highlight.js"));
  assert.ok(hljsKeys.some((k) => k.endsWith("/core.js")), "hljs core must be a manifest chunk");
  assert.ok(hljsKeys.some((k) => k.endsWith("/languages/json.js")), "hljs json grammar must be a manifest chunk");
  for (const k of hljsKeys) assert.equal(manifest[k].isDynamicEntry, true, `${k} must be an async chunk`);

  for (const k of hljsKeys) assert.ok((debug.dynamicImports ?? []).includes(k), `Debug chunk must dynamic-import ${k}`);

  for (const [key, rec] of Object.entries(manifest)) {
    if (!rec.isEntry) continue;
    const seen = new Set<string>();
    const stack = [...(rec.imports ?? [])];
    while (stack.length) {
      const cur = stack.pop()!;
      if (seen.has(cur)) continue;
      seen.add(cur);
      assert.ok(!cur.includes("highlight.js"), `entry ${key} statically imports hljs via ${cur}`);
      stack.push(...(manifest[cur]?.imports ?? []));
    }
  }

  assert.ok(debug.css?.length, "Debug chunk must ship a CSS asset (the hljs theme)");
  const themeCss = readFileSync(new URL(debug.css![0], webDir), "utf8");
  assert.ok(themeCss.includes(".hljs"), "Debug chunk CSS must contain hljs theme rules");
});


await webTest("useAppControl sync lifecycle (status/stale/rings/reseed)", appctl, async () => {
  const { factory, sockets } = fakeSocketFactory();
  const ac = createAppControl({ url: "ws://x/ws/app", socketFactory: factory, backoffBaseMs: 1, frameRing: 3, webhookRing: 5 });
  ac.start();
  ac.start(); // idempotent: no second socket
  assert.equal(sockets.length, 1, "start opens exactly one socket");
  assert.equal(ac.connected.value, false, "not connected before open");
  assert.equal(ac.stale.value, true, "stale before any status arrives (never green while blind)");

  const s = ac.subscribe(["frame", "webhooks"]);
  sockets[0].open();
  assert.equal(ac.connected.value, true, "connected on open");
  assert.deepEqual(new Set(JSON.parse(sockets[0].sent.at(-1)!).streams), new Set(["proxy_status", "frame", "webhooks"]), "subscribes proxy_status implicitly plus consumer streams");

  const st = { soloist: { state: "running", upstream: true, loggedIn: true }, clients: 2, relay: emptyRelay, webhook: null };
  sockets[0].deliver("proxy_status", st);
  assert.deepEqual(ac.status.value, st, "status reflects the latest proxy_status");
  assert.equal(ac.stale.value, false, "a fresh proxy_status clears stale");

  sockets[0].raw("not json");
  sockets[0].raw({ not: "a string" });
  sockets[0].deliver("proxy_status", { junk: true } as any);
  assert.deepEqual(ac.status.value, { junk: true }, "a well-formed proxy_status still applies; malformed frames were inert");

  for (let i = 0; i < 5; i++) sockets[0].deliver("frame", { n: i });
  assert.deepEqual(s.frames.map((f: any) => f.n), [2, 3, 4], "frame ring keeps only the last frameRing items, oldest evicted");

  sockets[0].deliver("webhooks", [{ at: 1 }, { at: 2 }]);
  assert.deepEqual(s.webhooks.map((w: any) => w.at), [1, 2], "on-subscribe history dump replaces the webhooks buffer");
  sockets[0].deliver("webhooks", { at: 3 });
  assert.deepEqual(s.webhooks.map((w: any) => w.at), [1, 2, 3], "a live delivery appends to the buffer");
  sockets[0].deliver("webhooks", [{ at: 10 }, { at: 11 }, { at: 12 }, { at: 13 }, { at: 14 }, { at: 15 }, { at: 16 }]);
  assert.deepEqual(s.webhooks.map((w: any) => w.at), [12, 13, 14, 15, 16], "an oversized history dump is ring-capped to webhookRing (last N)");

  // A reopened subscription seeds from the retained master buffers, so a Debug Page reopened
  // via client-side nav paints from the last snapshot instead of blank.
  const reopened = ac.subscribe(["frame", "webhooks"]);
  assert.deepEqual(reopened.frames.map((f: any) => f.n), [2, 3, 4], "reopened subscription seeds frames from the master buffer");
  assert.deepEqual(reopened.webhooks.map((w: any) => w.at), [12, 13, 14, 15, 16], "reopened subscription seeds webhooks from the master buffer");

  sockets[0].close();
  assert.equal(ac.connected.value, false, "connected=false after the socket closes");
  assert.equal(ac.stale.value, true, "connected=false surfaces as stale status to consumers");
  ac.stop();
});


await webTest("useAppControl bluetooth prompt set/answer/closed", appctl, async () => {
  const { factory, sockets } = fakeSocketFactory();
  const ac = createAppControl({ url: "ws://x/ws/app", socketFactory: factory, backoffBaseMs: 1 });
  ac.start();
  sockets[0].open();
  assert.equal(ac.bluetoothPrompt.value, null, "no prompt initially");
  const prompt = { id: "p1", kind: "confirm", name: "Boom", passkey: "482019", deadline: Date.now() + 30000 };
  sockets[0].deliver("bluetooth_prompt", prompt);
  assert.deepEqual(ac.bluetoothPrompt.value, prompt, "a prompt message sets bluetoothPrompt");
  sockets[0].deliver("bluetooth_prompt", { id: "other", closed: true });
  assert.equal((ac.bluetoothPrompt.value as { id: string } | null)?.id, "p1", "closed for another id leaves the prompt");
  sockets[0].deliver("bluetooth_prompt", { id: "p1", closed: true });
  assert.equal(ac.bluetoothPrompt.value, null, "closed for the same id clears the prompt");
  assert.ok(!JSON.parse(sockets[0].sent.at(-1)!).streams.includes("bluetooth_prompt"), "bluetooth_prompt is implicit, never subscribed");

  sockets[0].deliver("bluetooth_prompt", { ...prompt, id: "p2", kind: "pin" });
  const before = sockets[0].sent.length;
  ac.answerBluetoothPrompt("1234");
  assert.deepEqual(JSON.parse(sockets[0].sent[before]), { type: "bluetooth_answer", id: "p2", value: "1234" }, "answer is sent over the socket");
  assert.equal(ac.bluetoothPrompt.value, null, "answering clears the prompt");
  ac.answerBluetoothPrompt(null);
  assert.equal(sockets[0].sent.length, before + 1, "answering with no prompt sends nothing");

  sockets[0].deliver("bluetooth_prompt", { ...prompt, id: "p3" });
  sockets[0].close();
  assert.equal(ac.bluetoothPrompt.value, null, "a dropped socket clears the prompt");
  ac.stop();
});


await webTest("useAppControl reconnect & heartbeat age-out", appctl, async () => {
  const { factory, sockets } = fakeSocketFactory();
  const ac = createAppControl({ url: "ws://x/ws/app", socketFactory: factory, backoffBaseMs: 1, staleMs: 20 });
  const a = ac.subscribe(["frame"]);
  const b = ac.subscribe(["clients"]);
  sockets[0].open();
  assert.deepEqual(
    new Set(JSON.parse(sockets[0].sent.at(-1)!).streams),
    new Set(["proxy_status", "frame", "clients"]),
    "opening subscribes the union of consumer streams plus proxy_status",
  );
  sockets[0].deliver("frame", { type: "playback_state", n: 1 });
  sockets[0].deliver("clients", [{ id: "c1" }]);
  assert.equal(a.frames.length, 1, "consumer A receives its frame");
  assert.deepEqual(b.clients.map((c: any) => c.id), ["c1"], "consumer B receives the clients snapshot");

  a.dispose();
  a.dispose(); // idempotent: a second call is a no-op, not a throw
  sockets[0].close(); // schedules a reconnect (backoffBaseMs 1ms)
  for (let i = 0; i < 400 && sockets.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(sockets.length, 2, "reconnect opened a fresh socket");
  sockets[1].open();
  assert.deepEqual(
    new Set(JSON.parse(sockets[1].sent.at(-1)!).streams),
    new Set(["proxy_status", "clients"]),
    "reconnect resubscribes only live streams — disposed A's 'frame' is gone",
  );
  sockets[1].deliver("frame", { n: 2 });
  sockets[1].deliver("clients", [{ id: "c1" }, { id: "c2" }]);
  assert.equal(a.frames.length, 1, "disposed A gets nothing after reconnect (no leaked listener)");
  assert.deepEqual(b.clients.map((c: any) => c.id), ["c1", "c2"], "B's buffer persists across reconnect and keeps updating");

  sockets[1].deliver("proxy_status", { soloist: { state: null, upstream: true, loggedIn: null }, clients: 0, relay: emptyRelay, webhook: null });
  assert.equal(ac.stale.value, false, "fresh status is not stale");
  assert.equal(ac.connected.value, true, "socket is connected");
  await new Promise((r) => setTimeout(r, 120)); // several watchdog ticks past staleMs, no new heartbeat
  assert.equal(ac.stale.value, true, "status ages out to stale after the heartbeat stops");
  assert.equal(ac.connected.value, true, "the connection itself is still open");
  ac.stop();
});


await webTest("menuStatus derivation & precedence (ADR-0017)", menuStatusMod, async () => {
  assert.equal(mWorst(["green", "green"]), "green");
  assert.equal(mWorst(["green", "amber", "green"]), "amber");
  assert.equal(mWorst(["amber", "red", "green"]), "red");
  assert.equal(mWorst([]), "green", "no lines defaults to green");

  const okSoloist = { state: "running", upstream: true, loggedIn: true };
  const base = { appLive: true, dataConnected: true, soloist: okSoloist, relay: { enabled: false, connected: false }, webhookOk: null };
  assert.equal(mBadge(base), "green", "all healthy is green");
  assert.equal(mBadge({ ...base, appLive: false }), "red", "app-control stale/disconnected is red");
  assert.equal(mBadge({ ...base, dataConnected: false }), "red", "data connection down is red");
  for (const state of ["stopped", "backoff", "expired-reacquiring"]) {
    assert.equal(mBadge({ ...base, soloist: { state, upstream: false, loggedIn: null } }), "red", `${state} is red`);
  }
  assert.equal(mBadge({ ...base, dataConnected: false, relay: { enabled: true, connected: false } }), "red", "red outranks amber");
  assert.equal(mBadge({ ...base, soloist: { state: "running", upstream: true, loggedIn: false } }), "amber", "waiting for login is amber");
  assert.equal(mBadge({ ...base, relay: { enabled: true, connected: false } }), "amber", "relay enabled+disconnected is amber");
  assert.equal(mBadge({ ...base, webhookOk: false }), "amber", "failed webhook is amber");
  assert.equal(mBadge({ ...base, relay: { enabled: true, connected: true }, webhookOk: true }), "green", "healthy relay + webhook is green");

  const soloist = { state: "running", upstream: true, loggedIn: true };
  assert.equal(mSoloist(soloist, false, true), "red", "soloist line is red when app-control is stale");
  assert.equal(mText(soloist, false, true), "Unknown", "soloist text is Unknown when stale");
  assert.equal(mRelay({ enabled: true, connected: false }, false), "green", "relay amber is suppressed when stale");
  assert.equal(mWebhook(false, false), "green", "webhook amber is suppressed when stale");
  assert.equal(mText(soloist, true, true), "Logged in");
  assert.equal(mText({ state: "running", upstream: true, loggedIn: false }, true, true), "Waiting for login");
  assert.equal(mText({ state: "stopped", upstream: false, loggedIn: null }, true, true), "Down");
  assert.equal(mText(soloist, true, false), "Disconnected", "data stream down shows Disconnected");

  const ice = { enabled: true, connected: false, listeners: null, lastError: null };
  assert.equal(mBadge({ ...base, icecast: ice }), "amber", "Icecast enabled but not connected is amber");
  assert.equal(mBadge({ ...base, icecast: { ...ice, connected: true } }), "green", "live Icecast is green");
  assert.equal(mBadge({ ...base, icecast: null }), "green", "no Icecast (standalone) is green");
  assert.equal(mIceText(null, true), "—");
  assert.equal(mIceText({ ...ice, enabled: false }, true), "Off");
  assert.equal(mIceText(ice, true), "Connecting…");
  assert.equal(mIceText({ ...ice, lastError: "401" }, true), "Not connected");
  assert.equal(mIceText({ ...ice, connected: true, listeners: 3 }, true), "Live · 3");
  assert.equal(mIceText({ ...ice, connected: true }, false), "—", "stale shows no value");
});

await webTest("useConfig.trySave guards the Enter-to-save path", useConfigMod, async () => {
  const { config, trySave, dirty, status } = loadUseConfig();
  const origFetch = globalThis.fetch;
  const snapshot = JSON.parse(JSON.stringify(config));
  const calls: { url: string; method: string }[] = [];
  globalThis.fetch = (async (url: any, opts: any) => {
    calls.push({ url: String(url), method: opts?.method ?? "GET" });
    return { ok: true, json: async () => ({}) } as any;
  }) as any;
  try {
    assert.equal(dirty.value, false, "starts clean");
    trySave();
    assert.equal(calls.length, 0, "clean config: trySave issues no request");

    (config as any).relay = { url: "wss://x" };
    assert.equal(dirty.value, true, "editing the working copy marks it dirty");
    trySave();
    await new Promise((r) => setTimeout(r, 0));
    const puts = calls.filter((c) => c.method === "PUT");
    assert.equal(puts.length, 1, "dirty config: trySave issues exactly one PUT");
    assert.ok(puts[0].url.includes("/api/config"), "trySave saves via PUT /api/config");
  } finally {
    globalThis.fetch = origFetch;
    // Restore the shared useConfig singleton so later tests see a clean slate and the
    // pending "saved"->"idle" timer from save() becomes a no-op.
    for (const k of Object.keys(config)) delete config[k];
    Object.assign(config, snapshot);
    status.value = "idle";
  }
});

// A failed PUT must land in "error" (never stay "saving") with the server's message and
// leave edits dirty so Save re-enables, and a later success must clear back to saved/idle
// (UX-C1): otherwise the save bar hangs on "Saving…" and the user's edits look in-flight.
await webTest("useConfig.save surfaces failures and recovers", useConfigMod, async () => {
  const { config, save, restartSoloist, dirty, status, error } = loadUseConfig();
  const origFetch = globalThis.fetch;
  const snapshot = JSON.parse(JSON.stringify(config));
  let ok = false;
  // A successful PUT echoes the pristine snapshot: config reconciles back to clean, which
  // both proves the recovery path and leaves the shared singleton untouched for later tests.
  globalThis.fetch = (async (_url: any, opts: any) => {
    if (opts?.method === "PUT" && !ok) {
      return { ok: false, status: 500, json: async () => ({ error: "failed to save config" }) } as any;
    }
    return { ok: true, json: async () => (opts?.method === "PUT" ? snapshot : {}) } as any;
  }) as any;
  try {
    (config as any).relay = { url: "wss://x" };
    assert.equal(dirty.value, true, "editing the working copy marks it dirty");

    await save();
    assert.equal(status.value, "error", "a failed PUT lands in error, never stays saving");
    assert.ok(error.value.includes("failed to save config"), "the server message is surfaced");
    assert.equal(dirty.value, true, "edits stay dirty so Save re-enables for a retry");

    ok = true;
    await save();
    assert.equal(status.value, "saved", "a retry that succeeds clears the error state");
    assert.equal(error.value, "", "the error message clears on a successful save");
    assert.equal(dirty.value, false, "a successful save reconciles the working copy");

    status.value = "error";
    error.value = "Restart failed — boom";
    await restartSoloist();
    assert.equal(status.value, "idle", "a successful restart clears a lingering error status");
    assert.equal(error.value, "", "a successful restart clears the stale error message");
  } finally {
    globalThis.fetch = origFetch;
    for (const k of Object.keys(config)) delete config[k];
    Object.assign(config, snapshot);
    status.value = "idle";
    error.value = "";
  }
});

await webTest("useConfig.beforeUnloadGuard guards unsaved edits", useConfigMod, async () => {
  const { config, dirty } = loadUseConfig();
  const snapshot = JSON.parse(JSON.stringify(config));
  const mkEvent = () => {
    let prevented = false;
    return { prevented: () => prevented, returnValue: undefined as unknown, preventDefault() { prevented = true; } };
  };
  try {
    assert.equal(dirty.value, false, "starts clean");
    const clean = mkEvent();
    beforeUnloadGuard(clean as any);
    assert.equal(clean.prevented(), false, "clean config: no beforeunload prompt");
    assert.equal(clean.returnValue, undefined, "clean config: returnValue left untouched");

    (config as any).relay = { url: "wss://x" };
    assert.equal(dirty.value, true, "editing the working copy marks it dirty");
    const editing = mkEvent();
    beforeUnloadGuard(editing as any);
    assert.equal(editing.prevented(), true, "dirty config: preventDefault fires the prompt");
    assert.equal(editing.returnValue, "", "dirty config: returnValue set for legacy browsers");
  } finally {
    for (const k of Object.keys(config)) delete config[k];
    Object.assign(config, snapshot);
  }
});

// dirtyCount powers the discard-confirm prompt's "N unsaved changes" copy: it counts changed
// leaf fields against the last saved snapshot, independent of `dirty`'s boolean. The singleton
// starts clean (previous test restored it), so no fetch stub / save() round-trip is needed.
await webTest("useConfig.dirtyCount counts changed fields", useConfigMod, async () => {
  const { config, dirtyCount, dirty } = loadUseConfig();
  const snapshot = JSON.parse(JSON.stringify(config));
  try {
    assert.equal(dirty.value, false, "starts clean");
    assert.equal(dirtyCount.value, 0, "no changes yet");

    (config as any).relay = { url: "wss://x" };
    assert.equal(dirtyCount.value, 1, "one changed field in a new section");

    (config as any).webhooks = { secret: "abc" };
    assert.equal(dirtyCount.value, 2, "a second changed field in another section");

    (config as any).relay.token = "xyz";
    assert.equal(dirtyCount.value, 3, "a third changed field bumps the count again");
  } finally {
    for (const k of Object.keys(config)) delete config[k];
    Object.assign(config, snapshot);
  }
});

await test("main.ts arg parsing, runtime-flag wiring & signal handling (TEST-L1)", async () => {
  const none = parseMainArgs([]);
  assert.equal(none.docker, false, "no args -> docker false");
  assert.equal(none.config, undefined, "no args -> config undefined");
  assert.equal(none.pipewireDevice, undefined, "no args -> pipewireDevice undefined");

  assert.equal(parseMainArgs(["--config", "/tmp/x.yaml"]).config, "/tmp/x.yaml", "--config sets config");
  assert.equal(parseMainArgs(["--docker"]).docker, true, "--docker sets docker true");
  assert.equal(
    parseMainArgs(["--pipewire-device", "alsa_out.foo"]).pipewireDevice,
    "alsa_out.foo",
    "--pipewire-device sets pipewireDevice",
  );

  const combined = parseMainArgs(["--config", "/tmp/y.yaml", "--docker", "--pipewire-device", "alsa_out.bar"]);
  assert.deepEqual(
    combined,
    { config: "/tmp/y.yaml", docker: true, pipewireDevice: "alsa_out.bar" },
    "combined argv parses all three flags together",
  );

  // applyRuntimeFlags: reset global runtime state first so this block is order-independent.
  setDockerMode(false);
  setPipewireDeviceOverride("");
  assert.equal(isDockerMode(), false, "precondition: docker mode reset");

  applyRuntimeFlags({ docker: true, pipewireDevice: "dev.x" });
  assert.equal(isDockerMode(), true, "applyRuntimeFlags(docker:true) enables docker mode");
  assert.equal(getPipewireDeviceOverride(), "dev.x", "applyRuntimeFlags sets the pipewire device override");

  applyRuntimeFlags({ docker: false });
  assert.equal(isDockerMode(), true, "applyRuntimeFlags(docker:false) does not clear an already-set docker mode");

  // Reset global runtime state so other tests (e.g. a pipewire test reading these) aren't polluted.
  setDockerMode(false);
  setPipewireDeviceOverride("");

  const handlers: Record<string, (...a: unknown[]) => void> = {};
  const fakeProc = {
    on(event: string, fn: (...a: unknown[]) => void) {
      handlers[event] = fn;
    },
  } as unknown as Pick<NodeJS.Process, "on">;
  const controller = new AbortController();
  installShutdownHandlers(fakeProc, () => controller.abort());
  assert.equal(typeof handlers.SIGINT, "function", "SIGINT handler registered");
  assert.equal(typeof handlers.SIGTERM, "function", "SIGTERM handler registered");

  assert.equal(controller.signal.aborted, false, "not aborted before signal");
  handlers.SIGINT();
  assert.equal(controller.signal.aborted, true, "invoking the SIGINT handler aborts the controller");

  const controller2 = new AbortController();
  const handlers2: Record<string, (...a: unknown[]) => void> = {};
  installShutdownHandlers(
    { on: (event: string, fn: (...a: unknown[]) => void) => { handlers2[event] = fn; } } as unknown as Pick<NodeJS.Process, "on">,
    () => controller2.abort(),
  );
  assert.equal(typeof handlers2.SIGTERM, "function", "SIGTERM handler registered on a second install");
  handlers2.SIGTERM();
  assert.equal(controller2.signal.aborted, true, "invoking the SIGTERM handler aborts its controller");
});

// Shutdown watchdog (ARCH-L3): graceful teardown awaits server.close(), which can hang on
// lingering keep-alive connections. armShutdownWatchdog force-exits after a bound so a stuck
// teardown can never wedge the process. The timer is unref'd so it never keeps a clean
// shutdown alive on its own.
await test("shutdown watchdog force-exits a hung teardown (ARCH-L3)", async () => {
  assert.equal(SHUTDOWN_TIMEOUT_MS, 15_000, "shutdown bound is 15s");

  let firedCb: (() => void) | undefined;
  let scheduledMs: number | undefined;
  let unrefCalls = 0;
  const exitCodes: number[] = [];
  const logs: string[] = [];

  armShutdownWatchdog(SHUTDOWN_TIMEOUT_MS, {
    setTimer: (cb, ms) => {
      firedCb = cb;
      scheduledMs = ms;
      return { unref: () => { unrefCalls++; } };
    },
    exit: (code) => { exitCodes.push(code); },
    log: (msg) => { logs.push(msg); },
  });

  assert.equal(scheduledMs, SHUTDOWN_TIMEOUT_MS, "watchdog schedules at the shutdown bound");
  assert.equal(unrefCalls, 1, "watchdog timer is unref'd so it never holds the loop open");
  assert.deepEqual(exitCodes, [], "watchdog does not exit before the timer fires");

  firedCb?.();
  assert.deepEqual(exitCodes, [1], "watchdog force-exits with code 1 when the timer fires");
  assert.ok(logs.some((m) => m.includes("forcing exit")), "watchdog logs the forced exit");
});

const waitUntil = async (pred: () => boolean, tries = 400): Promise<void> => {
  for (let i = 0; i < tries && !pred(); i++) await new Promise((r) => setTimeout(r, 10));
};

await test("SoloistRelay: empty url short-circuits — disabled, never dials", async () => {
  // The relay would dial this exact server once a url points at it, so 0 dials while the url is
  // empty then 1 after apply() proves the short-circuit gates dialing, not a dead fixture.
  const relaySrv = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(relaySrv, "listening");
  const port = (relaySrv.address() as { port: number }).port;
  let dials = 0;
  relaySrv.on("connection", () => dials++);

  const cfg = defaultConfig();
  cfg.relay.url = "";
  cfg.relay.authorization = "";
  const relay = new SoloistRelay(new SoloistHub("ws://127.0.0.1:1"), cfg);
  const running = relay.run();
  try {
    await new Promise((r) => setTimeout(r, 100)); // let the run loop reach its park
    assert.equal(relay.status.enabled, false, "empty url -> relay reports disabled");
    assert.equal(relay.status.connected, false, "disabled relay is never connected");
    assert.equal(dials, 0, "disabled relay never dials");

    cfg.relay.url = `ws://127.0.0.1:${port}`;
    relay.apply();
    await waitUntil(() => relay.status.connected);
    assert.equal(relay.status.connected, true, "apply() with a url dials and connects");
    assert.equal(dials, 1, "exactly one dial, only after the url was set");
  } finally {
    relay.stop();
    await running;
    relaySrv.close();
  }
});

await test("SoloistRelay: reconnects after the relay server drops mid-run", async () => {
  const relaySrv = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(relaySrv, "listening");
  const port = (relaySrv.address() as { port: number }).port;
  const serverConns: WebSocket[] = [];
  relaySrv.on("connection", (ws) => serverConns.push(ws));

  const cfg = defaultConfig();
  cfg.relay.url = `ws://127.0.0.1:${port}`;
  cfg.relay.authorization = "";
  const relay = new SoloistRelay(new SoloistHub("ws://127.0.0.1:1"), cfg);
  const running = relay.run();
  try {
    await waitUntil(() => relay.status.connected);
    assert.equal(relay.status.connected, true, "relay connects to the live server");
    assert.equal(serverConns.length, 1, "exactly one dial before the drop");

    serverConns[0].close();
    await waitUntil(() => !relay.status.connected);
    assert.equal(relay.status.connected, false, "relay observes the drop");

    await waitUntil(() => relay.status.connected); // backoff base is 0.5s
    assert.equal(relay.status.connected, true, "relay reconnects after the drop");
    assert.ok(serverConns.length >= 2, "relay re-dialled the server");
  } finally {
    relay.stop();
    await running;
    for (const ws of serverConns) ws.terminate();
    relaySrv.close();
  }
});

await test("SoloistRelay: backoff grows between dials while the relay is unreachable", async () => {
  // A raw TCP listener that destroys each socket before the WS handshake completes, so every
  // dial errors (never opens) and backoff is never reset by a successful connect.
  const attempts: number[] = [];
  const tcp = createTcpServer((sock) => { attempts.push(Date.now()); sock.destroy(); });
  await new Promise<void>((r) => tcp.listen(0, "127.0.0.1", () => r()));
  const port = (tcp.address() as { port: number }).port;

  const cfg = defaultConfig();
  cfg.relay.url = `ws://127.0.0.1:${port}`;
  const relay = new SoloistRelay(new SoloistHub("ws://127.0.0.1:1"), cfg);
  const running = relay.run();
  try {
    // Base 0.5s, doubling: dials land at ~0, 0.5s, 1.5s. Collect three to compare the gaps.
    await waitUntil(() => attempts.length >= 3, 500);
    assert.ok(attempts.length >= 3, `expected >=3 dials, saw ${attempts.length}`);
    const gap1 = attempts[1] - attempts[0];
    const gap2 = attempts[2] - attempts[1];
    assert.ok(gap2 > gap1 + 200, `backoff grows: gap2 ${gap2}ms should exceed gap1 ${gap1}ms`);
    assert.equal(relay.status.connected, false, "never connected while unreachable");
    assert.equal(relay.status.enabled, true, "a configured url leaves the relay enabled");
    assert.ok(relay.status.lastError, "an unreachable relay records a lastError");
  } finally {
    relay.stop();
    await running;
    tcp.close();
  }
});


const A2DP = "0000110b-0000-1000-8000-00805f9b34fb";
const V = (signature: string, value: unknown) => new Variant(signature, value);
// Server-side fixtures carry typed Variants (what a service sends); clients read them back as plain values.
type Objs = Record<string, Record<string, Record<string, Variant>>>;
const btDevice = (adapter: string, mac: string, o: { name?: string; paired?: boolean; connected?: boolean; uuids?: string[]; icon?: string; cod?: number }) => [
  `${adapter}/dev_${mac.replace(/:/g, "_")}`,
  {
    "org.bluez.Device1": {
      Address: V("s", mac),
      Alias: V("s", o.name ?? mac),
      Paired: V("b", o.paired ?? true),
      Connected: V("b", o.connected ?? false),
      UUIDs: V("as", o.uuids ?? [A2DP]),
      ...(o.icon ? { Icon: V("s", o.icon) } : {}),
      ...(o.cod !== undefined ? { Class: V("u", o.cod) } : {}),
    },
  },
] as const;

// BlueZ publishes its whole tree through ObjectManager at "/". dbus-native answers ObjectManager itself
// from what the service exported, which can't model a hand-edited fixture tree, so the fake answers
// GetManagedObjects from `objects` ahead of the library.
class FakeObjectManager {
  objects: Objs = {};
  serve(owner: MessageBus) {
    owner.exportObjectManager("/"); // so introspection advertises the interface
    const conn = owner.connection;
    const original = conn.listeners("message") as ((m: Message) => void)[];
    conn.removeAllListeners("message");
    conn.on("message", (msg: Message) => {
      if (msg.type === 1 && msg.interface === "org.freedesktop.DBus.ObjectManager" && msg.member === "GetManagedObjects") {
        conn.message({ type: 2, serial: (owner as unknown as { nextSerial(): number }).nextSerial(), replySerial: msg.serial, destination: msg.sender, signature: "a{oa{sa{sv}}}", body: [this.objects] });
        return;
      }
      for (const listener of original) listener(msg);
    });
  }
}

async function withDbus(
  objects: Objs | null,
  fn: (address: string, owner: MessageBus, mgr: FakeObjectManager) => Promise<void>,
) {
  const daemon = spawn("dbus-daemon", ["--session", "--nofork", "--print-address"], { stdio: ["ignore", "pipe", "inherit"] });
  const address = await new Promise<string>((resolve, reject) => {
    daemon.once("error", reject);
    daemon.stdout!.once("data", (d) => resolve(String(d).trim()));
  });
  let owner: MessageBus | undefined;
  try {
    const mgr = new FakeObjectManager();
    if (objects) {
      owner = sessionBus({ busAddress: address });
      mgr.objects = objects;
      mgr.serve(owner);
      await owner.requestName("org.bluez", 0);
    }
    await fn(address, owner as MessageBus, mgr);
  } finally {
    await owner?.close();
    daemon.kill();
  }
}
const btConnect = (address: string) => () => sessionBus({ busAddress: address });
const ADAPTER = (path: string) => [path, { "org.bluez.Adapter1": { Address: V("s", "00:11:22:33:44:55") } }] as const;

await test("bluetooth: lists paired audio devices with connected state from BlueZ", async () => {
  const objs = Object.fromEntries([
    ADAPTER("/org/bluez/hci0"),
    btDevice("/org/bluez/hci0", "4C:87:5D:12:A0:3F", { name: "JBL Flip 6", connected: true }),
    btDevice("/org/bluez/hci0", "F4:4E:FD:61:0B:92", { name: "Kitchen Speaker" }),
    btDevice("/org/bluez/hci0", "AA:AA:AA:AA:AA:01", { name: "Icon but no A2DP sink", uuids: [], icon: "audio-headset" }),
    btDevice("/org/bluez/hci0", "AA:AA:AA:AA:AA:02", { name: "Unpaired speaker", paired: false }),
    btDevice("/org/bluez/hci0", "AA:AA:AA:AA:AA:03", { name: "Keyboard", uuids: ["00001124-0000-1000-8000-00805f9b34fb"], icon: "input-keyboard" }),
  ]);
  await withDbus(objs, async (addr) => {
    const st = await listBluetooth(btConnect(addr));
    assert.equal(st.available, true);
    assert.deepEqual(st.devices, [
      { address: "4C:87:5D:12:A0:3F", name: "JBL Flip 6", connected: true },
      { address: "F4:4E:FD:61:0B:92", name: "Kitchen Speaker", connected: false },
    ]);
  });
});

await test("bluetooth: BlueZ with an adapter and no devices is available but empty", async () => {
  await withDbus(Object.fromEntries([ADAPTER("/org/bluez/hci0")]), async (addr) => {
    assert.deepEqual(await listBluetooth(btConnect(addr)), { available: true, devices: [] });
  });
});

await test("bluetooth: no adapter or no BlueZ on the bus reads as unavailable without erroring", async () => {
  await withDbus({}, async (addr) => {
    assert.deepEqual(await listBluetooth(btConnect(addr)), { available: false, devices: [] }, "BlueZ with no adapter");
  });
  await withDbus(null, async (addr) => {
    assert.deepEqual(await listBluetooth(btConnect(addr)), { available: false, devices: [] }, "org.bluez absent from the bus");
  });
  const dead = () => sessionBus({ busAddress: "unix:path=/nonexistent/encore-test-bus" });
  assert.deepEqual(await listBluetooth(dead), { available: false, devices: [] }, "no bus at all");
});

await test("bluetooth: only the default adapter's devices are listed", async () => {
  const objs = Object.fromEntries([
    ADAPTER("/org/bluez/hci1"),
    ADAPTER("/org/bluez/hci0"),
    btDevice("/org/bluez/hci0", "4C:87:5D:12:A0:3F", { name: "On default" }),
    btDevice("/org/bluez/hci1", "F4:4E:FD:61:0B:92", { name: "On second adapter" }),
  ]);
  await withDbus(objs, async (addr) => {
    const st = await listBluetooth(btConnect(addr));
    assert.deepEqual(st.devices.map((d) => d.name), ["On default"]);
  });
});

// dbus-native answers a failed handler with the thrown error's `dbusName`.
const bluezFail = (dbusName: string, message: string) => Object.assign(new Error(message), { dbusName });

class FakeDevice1 {
  calls = 0;
  onDisconnected = () => {};
  failMessage = "Host is down";
  constructor(private failures: number, private onConnected: () => void) {}
  readonly iface = defineInterface({
    name: "org.bluez.Device1",
    methods: {
      Connect: { handler: () => {
        this.calls++;
        if (this.calls <= this.failures) throw bluezFail("org.bluez.Error.Failed", this.failMessage);
        this.onConnected();
        return null;
      } },
      Disconnect: { handler: () => { this.onDisconnected(); return null; } },
    },
  });
}

const SPEAKER = "4C:87:5D:12:A0:3F";
const SPEAKER_NODE = "bluez_output.4C_87_5D_12_A0_3F.1";

async function withSpeaker(failures: number, fn: (addr: string, dev: FakeDevice1, cfgFor: (outs: string[]) => ReturnType<typeof defaultConfig>) => Promise<void>) {
  const [path, ifaces] = btDevice("/org/bluez/hci0", SPEAKER, { name: "JBL Flip 6" });
  const objs: Objs = Object.fromEntries([ADAPTER("/org/bluez/hci0")]);
  objs[path] = ifaces as unknown as Objs[string];
  await withDbus(objs, async (addr, owner) => {
    const dev = new FakeDevice1(failures, () => { objs[path]["org.bluez.Device1"].Connected = V("b", true); });
    dev.onDisconnected = () => { objs[path]["org.bluez.Device1"].Connected = V("b", false); };
    await owner.export(path, dev.iface);
    await fn(addr, dev, (outs) => { const c = defaultConfig(); c.audio.outputs = outs; return c; });
  });
}

const fakeClock = () => {
  const c = { t: 1_000_000, now: () => c.t };
  return c;
};
const reconnectOpts = (addr: string, clock: { now: () => number }, docker: boolean, override = "") => ({
  connect: btConnect(addr), now: clock.now, setTimer: () => 0, clearTimer: () => {}, docker: () => docker, override: () => override,
});

await test("bluetooth reconnect: Docker selected device reconnects after Connect fails then succeeds", async () => {
  await withSpeaker(1, async (addr, dev, cfgFor) => {
    const clock = fakeClock();
    const r = startBluetoothReconnector(cfgFor(["snapcast", SPEAKER_NODE]), reconnectOpts(addr, clock, true));
    await r.tick();
    assert.equal(dev.calls, 1, "first attempt fails");
    clock.t += RECONNECT_BASE_MS;
    await r.tick();
    assert.equal(dev.calls, 2, "retried after the backoff and succeeded");
    assert.equal((await listBluetooth(btConnect(addr))).devices[0].connected, true);
    r.stop();
  });
});

await test("bluetooth reconnect: standalone output device reconnects (config value or CLI override)", async () => {
  for (const [cfgDevice, override] of [[SPEAKER_NODE, ""], ["", SPEAKER_NODE]]) {
    await withSpeaker(1, async (addr, dev, cfgFor) => {
      const clock = fakeClock();
      const cfg = cfgFor([]);
      cfg.soloist.pipewireDevice = cfgDevice;
      const r = startBluetoothReconnector(cfg, reconnectOpts(addr, clock, false, override));
      await r.tick();
      clock.t += RECONNECT_BASE_MS;
      await r.tick();
      assert.equal(dev.calls, 2);
      assert.equal((await listBluetooth(btConnect(addr))).devices[0].connected, true);
      r.stop();
    });
  }
});

await test("bluetooth reconnect: backoff doubles slowly to a cap and stops once unselected", async () => {
  await withSpeaker(Infinity, async (addr, dev, cfgFor) => {
    const clock = fakeClock();
    const cfg = cfgFor([SPEAKER_NODE]);
    const r = startBluetoothReconnector(cfg, reconnectOpts(addr, clock, true));
    const gaps: number[] = [];
    let last = -1;
    for (let i = 0; i < 200 && gaps.length < 8; i++) {
      const before = dev.calls;
      await r.tick();
      if (dev.calls > before) { if (last >= 0) gaps.push(clock.t - last); last = clock.t; }
      clock.t += RECONNECT_BASE_MS;
    }
    assert.deepEqual(gaps, [15, 30, 60, 120, 240, 300, 300, 300].map((s) => s * 1000));
    assert.equal(RECONNECT_BASE_MS, 15_000);
    assert.equal(RECONNECT_MAX_MS, 300_000);
    cfg.audio.outputs = ["snapcast"];
    const calls = dev.calls;
    clock.t += 10 * RECONNECT_MAX_MS;
    await r.tick();
    assert.equal(dev.calls, calls, "no further Connect once the device is deselected");
    r.stop();
  });
});

await test("bluetooth reconnect: a manual Disconnect holds until the operator connects again", async () => {
  await withSpeaker(0, async (addr, dev, cfgFor) => {
    const clock = fakeClock();
    const c = btConnect(addr);
    const r = startBluetoothReconnector(cfgFor([SPEAKER_NODE]), reconnectOpts(addr, clock, true));
    await r.tick();
    assert.equal(dev.calls, 1, "reconnected once at start");
    await disconnectBluetooth(SPEAKER, c);
    for (let i = 0; i < 4; i++) { clock.t += IDLE_CHECK_MS; await r.tick(); }
    assert.equal(dev.calls, 1, "a manual Disconnect is not undone");
    await connectBluetooth(SPEAKER, c);
    assert.equal(dev.calls, 2);
    dev.onDisconnected();
    clock.t += IDLE_CHECK_MS;
    await r.tick();
    assert.equal(dev.calls, 3, "after a manual Connect, a drop-out is retried again");
    r.stop();
  });
});

await test("bluetooth reconnect: lists BlueZ only every IDLE_CHECK_MS while every selected device is connected", async () => {
  await withSpeaker(0, async (addr, dev, cfgFor) => {
    const clock = fakeClock();
    const r = startBluetoothReconnector(cfgFor([SPEAKER_NODE]), reconnectOpts(addr, clock, true));
    await r.tick();
    await r.tick();
    assert.equal(dev.calls, 1);
    dev.onDisconnected();
    clock.t += IDLE_CHECK_MS - 1;
    await r.tick();
    assert.equal(dev.calls, 1, "a settled reconnector does not poll BlueZ");
    clock.t += 1;
    await r.tick();
    assert.equal(dev.calls, 2, "the drop-out is noticed at the idle check");
    r.stop();
  });
});

await test("bluetooth errors: BlueZ reason codes become a plain cause and recovery; unknown ones keep their detail", async () => {
  const cases: [string, RegExp][] = [
    ["br-connection-profile-unavailable", /^Encore's Bluetooth audio isn't running.*Restart Encore/],
    ["br-connection-page-timeout", /^The speaker didn't respond\. Check it's switched on and in range/],
    ["Host is down", /^The speaker didn't respond/],
    ["br-connection-refused", /^The speaker turned the connection down\. It may be connected to another device/],
    ["something new", /^Could not connect: something new$/],
  ];
  for (const [reason, want] of cases) {
    await withSpeaker(1, async (addr, dev) => {
      dev.failMessage = reason;
      await assert.rejects(connectBluetooth(SPEAKER, btConnect(addr)), (e: BluetoothError) => e.kind === "failed" && want.test(e.message), reason);
    });
  }
});

await test("bluetooth reconnect: unselected devices are never connected", async () => {
  await withSpeaker(0, async (addr, dev, cfgFor) => {
    const clock = fakeClock();
    const r = startBluetoothReconnector(cfgFor(["snapcast"]), reconnectOpts(addr, clock, true));
    await r.tick();
    assert.equal(dev.calls, 0);
    r.stop();
  });
});

await test("bluetooth status: connected without a bluez_output node is no-sink, distinct from disconnected", () => {
  const devices = [
    { address: SPEAKER, name: "JBL", connected: true },
    { address: "F4:4E:FD:61:0B:92", name: "Kitchen", connected: false },
    { address: "AA:AA:AA:AA:AA:01", name: "Other", connected: true },
  ];
  const selected = selectedBluetoothMacs(
    Object.assign(defaultConfig(), {}), true, "",
  );
  assert.equal(selected.size, 0);
  const sel = new Set([SPEAKER, "F4:4E:FD:61:0B:92"]);
  const view = (sinks: { name: string; description: string }[]) => bluetoothView(devices, sinks, sel).map((d) => [d.status, d.selected]);
  assert.deepEqual(view([]), [["no-sink", true], ["disconnected", true], ["connected", false]]);
  assert.deepEqual(view([{ name: SPEAKER_NODE, description: "JBL" }]), [["connected", true], ["disconnected", true], ["connected", false]]);
  assert.deepEqual(Object.keys(bluetoothView(devices, [], sel)[0]).sort(), ["address", "connected", "hasSink", "name", "selected", "status"]);
});

await test("bluetooth state is not an input to Proxy Status (and so not to the Menu badge)", () => {
  const hub = new SoloistHub("ws://127.0.0.1:1");
  const status = buildProxyStatus(hub, { enabled: false, connected: false } as never, new WebhookHistory());
  assert.ok(!JSON.stringify(status).toLowerCase().includes("bluetooth"));
  assert.deepEqual(Object.keys(status).sort(), ["clients", "icecast", "relay", "soloist", "webhook"]);
});

await test("GET /api/bluetooth requires a Web Session", async () => {
  const cfg = defaultConfig();
  cfg.web.username = "admin";
  cfg.web.password = "pw";
  cfg.web.sessionSecret = "sess";
  const get = (headers: Record<string, string>) => {
    const req = setupReq("GET", "/api/bluetooth");
    (req as unknown as { headers: Record<string, string> }).headers = headers;
    const r = fakeRes();
    handleWebRequest(req, r as unknown as ServerResponse, cfg, "unused");
    return r;
  };
  const unauthed: Record<string, string>[] = [
    {},
    { authorization: `Bearer ${cfg.proxy.token}` },
    { "x-encore-token": cfg.proxy.token },
  ];
  for (const headers of unauthed) {
    const r = get(headers);
    await r.done;
    assert.equal(r.statusCode, 401);
  }
  await withDbus(Object.fromEntries([ADAPTER("/org/bluez/hci0")]), async (addr) => {
    const prev = process.env.DBUS_SYSTEM_BUS_ADDRESS;
    process.env.DBUS_SYSTEM_BUS_ADDRESS = addr;
    try {
      const r = get({ cookie: `${SESSION_COOKIE}=${signSession("admin", "sess", cfg.web.password)}` });
      await r.done;
      assert.equal(r.statusCode, 200);
      assert.deepEqual(JSON.parse(r.body), { available: true, devices: [] });
    } finally {
      if (prev === undefined) delete process.env.DBUS_SYSTEM_BUS_ADDRESS;
      else process.env.DBUS_SYSTEM_BUS_ADDRESS = prev;
    }
  });
});

const authFail = (type: string) => bluezFail(type, "denied");

class FakeAdapter {
  calls: string[] = [];
  Powered = false;
  Discovering = false;
  constructor(private objects: Objs, _path: string) {}
  readonly iface = defineInterface({
    name: "org.bluez.Adapter1",
    properties: {
      Powered: { type: "b", get: () => this.Powered, set: (v) => { this.Powered = v as boolean; } },
      Discovering: { type: "b", access: "read", get: () => this.Discovering },
    },
    methods: {
      SetDiscoveryFilter: { in: { filter: "a{sv}" }, handler: ({ filter }) => { this.calls.push(`SetDiscoveryFilter ${variantValue(filter.Transport)}`); return null; } },
      StartDiscovery: { handler: () => { this.calls.push("StartDiscovery"); this.Discovering = true; return null; } },
      StopDiscovery: { handler: () => { this.calls.push("StopDiscovery"); this.Discovering = false; return null; } },
      RemoveDevice: { in: { device: "o" }, handler: ({ device }) => { this.calls.push(`RemoveDevice ${device}`); delete this.objects[device]; return null; } },
    },
  });
}

class FakeDevice {
  calls: string[] = [];
  Trusted = false;
  pairError: string | null = null;
  connectError: string | null = null;
  pairDelayMs = 0;
  agentCall: "RequestPinCode" | "RequestPasskey" | "RequestConfirmation" | null = null;
  agentVia: { connect: () => MessageBus; sender: () => string } | null = null;
  agentResult: unknown;
  agentError = "";
  get Alias() { return String(this.props().Alias.value); }
  private abortPair: (() => void) | null = null;
  onCancelPairing = () => { this.abortPair?.(); };
  constructor(private objects: Objs, private path: string) {}
  private props() { return this.objects[this.path]["org.bluez.Device1"]; }
  private async pair(): Promise<null> {
    this.calls.push("Pair");
    if (this.pairDelayMs) {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, this.pairDelayMs);
        this.abortPair = () => { clearTimeout(t); reject(authFail("org.bluez.Error.AuthenticationCanceled")); };
      });
      this.abortPair = null;
    }
    if (this.agentCall && this.agentVia) {
      const bus = this.agentVia.connect();
      try {
        const agent = await bus.getInterface(this.agentVia.sender(), AGENT_PATH, "org.bluez.Agent1");
        this.agentResult = await agent[this.agentCall](...(this.agentCall === "RequestConfirmation" ? [this.path, 123456] : [this.path]));
      } catch (e) {
        this.agentError = (e as { dbusName: string }).dbusName;
        throw authFail(this.agentError.endsWith("Canceled") ? "org.bluez.Error.AuthenticationCanceled" : "org.bluez.Error.AuthenticationRejected");
      } finally {
        await bus.close();
      }
    }
    if (this.pairError) throw authFail(this.pairError);
    this.props().Paired = V("b", true);
    return null;
  }
  readonly iface = defineInterface({
    name: "org.bluez.Device1",
    properties: {
      Trusted: { type: "b", get: () => this.Trusted, set: (v) => { this.Trusted = v as boolean; } },
      Alias: { type: "s", access: "read", get: () => this.Alias },
    },
    methods: {
      Pair: { handler: () => this.pair() },
      CancelPairing: { handler: () => { this.calls.push("CancelPairing"); this.onCancelPairing(); return null; } },
      Connect: { handler: () => {
        this.calls.push(`Connect trusted=${this.Trusted}`);
        if (this.connectError) throw authFail(this.connectError);
        this.props().Connected = V("b", true);
        return null;
      } },
      Disconnect: { handler: () => { this.calls.push("Disconnect"); this.props().Connected = V("b", false); return null; } },
    },
  });
}

const HCI0 = "/org/bluez/hci0";
const devPath = (mac: string) => `${HCI0}/dev_${mac.replace(/:/g, "_")}`;
async function exportAdapter(owner: MessageBus, objs: Objs): Promise<FakeAdapter> {
  const a = new FakeAdapter(objs, HCI0);
  await owner.export(HCI0, a.iface);
  return a;
}
async function exportDevice(owner: MessageBus, objs: Objs, mac: string): Promise<FakeDevice> {
  const d = new FakeDevice(objs, devPath(mac));
  await owner.export(devPath(mac), d.iface);
  return d;
}
const waitScanDone = async (c: ReturnType<typeof btConnect>) => {
  for (let i = 0; i < 300 && (await getScan(c)).scanning; i++) await new Promise((r) => setTimeout(r, 10));
};

await test("bluetooth scan: powers the adapter on, discovers classic devices for the duration, lists named audio sinks (by A2DP UUID, or audio Class of Device before pairing) plus paired ones", async () => {
  const objs: Objs = Object.fromEntries([
    ADAPTER(HCI0),
    btDevice(HCI0, SPEAKER, { name: "JBL Flip 6", paired: false }),
    btDevice(HCI0, "AA:AA:AA:AA:AA:01", { paired: false }),
    btDevice(HCI0, "AA:AA:AA:AA:AA:02", { name: "AA-AA-AA-AA-AA-02", paired: false }),
    btDevice(HCI0, "AA:AA:AA:AA:AA:03", { name: "Keyboard", paired: false, uuids: ["00001124-0000-1000-8000-00805f9b34fb"] }),
    btDevice(HCI0, "08:EB:ED:5C:6A:F2", { name: "SoundCore 2", paired: false, uuids: [], cod: 0x240404 }),
    btDevice(HCI0, "AA:AA:AA:AA:AA:04", { name: "Phone", paired: false, uuids: [], cod: 0x5a020c }),
    btDevice(HCI0, "AA:AA:AA:AA:AA:05", { name: "Headset, no A2DP", paired: false, uuids: ["0000111e-0000-1000-8000-00805f9b34fb"], cod: 0x240404 }),
    btDevice(HCI0, "F4:4E:FD:61:0B:92", { name: "Kitchen Speaker", connected: true }),
  ]);
  await withDbus(objs, async (addr, owner) => {
    const adapter = await exportAdapter(owner, objs);
    const c = btConnect(addr);
    const r = await startScan(c, 150);
    assert.equal(r.started, true);
    assert.equal(adapter.Powered, true, "adapter powered on");
    assert.equal(adapter.Discovering, true);
    const during = await getScan(c);
    assert.equal(during.scanning, true);
    assert.equal(during.endsAt, r.endsAt);
    assert.deepEqual(during.devices, [
      { address: "F4:4E:FD:61:0B:92", name: "Kitchen Speaker", paired: true, connected: true },
      { address: SPEAKER, name: "JBL Flip 6", paired: false, connected: false },
      { address: "08:EB:ED:5C:6A:F2", name: "SoundCore 2", paired: false, connected: false },
    ].sort((a, b) => a.name.localeCompare(b.name)));
    assert.deepEqual(await startScan(c, 150), { started: false, scanning: true, endsAt: r.endsAt }, "second scan joins the first");
    await waitScanDone(c);
    assert.equal(adapter.Discovering, false);
    assert.deepEqual(adapter.calls, ["SetDiscoveryFilter bredr", "StartDiscovery", "StopDiscovery"]);
    assert.deepEqual(await getScan(c).then((s) => [s.scanning, s.endsAt]), [false, null]);
  });
});

await test("bluetooth scan: a failed start stops discovery, frees the scan and reports an error", async () => {
  await withDbus(null, async (addr) => {
    await assert.rejects(startScan(btConnect(addr), 100), (e: BluetoothError) => e.kind === "failed");
    assert.equal((await getScan(btConnect(addr))).scanning, false);
  });
});

await test("bluetooth pairing: Pair, Trusted, then Connect, with the sink path taken by the device", async () => {
  const objs: Objs = Object.fromEntries([ADAPTER(HCI0), btDevice(HCI0, SPEAKER, { name: "JBL Flip 6", paired: false })]);
  await withDbus(objs, async (addr, owner) => {
    await exportAdapter(owner, objs);
    const dev = await exportDevice(owner, objs, SPEAKER);
    await pairBluetooth(SPEAKER.toLowerCase(), btConnect(addr));
    assert.deepEqual(dev.calls, ["Pair", "Connect trusted=true"]);
    assert.equal(dev.Trusted, true);
    const dev1 = objs[devPath(SPEAKER)]["org.bluez.Device1"];
    assert.equal(dev1.Paired.value, true);
    assert.equal(dev1.Connected.value, true);
  });
});

await test("bluetooth pairing: the paired speaker's bluez_output sink is flagged Bluetooth and selectable in both modes", async () => {
  const objs: Objs = Object.fromEntries([ADAPTER(HCI0), btDevice(HCI0, SPEAKER, { name: "JBL Flip 6", paired: false })]);
  await withDbus(objs, async (addr, owner) => {
    await exportAdapter(owner, objs);
    const dev = await exportDevice(owner, objs, SPEAKER);
    await pairBluetooth(SPEAKER.toLowerCase(), btConnect(addr));
    assert.deepEqual(dev.calls, ["Pair", "Connect trusted=true"]);
    assert.equal(dev.Trusted, true);
  });
  const node = `bluez_output.${SPEAKER.replace(/:/g, "_")}.1`;
  const dump = JSON.stringify([
    { info: { props: { "media.class": "Audio/Sink", "node.name": node, "node.description": "JBL Flip 6" } } },
  ]);
  const sink = { name: node, description: "JBL Flip 6", bluetooth: true };
  assert.deepEqual(parseSinks(dump), [sink], "parseSinks flags the bluez_output node Bluetooth by name alone");
  if (!outputRowsMod) return;
  const { buildOutputRows } = outputRowsMod as { buildOutputRows: (s: unknown[], o: string[], k: string) => unknown };
  assert.deepEqual(buildOutputRows(parseSinks(dump, ["Spotify"]), [node], SNAPCAST_KEY), [sink], "Docker: Audio Outputs row is the live, selected sink (not gone)");
  assert.deepEqual(parseSinks(dump).map((s) => s.name), [node], "standalone: dropdown options are these sink names verbatim (SettingsSoloist maps sinks to {value: name})");
});

await test("bluetooth pairing: a second concurrent Bluetooth Pairing is refused, and the lock is released afterwards", async () => {
  const objs: Objs = Object.fromEntries([ADAPTER(HCI0), btDevice(HCI0, SPEAKER, { name: "JBL Flip 6", paired: false })]);
  await withDbus(objs, async (addr, owner) => {
    await exportAdapter(owner, objs);
    const dev = await exportDevice(owner, objs, SPEAKER);
    dev.pairDelayMs = 200;
    const first = pairBluetooth(SPEAKER, btConnect(addr));
    await assert.rejects(pairBluetooth(SPEAKER, btConnect(addr)), (e: BluetoothError) => e.kind === "busy" && /already in progress/.test(e.message));
    await first;
    dev.pairDelayMs = 0;
    objs[devPath(SPEAKER)]["org.bluez.Device1"].Paired = V("b", false);
    await pairBluetooth(SPEAKER, btConnect(addr));
  });
});

await test("bluetooth pairing: cancelling a pending Pair calls CancelPairing, fails as cancelled, removes the device and frees the lock", async () => {
  const objs: Objs = Object.fromEntries([ADAPTER(HCI0), btDevice(HCI0, SPEAKER, { name: "JBL Flip 6", paired: false })]);
  await withDbus(objs, async (addr, owner) => {
    const adapter = await exportAdapter(owner, objs);
    const dev = await exportDevice(owner, objs, SPEAKER);
    dev.pairDelayMs = 5000;
    const first = pairBluetooth(SPEAKER, btConnect(addr));
    const outcome = assert.rejects(first, (e: BluetoothError) => e.kind === "cancelled" && e.message === "Bluetooth Pairing was cancelled");
    for (let i = 0; i < 300 && !dev.calls.includes("Pair"); i++) await new Promise((r) => setTimeout(r, 10));
    await cancelPairing(btConnect(addr));
    await outcome;
    assert.ok(dev.calls.includes("CancelPairing"));
    assert.ok(adapter.calls.includes(`RemoveDevice ${devPath(SPEAKER)}`));
    await cancelPairing(btConnect(addr));
    dev.pairDelayMs = 0;
    Object.assign(objs, Object.fromEntries([btDevice(HCI0, SPEAKER, { name: "JBL Flip 6", paired: false })]));
    await pairBluetooth(SPEAKER, btConnect(addr));
  });
});

await test("bluetooth pairing: a cancel that lands while Pair still succeeds unpairs the device and fails as cancelled", async () => {
  const objs: Objs = Object.fromEntries([ADAPTER(HCI0), btDevice(HCI0, SPEAKER, { name: "JBL Flip 6", paired: false })]);
  await withDbus(objs, async (addr, owner) => {
    const adapter = await exportAdapter(owner, objs);
    const dev = await exportDevice(owner, objs, SPEAKER);
    dev.onCancelPairing = () => {};
    dev.pairDelayMs = 300;
    const first = pairBluetooth(SPEAKER, btConnect(addr));
    const outcome = assert.rejects(first, (e: BluetoothError) => e.kind === "cancelled");
    for (let i = 0; i < 300 && !dev.calls.includes("Pair"); i++) await new Promise((r) => setTimeout(r, 10));
    await cancelPairing(btConnect(addr));
    await outcome;
    assert.ok(!dev.calls.some((c) => c.startsWith("Connect")), "never connected");
    assert.ok(adapter.calls.includes(`RemoveDevice ${devPath(SPEAKER)}`), "pairing undone");
  });
});

await test("bluetooth pairing: ends a running scan through the scan's own connection before Pair", async () => {
  const objs: Objs = Object.fromEntries([ADAPTER(HCI0), btDevice(HCI0, SPEAKER, { name: "JBL Flip 6", paired: false })]);
  await withDbus(objs, async (addr, owner) => {
    const adapter = await exportAdapter(owner, objs);
    const dev = await exportDevice(owner, objs, SPEAKER);
    const c = btConnect(addr);
    await startScan(c, 60_000);
    await pairBluetooth(SPEAKER, c);
    assert.deepEqual(adapter.calls, ["SetDiscoveryFilter bredr", "StartDiscovery", "StopDiscovery"]);
    assert.equal(adapter.Discovering, false);
    assert.equal((await getScan(c)).scanning, false, "the scan is over, not left running");
    assert.deepEqual(dev.calls, ["Pair", "Connect trusted=true"]);
  });
});

await test("bluetooth pairing: a Connect failure after a successful Pair keeps the pairing", async () => {
  const objs: Objs = Object.fromEntries([ADAPTER(HCI0), btDevice(HCI0, SPEAKER, { name: "Old Speaker", paired: false })]);
  await withDbus(objs, async (addr, owner) => {
    const adapter = await exportAdapter(owner, objs);
    const dev = await exportDevice(owner, objs, SPEAKER);
    dev.connectError = "org.bluez.Error.Failed";
    await assert.rejects(pairBluetooth(SPEAKER, btConnect(addr)));
    assert.ok(!adapter.calls.some((c) => c.startsWith("RemoveDevice")));
    assert.equal(dev.Trusted, true);
  });
});

await test("bluetooth pairing: auth failures map to clear errors and the device is not left half-paired", async () => {
  const cases: [string, string, string][] = [
    ["org.bluez.Error.AuthenticationFailed", "auth", "The speaker rejected the PIN or passkey"],
    ["org.bluez.Error.AuthenticationRejected", "auth", "The speaker rejected the PIN or passkey"],
    ["org.bluez.Error.AuthenticationCanceled", "cancelled", "Bluetooth Pairing was cancelled"],
  ];
  for (const [type, kind, message] of cases) {
    const objs: Objs = Object.fromEntries([ADAPTER(HCI0), btDevice(HCI0, SPEAKER, { name: "Old Speaker", paired: false })]);
    await withDbus(objs, async (addr, owner) => {
      const adapter = await exportAdapter(owner, objs);
      const dev = await exportDevice(owner, objs, SPEAKER);
      dev.pairError = type;
      await assert.rejects(pairBluetooth(SPEAKER, btConnect(addr)), (e: BluetoothError) => e.kind === kind && e.message === message);
      assert.deepEqual(adapter.calls, [`RemoveDevice ${devPath(SPEAKER)}`], type);
      assert.equal(dev.Trusted, false);
    });
  }
});

type PromptMsg = { stream: string; data: { id: string; kind?: string; name?: string; passkey?: string; closed?: true } };

async function withPairingPrompts(
  fn: (t: {
    addr: string; objs: Objs; dev: FakeDevice; adapter: FakeAdapter; amLog: string[];
    a: PromptMsg[]; b: PromptMsg[]; fpA: string;
    send: (who: "a" | "b", id: string, value: unknown) => void;
    next: (pred?: (m: PromptMsg) => boolean) => Promise<PromptMsg>;
    reset: () => void;
  }) => Promise<void>,
) {
  const cfg = defaultConfig();
  const ac = new AppControl(cfg);
  attachPromptChannel(ac);
  const server = createServer();
  server.on("upgrade", (r, socket, head) => ac.handleUpgrade(r, socket, head));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as { port: number }).port;
  const clients: WebSocket[] = [];
  const open = async (token: string) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${APP_CONTROL_PATH}`, { headers: { cookie: `${SESSION_COOKIE}=${token}` } });
    const msgs: PromptMsg[] = [];
    ws.on("message", (d) => msgs.push(JSON.parse(d.toString())));
    await once(ws, "open");
    clients.push(ws);
    return { ws, msgs };
  };
  const A = await open("tokenA");
  const B = await open("tokenB");
  for (let i = 0; i < 100 && ac.count() < 2; i++) await new Promise((r) => setTimeout(r, 5));
  const objs: Objs = Object.fromEntries([ADAPTER(HCI0), btDevice(HCI0, SPEAKER, { name: "JBL Flip 6", paired: false })]);
  try {
    await withDbus(objs, async (addr, owner) => {
      const adapter = await exportAdapter(owner, objs);
      const dev = await exportDevice(owner, objs, SPEAKER);
      const amLog: string[] = [];
      let sender = "";
      await owner.export("/org/bluez", fakeAgentManager(amLog, (s) => { sender = s; }));
      dev.agentVia = { connect: btConnect(addr), sender: () => sender };
      let seen = 0;
      await fn({
        addr, objs, dev, adapter, amLog, a: A.msgs, b: B.msgs, fpA: sessionFingerprint(`${SESSION_COOKIE}=tokenA`)!,
        send: (who, id, value) => (who === "a" ? A : B).ws.send(JSON.stringify({ type: "bluetooth_answer", id, value })),
        next: async (pred = () => true) => {
          for (let i = 0; i < 400; i++) {
            const found = A.msgs.slice(seen).findIndex(pred);
            if (found >= 0) { const m = A.msgs[seen + found]; seen += found + 1; return m; }
            await new Promise((r) => setTimeout(r, 10));
          }
          throw new Error("no App-Control message");
        },
        reset: () => {
          Object.assign(objs, Object.fromEntries([btDevice(HCI0, SPEAKER, { name: "JBL Flip 6", paired: false })]));
          dev.agentCall = null; dev.agentResult = undefined; dev.agentError = ""; dev.calls.length = 0; adapter.calls.length = 0; amLog.length = 0;
        },
      });
    });
  } finally {
    for (const c of clients) c.close();
    await ac.stop();
    server.close();
  }
}

// Logs each call as "<Member> <args…>" and remembers who called, so the fake Device1 can call the agent back.
function fakeAgentManager(log: string[], onCaller: (sender: string) => void) {
  const record = (member: string, args: unknown[], sender: string | undefined) => {
    if (sender) onCaller(sender);
    log.push(`${member} ${args.join(" ")}`);
    return null;
  };
  return defineInterface({
    name: "org.bluez.AgentManager1",
    methods: {
      RegisterAgent: { in: { agent: "o", capability: "s" }, handler: ({ agent, capability }, c) => record("RegisterAgent", [agent, capability], c.sender) },
      UnregisterAgent: { in: { agent: "o" }, handler: ({ agent }, c) => record("UnregisterAgent", [agent], c.sender) },
      RequestDefaultAgent: { in: { agent: "o" }, handler: ({ agent }, c) => record("RequestDefaultAgent", [agent], c.sender) },
    },
  });
}

const REGISTERED = [
  `RegisterAgent ${AGENT_PATH} KeyboardDisplay`,
  `RequestDefaultAgent ${AGENT_PATH}`,
  `UnregisterAgent ${AGENT_PATH}`,
];

await test("bluetooth agent: PIN, passkey and confirm prompts reach only the initiating session and its answers drive BlueZ", async () => {
  await withPairingPrompts(async (t) => {
    const cases: [NonNullable<FakeDevice["agentCall"]>, string, string | boolean, unknown][] = [
      ["RequestPinCode", "pin", "0000", "0000"],
      ["RequestPasskey", "passkey", "042", 42],
      ["RequestConfirmation", "confirm", true, undefined],
    ];
    for (const [call, kind, answer, expected] of cases) {
      t.reset();
      t.dev.agentCall = call;
      const pairing = pairBluetooth(SPEAKER, btConnect(t.addr), t.fpA);
      const prompt = (await t.next()).data;
      assert.equal(prompt.kind, kind);
      assert.equal(prompt.name, "JBL Flip 6");
      assert.equal(prompt.passkey, kind === "confirm" ? "123456" : undefined);
      t.send("b", prompt.id, answer);
      t.send("a", "wrong-id", answer);
      if (kind === "pin") { t.send("a", prompt.id, ""); t.send("a", prompt.id, "x".repeat(17)); }
      if (kind === "passkey") t.send("a", prompt.id, "12ab");
      if (kind === "confirm") t.send("a", prompt.id, "yes");
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(t.dev.calls.includes("Connect trusted=true"), false, `${kind}: foreign or invalid answers are ignored`);
      t.send("a", prompt.id, answer);
      assert.deepEqual((await t.next()).data, { id: prompt.id, closed: true });
      await pairing;
      assert.deepEqual(t.dev.calls, ["Pair", "Connect trusted=true"]);
      assert.deepEqual(t.dev.agentResult, expected, kind);
      assert.deepEqual(t.amLog, REGISTERED);
    }
    assert.deepEqual(t.b, [], "a different session never sees a prompt");
  });
});

await test("bluetooth agent: cancel and decline fail the pairing cleanly and a new pairing then succeeds", async () => {
  await withPairingPrompts(async (t) => {
    const cases: [NonNullable<FakeDevice["agentCall"]>, unknown, string, string, string][] = [
      ["RequestPinCode", null, "org.bluez.Error.Canceled", "cancelled", "Bluetooth Pairing was cancelled"],
      ["RequestConfirmation", false, "org.bluez.Error.Rejected", "auth", "The speaker rejected the PIN or passkey"],
    ];
    for (const [call, answer, bluezError, kind, message] of cases) {
      t.reset();
      t.dev.agentCall = call;
      const pairing = pairBluetooth(SPEAKER, btConnect(t.addr), t.fpA);
      const outcome = assert.rejects(pairing, (e: BluetoothError) => e.kind === kind && e.message === message);
      const prompt = (await t.next()).data;
      t.send("a", prompt.id, answer);
      assert.deepEqual((await t.next()).data, { id: prompt.id, closed: true });
      await outcome;
      assert.equal(t.dev.agentError, bluezError);
      assert.ok(t.adapter.calls.includes(`RemoveDevice ${devPath(SPEAKER)}`));
      assert.equal(t.amLog.at(-1), `UnregisterAgent ${AGENT_PATH}`);
    }
    t.reset();
    await pairBluetooth(SPEAKER, btConnect(t.addr), t.fpA);
    assert.deepEqual(t.dev.calls, ["Pair", "Connect trusted=true"]);
  });
});

await test("bluetooth agent: 30 s of silence cancels via CancelPairing, closes the prompt and frees the lock", async () => {
  const real = { setTimer: promptTiming.setTimer, clearTimer: promptTiming.clearTimer };
  let fire: (() => void) | null = null;
  const cleared: unknown[] = [];
  promptTiming.setTimer = (fn, ms) => { assert.equal(ms, 30_000); fire = fn; return "timer"; };
  promptTiming.clearTimer = (h) => { cleared.push(h); };
  try {
    await withPairingPrompts(async (t) => {
      t.reset();
      t.dev.agentCall = "RequestPasskey";
      const pairing = pairBluetooth(SPEAKER, btConnect(t.addr), t.fpA);
      const outcome = assert.rejects(pairing, (e: BluetoothError) => e.kind === "cancelled");
      const prompt = (await t.next()).data;
      assert.equal(t.a.length, 1);
      fire!();
      assert.deepEqual((await t.next()).data, { id: prompt.id, closed: true });
      await outcome;
      assert.equal(t.dev.agentError, "org.bluez.Error.Canceled");
      assert.ok(t.dev.calls.includes("CancelPairing"));
      t.reset();
      await pairBluetooth(SPEAKER, btConnect(t.addr), t.fpA);
    });
  } finally {
    Object.assign(promptTiming, real);
  }
});

await test("bluetooth agent: Just Works pairing sends no prompt but still registers and unregisters the agent", async () => {
  await withPairingPrompts(async (t) => {
    await pairBluetooth(SPEAKER, btConnect(t.addr), t.fpA);
    assert.deepEqual(t.amLog, REGISTERED);
    assert.deepEqual([t.a, t.b], [[], []]);
  });
});

await test("bluetooth pairing: other failures are reported, and an already-paired device is kept", async () => {
  const objs: Objs = Object.fromEntries([ADAPTER(HCI0), btDevice(HCI0, SPEAKER, { name: "JBL Flip 6", paired: true })]);
  await withDbus(objs, async (addr, owner) => {
    const adapter = await exportAdapter(owner, objs);
    const dev = await exportDevice(owner, objs, SPEAKER);
    dev.connectError = "org.bluez.Error.Failed";
    await assert.rejects(pairBluetooth(SPEAKER, btConnect(addr)), (e: BluetoothError) => e.kind === "failed" && /Could not connect/.test(e.message));
    assert.deepEqual(dev.calls, ["Connect trusted=true"], "no Pair for an already-paired device");
    assert.deepEqual(adapter.calls, [], "already-paired device is not removed");
  });
});

await test("bluetooth: connect, disconnect and forget act on the device; forget calls Adapter1.RemoveDevice", async () => {
  const objs: Objs = Object.fromEntries([ADAPTER(HCI0), btDevice(HCI0, SPEAKER, { name: "JBL Flip 6" })]);
  await withDbus(objs, async (addr, owner) => {
    const adapter = await exportAdapter(owner, objs);
    const dev = await exportDevice(owner, objs, SPEAKER);
    const c = btConnect(addr);
    await connectBluetooth(SPEAKER, c);
    assert.equal((await listBluetooth(c)).devices[0].connected, true);
    await disconnectBluetooth(SPEAKER, c);
    assert.equal((await listBluetooth(c)).devices[0].connected, false);
    assert.deepEqual(dev.calls, ["Connect trusted=false", "Disconnect"]);
    await forgetBluetooth(SPEAKER, c);
    assert.deepEqual(adapter.calls, [`RemoveDevice ${devPath(SPEAKER)}`]);
    assert.deepEqual((await listBluetooth(c)).devices, []);
    await assert.rejects(forgetBluetooth(SPEAKER, c), (e: BluetoothError) => e.kind === "not-found");
  });
});

await test("bluetooth: a malformed address is rejected before touching BlueZ", async () => {
  for (const bad of ["", "nope", 5, undefined, "4C:87:5D:12:A0"]) {
    for (const fn of [pairBluetooth, connectBluetooth, disconnectBluetooth, forgetBluetooth]) {
      await assert.rejects(fn(bad, btConnect("unix:path=/nonexistent/encore-test-bus")), (e: BluetoothError) => e.kind === "bad-address");
    }
  }
});

await test("/api/bluetooth scan and action routes require a Web Session and map outcomes to status codes", async () => {
  const cfg = defaultConfig();
  cfg.web.username = "admin";
  cfg.web.password = "pw";
  cfg.web.sessionSecret = "sess";
  const call = (method: string, url: string, headers: Record<string, string>, body = "") => {
    const req = setupReq(method, url, body);
    (req as unknown as { headers: Record<string, string> }).headers = headers;
    const r = fakeRes();
    handleWebRequest(req, r as unknown as ServerResponse, cfg, "unused");
    return r;
  };
  const routes: [string, string][] = [
    ["GET", "/api/bluetooth"],
    ["GET", "/api/bluetooth/scan"],
    ["POST", "/api/bluetooth/scan"],
    ["POST", "/api/bluetooth/pair"],
    ["POST", "/api/bluetooth/connect"],
    ["POST", "/api/bluetooth/disconnect"],
    ["POST", "/api/bluetooth/forget"],
    ["POST", "/api/bluetooth/cancel-pairing"],
  ];
  const unauthed: Record<string, string>[] = [
    {},
    { authorization: `Bearer ${cfg.proxy.token}` },
    { "x-encore-token": cfg.proxy.token },
  ];
  for (const [method, url] of routes) {
    for (const headers of unauthed) {
      const r = call(method, url, headers, JSON.stringify({ address: SPEAKER }));
      await r.done;
      assert.equal(r.statusCode, 401, `${method} ${url}`);
    }
  }
  const session = { cookie: `${SESSION_COOKIE}=${signSession("admin", "sess", cfg.web.password)}` };
  const objs: Objs = Object.fromEntries([
    ADAPTER(HCI0),
    btDevice(HCI0, SPEAKER, { name: "JBL Flip 6", paired: false }),
    btDevice(HCI0, "F4:4E:FD:61:0B:92", { name: "Kitchen Speaker" }),
  ]);
  await withDbus(objs, async (addr, owner) => {
    const adapter = await exportAdapter(owner, objs);
    const dev = await exportDevice(owner, objs, SPEAKER);
    exportDevice(owner, objs, "F4:4E:FD:61:0B:92");
    const prev = process.env.DBUS_SYSTEM_BUS_ADDRESS;
    process.env.DBUS_SYSTEM_BUS_ADDRESS = addr;
    const post = async (url: string, address: unknown) => {
      const r = call("POST", url, session, JSON.stringify({ address }));
      await r.done;
      return [r.statusCode, JSON.parse(r.body)] as const;
    };
    try {
      assert.deepEqual(await post("/api/bluetooth/pair", SPEAKER), [200, { ok: true }]);
      assert.deepEqual(dev.calls, ["Pair", "Connect trusted=true"]);
      assert.deepEqual(await post("/api/bluetooth/disconnect", SPEAKER), [200, { ok: true }]);
      assert.deepEqual(await post("/api/bluetooth/connect", SPEAKER), [200, { ok: true }]);
      assert.equal((await post("/api/bluetooth/connect", "bogus"))[0], 400);
      assert.equal((await post("/api/bluetooth/connect", "AA:BB:CC:DD:EE:FF"))[0], 404);
      dev.pairError = "org.bluez.Error.AuthenticationFailed";
      objs[devPath(SPEAKER)]["org.bluez.Device1"].Paired = V("b", false);
      const [pinStatus, pinBody] = await post("/api/bluetooth/pair", SPEAKER);
      assert.equal(pinStatus, 422);
      assert.equal(pinBody.ok, false);
      assert.match(pinBody.error, /PIN or passkey/);
      assert.deepEqual(await post("/api/bluetooth/cancel-pairing", undefined), [200, { ok: true }]);
      dev.pairError = null;
      dev.pairDelayMs = 5000;
      Object.assign(objs, Object.fromEntries([btDevice(HCI0, SPEAKER, { name: "JBL Flip 6", paired: false })]));
      dev.calls.length = 0;
      const pending = post("/api/bluetooth/pair", SPEAKER);
      for (let i = 0; i < 300 && !dev.calls.includes("Pair"); i++) await new Promise((r) => setTimeout(r, 10));
      assert.deepEqual(await post("/api/bluetooth/cancel-pairing", undefined), [200, { ok: true }]);
      const [cancelStatus, cancelBody] = await pending;
      assert.equal(cancelStatus, 409);
      assert.deepEqual(cancelBody, { ok: false, error: "Bluetooth Pairing was cancelled", cancelled: true });
      dev.pairDelayMs = 0;
      assert.deepEqual(await post("/api/bluetooth/forget", "F4:4E:FD:61:0B:92"), [200, { ok: true }]);
      assert.deepEqual(adapter.calls.slice(-1), [`RemoveDevice ${devPath("F4:4E:FD:61:0B:92")}`]);
    } finally {
      if (prev === undefined) delete process.env.DBUS_SYSTEM_BUS_ADDRESS;
      else process.env.DBUS_SYSTEM_BUS_ADDRESS = prev;
    }
  });
  const scanObjs: Objs = Object.fromEntries([
    ADAPTER(HCI0),
    btDevice(HCI0, SPEAKER, { name: "JBL Flip 6", paired: false }),
    btDevice(HCI0, "F4:4E:FD:61:0B:92", { name: "Kitchen Speaker" }),
  ]);
  await withDbus(scanObjs, async (addr, owner) => {
    const adapter = await exportAdapter(owner, scanObjs);
    const prev = process.env.DBUS_SYSTEM_BUS_ADDRESS;
    process.env.DBUS_SYSTEM_BUS_ADDRESS = addr;
    scanTiming.durationMs = 200;
    try {
      const start = call("POST", "/api/bluetooth/scan", session);
      await start.done;
      assert.equal(start.statusCode, 202);
      const { scanning, endsAt } = JSON.parse(start.body);
      assert.equal(scanning, true);
      assert.ok(endsAt > Date.now());
      const again = call("POST", "/api/bluetooth/scan", session);
      await again.done;
      assert.equal(again.statusCode, 200);
      assert.deepEqual(JSON.parse(again.body), { scanning, endsAt });
      const status = call("GET", "/api/bluetooth/scan", session);
      await status.done;
      assert.equal(status.statusCode, 200);
      const body = JSON.parse(status.body);
      assert.equal(body.scanning, true);
      assert.deepEqual(body.devices.map((d: { name: string }) => d.name), ["JBL Flip 6", "Kitchen Speaker"]);
      assert.equal(adapter.Powered, true);
      await waitScanDone(btConnect(addr));
      assert.equal(adapter.Discovering, false);
    } finally {
      scanTiming.durationMs = 20_000;
      if (prev === undefined) delete process.env.DBUS_SYSTEM_BUS_ADDRESS;
      else process.env.DBUS_SYSTEM_BUS_ADDRESS = prev;
    }
  });
});

await test("unhandledRejection handler surfaces detached faults", async () => {
  // Own unhandledRejection for this test so the deliberate fault is asserted on a
  // scoped listener — resetting the suite-wide `failed` here would erase any genuine
  // detached fault landing in the same window. The global handler is the real-run backstop.
  const globalHandlers = process.listeners("unhandledRejection") as Array<
    (reason: unknown, promise: Promise<unknown>) => void
  >;
  for (const h of globalHandlers) process.removeListener("unhandledRejection", h);
  let caught: unknown;
  const scoped = (reason: unknown) => { caught = reason; };
  process.on("unhandledRejection", scoped);
  try {
    // A detached promise that rejects with no catch — exactly the `void hub.run()` shape.
    void Promise.reject(new Error("detached-boom"));
    // unhandledRejection fires on a later macrotask; two ticks is ample.
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
  } finally {
    process.removeListener("unhandledRejection", scoped);
    for (const h of globalHandlers) process.on("unhandledRejection", h);
  }
  assert.ok(
    caught instanceof Error && caught.message === "detached-boom",
    "detached rejection reaches the scoped handler",
  );
});

// Let any detached rejection reach the handler above before we tally — Node surfaces
// these on a later macrotask, after the last awaited test resolves.
await new Promise((r) => setImmediate(r));
await new Promise((r) => setImmediate(r));

for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
console.log(`\nselftest: ${passed} passed, ${failed} failed, ${skipped} skipped`);
if (failed) process.exit(1);

