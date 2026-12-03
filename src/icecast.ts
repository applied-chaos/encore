import { spawn, type ChildProcess } from "node:child_process";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect as netConnect, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { icecastListenUrl, type Config, type IcecastConfig } from "./config.js";
import { ICECAST_NODE } from "./pipewire.js";
import { makeLog } from "./log.js";
import type { IcecastStatus } from "./wire-contract.js";

const log = makeLog("icecast");

// ~8s at 320 kbps. A server that falls further behind drops audio instead of growing our memory.
const DROP_BYTES = 320 * 1024;
const BACKOFF_BASE_MS = 500;
const BACKOFF_MAX_MS = 30_000;
const PIPELINE_RESTART_MS = 2_000;
const PROBE_DELAY_MS = 5_000;
const PROBE_SPAN_MS = 4_000;
const PROBE_EVERY_MS = 10 * 60_000;
const STATS_FIRST_MS = 3_000;
const STATS_EVERY_MS = 30_000;
const HTTP_TIMEOUT_MS = 8_000;

const CONTENT_TYPES: Record<IcecastConfig["format"], string> = {
  mp3: "audio/mpeg",
  aac: "audio/aac",
  opus: "audio/ogg",
  vorbis: "audio/ogg",
};

export const ICECAST_PW_RECORD_ARGS = [
  "--raw", "--target", "0",
  "-P", `{ node.name = ${ICECAST_NODE} node.autoconnect = false }`,
  "--rate", "48000", "--channels", "2", "--format", "s16", "-",
];

export function encoderArgs(i: Pick<IcecastConfig, "format" | "bitrate">): string[] {
  const codec = { mp3: ["libmp3lame", "mp3"], aac: ["aac", "adts"], opus: ["libopus", "ogg"], vorbis: ["libvorbis", "ogg"] }[i.format];
  return [
    "-hide_banner", "-loglevel", "error",
    "-f", "s16le", "-ar", "48000", "-ac", "2", "-i", "pipe:0",
    "-c:a", codec[0], "-b:a", `${i.bitrate}k`,
    "-flush_packets", "1", "-f", codec[1], "pipe:1",
  ];
}

// Header values come from operator config; a CR/LF must not start a new header.
const hv = (v: string) => v.replace(/[\r\n]+/g, " ");

export function sourceRequest(i: IcecastConfig): string {
  const auth = Buffer.from(`${i.username}:${i.password}`).toString("base64");
  const lines = [
    `PUT ${encodeURI(i.mount)} HTTP/1.1`,
    `Host: ${hv(i.host)}:${i.port}`,
    `Authorization: Basic ${auth}`,
    "User-Agent: Encore",
    `Content-Type: ${CONTENT_TYPES[i.format]}`,
    `Ice-Public: ${i.public ? 1 : 0}`,
    `Ice-Audio-Info: bitrate=${i.bitrate};channels=2;samplerate=48000`,
    "Expect: 100-continue",
  ];
  if (i.name) lines.push(`Ice-Name: ${hv(i.name)}`);
  if (i.description) lines.push(`Ice-Description: ${hv(i.description)}`);
  if (i.genre) lines.push(`Ice-Genre: ${hv(i.genre)}`);
  return `${lines.join("\r\n")}\r\n\r\n`;
}

// Icecast starts a new listener with its burst-on-connect backlog, then sends at the live
// rate, so whatever arrived beyond rate × elapsed is how far behind live the listener starts.
export function burstLagMs(receivedBytes: number, bytesPerSec: number, elapsedMs: number): number | null {
  if (bytesPerSec <= 0 || elapsedMs <= 0) return null;
  const backlog = receivedBytes - (bytesPerSec * elapsedMs) / 1000;
  return Math.max(0, Math.round((backlog / bytesPerSec) * 1000));
}

// The listener count for our mount from Icecast's status-json.xsl, or null if absent.
export function listenersFromStats(body: string, mount: string): number | null {
  let src: unknown;
  try {
    src = JSON.parse(body)?.icestats?.source;
  } catch {
    return null;
  }
  const list = Array.isArray(src) ? src : src ? [src] : [];
  for (const s of list) {
    const url = String((s as Record<string, unknown>)?.listenurl ?? "");
    if (url.endsWith(mount)) {
      const n = Number((s as Record<string, unknown>).listeners);
      return Number.isFinite(n) ? n : null;
    }
  }
  return null;
}

export interface IcecastSpawners {
  capture: () => ChildProcess;
  encoder: (i: IcecastConfig) => ChildProcess;
}

const pwEnv = { ...process.env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || "/run/pipewire" };
const defaultSpawners: IcecastSpawners = {
  capture: () => spawn("pw-record", ICECAST_PW_RECORD_ARGS, { env: pwEnv, stdio: ["ignore", "pipe", "ignore"] }),
  encoder: (i) => spawn("ffmpeg", encoderArgs(i), { stdio: ["pipe", "pipe", "pipe"] }),
};

function offStatus(enabled = false): IcecastStatus {
  return { enabled, capturing: false, connected: false, listeners: null, lagMs: null, lagAt: null, lastError: null };
}

function baseUrl(i: IcecastConfig): string {
  return icecastListenUrl(i).slice(0, -i.mount.length);
}

function get(url: string, headers: Record<string, string>): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const req = (url.startsWith("https:") ? httpsRequest : httpRequest)(url, { headers: { "User-Agent": "Encore", ...headers } }, resolve);
    req.setTimeout(HTTP_TIMEOUT_MS, () => req.destroy(new Error("timed out")));
    req.on("error", reject);
    req.end();
  });
}

function readBody(res: IncomingMessage, limit = 256 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    res.setEncoding("utf8");
    res.on("data", (c: string) => {
      body += c;
      if (body.length > limit) res.destroy(new Error("response too large"));
    });
    res.on("end", () => resolve(body));
    res.on("error", reject);
  });
}

// Pushes Soloist's audio to an operator-run Icecast server as a source client (ADR-0035):
// pw-record (linked by reconcileOutputs) -> ffmpeg -> PUT /mount over TCP or TLS.
export class IcecastOutput {
  status: IcecastStatus = offStatus();
  private key = "";
  private gen = 0;
  private capture: ChildProcess | null = null;
  private encoder: ChildProcess | null = null;
  private socket: Socket | null = null;
  private streaming = false;
  private sentBytes = 0;
  private title = "";
  private timers = new Set<ReturnType<typeof setTimeout>>();

  constructor(
    private cfg: Config,
    private relink: () => void,
    private spawners: IcecastSpawners = defaultSpawners,
  ) {}

  apply(): void {
    const i = this.cfg.audio.icecast;
    const key = JSON.stringify(i);
    if (key === this.key) return;
    this.teardown();
    this.key = key;
    this.status = offStatus(i.enabled);
    if (!i.enabled) return;
    if (!i.host) {
      this.status.lastError = "Icecast needs a server host";
      return;
    }
    const gen = this.gen;
    this.startPipeline(gen, i);
    this.dial(gen, i, BACKOFF_BASE_MS);
  }

  stop(): void {
    this.key = "";
    this.teardown();
    this.status = offStatus();
  }

  // Now-playing for /admin/metadata. Ogg streams carry metadata in-stream, which Icecast
  // won't take over the admin API, so they are skipped.
  setTitle(title: string): void {
    if (title === this.title) return;
    this.title = title;
    this.sendTitle();
  }

  private sendTitle(): void {
    const i = this.cfg.audio.icecast;
    if (!this.streaming || !this.title || !i.sendTitles || i.format === "opus" || i.format === "vorbis") return;
    // Without charset Icecast reads the song as Latin-1 and mangles accents.
    const q = new URLSearchParams({ mount: i.mount, mode: "updinfo", song: this.title, charset: "UTF-8" });
    const auth = Buffer.from(`${i.username}:${i.password}`).toString("base64");
    get(`${baseUrl(i)}/admin/metadata?${q}`, { Authorization: `Basic ${auth}` })
      .then((res) => {
        res.resume();
        if (res.statusCode !== 200) log.warn("metadata update rejected: %d", res.statusCode);
      })
      .catch((e) => log.warn("metadata update failed: %s", (e as Error).message));
  }

  private teardown(): void {
    this.gen++;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.killPipeline();
    this.socket?.destroy();
    this.socket = null;
    this.streaming = false;
  }

  private killPipeline(): void {
    this.capture?.kill();
    this.encoder?.kill();
    this.capture = null;
    this.encoder = null;
  }

  private later(gen: number, ms: number, fn: () => void): void {
    const t = setTimeout(() => {
      this.timers.delete(t);
      if (gen === this.gen) fn();
    }, ms);
    t.unref?.();
    this.timers.add(t);
  }

  private startPipeline(gen: number, i: IcecastConfig): void {
    const capture = this.spawners.capture();
    const encoder = this.spawners.encoder(i);
    this.capture = capture;
    this.encoder = encoder;
    this.status.capturing = true;
    let stopped = false;
    const restart = (what: string, why: string) => {
      if (gen !== this.gen || stopped) return;
      stopped = true;
      this.killPipeline();
      this.status.capturing = false;
      log.warn("%s stopped (%s); restarting the encoder pipeline in %dms", what, why, PIPELINE_RESTART_MS);
      this.later(gen, PIPELINE_RESTART_MS, () => this.startPipeline(gen, i));
    };
    // Without a reader the PCM is dropped, so a stalled encoder can't back up pw-record.
    capture.stdout?.on("data", (chunk: Buffer) => {
      const stdin = encoder.stdin;
      if (stdin && !stdin.destroyed && stdin.writableLength < DROP_BYTES) stdin.write(chunk);
    });
    encoder.stdin?.on("error", () => {});
    encoder.stdout?.on("data", (chunk: Buffer) => this.send(chunk));
    let errText = "";
    encoder.stderr?.on("data", (c: Buffer) => { errText = (errText + c.toString()).slice(-500); });
    for (const [name, child] of [["pw-record", capture], ["ffmpeg", encoder]] as const) {
      child.on("error", (err) => {
        if (gen !== this.gen) return;
        this.status.lastError = `${name} failed: ${err.message}`;
      });
      // "close", not "exit": a failed spawn emits error + close but never exit.
      child.on("close", (code) => {
        if (gen !== this.gen) return;
        if (name === "ffmpeg" && errText.trim()) this.status.lastError = `ffmpeg: ${errText.trim().split("\n").pop()}`;
        restart(name, String(code));
      });
    }
    // The new capture node has no links yet; reconcile waits for its ports to appear.
    this.relink();
  }

  private send(chunk: Buffer): void {
    const s = this.socket;
    if (!this.streaming || !s || s.destroyed || s.writableLength >= DROP_BYTES) return;
    s.write(chunk);
    this.sentBytes += chunk.length;
  }

  private dial(gen: number, i: IcecastConfig, backoffMs: number): void {
    const sock = i.tls
      ? tlsConnect({ host: i.host, port: i.port, servername: i.host })
      : netConnect({ host: i.host, port: i.port });
    this.socket = sock;
    sock.setKeepAlive(true, 10_000);
    let head = "";
    let retryMs = backoffMs;
    sock.once(i.tls ? "secureConnect" : "connect", () => sock.write(sourceRequest(i)));
    const onData = (chunk: Buffer) => {
      head += chunk.toString("latin1");
      if (head.length > 8192) return sock.destroy(new Error("bad response from server"));
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) return;
      const m = /^HTTP\/\d\.\d (\d{3})\s*(.*)/.exec(head);
      const code = m ? Number(m[1]) : 0;
      if (code === 100 || code === 200) {
        sock.off("data", onData);
        sock.on("data", () => {});
        if (gen !== this.gen) return;
        this.streaming = true;
        this.status.connected = true;
        this.status.lastError = null;
        retryMs = BACKOFF_BASE_MS;
        log("streaming to %s:%d%s", i.host, i.port, i.mount);
        this.sendTitle();
        this.later(gen, PROBE_DELAY_MS, () => this.probeLoop(gen, i));
        // Icecast lists the mount in its stats only once the first audio has arrived.
        this.later(gen, STATS_FIRST_MS, () => this.statsLoop(gen, i));
        return;
      }
      const reason = (m?.[2] ?? "").split("\r\n")[0].trim();
      const hint = code === 401 ? " (check the source username and password)" : code === 403 ? " (mount in use or not allowed)" : "";
      this.status.lastError = `${code || "Bad response"} ${reason}${hint}`.trim();
      retryMs = BACKOFF_MAX_MS;
      sock.destroy();
    };
    sock.on("data", onData);
    sock.on("error", (err) => {
      if (gen !== this.gen) return;
      if (!this.status.lastError || this.status.connected) this.status.lastError = err.message;
      log.error("%s:%d error: %s", i.host, i.port, err.message);
    });
    sock.on("close", () => {
      if (gen !== this.gen) return;
      this.socket = null;
      this.streaming = false;
      this.status.connected = false;
      this.status.listeners = null;
      this.later(gen, retryMs, () => this.dial(gen, i, Math.min(retryMs * 2, BACKOFF_MAX_MS)));
    });
  }

  private probeLoop(gen: number, i: IcecastConfig): void {
    if (!this.streaming) return;
    void this.probe(i).then((lagMs) => {
      if (gen !== this.gen) return;
      if (lagMs !== null) {
        this.status.lagMs = lagMs;
        this.status.lagAt = Date.now();
      }
      this.later(gen, PROBE_EVERY_MS, () => this.probeLoop(gen, i));
    });
  }

  // Listens to our own mount for a few seconds and measures the burst-on-connect backlog.
  private async probe(i: IcecastConfig): Promise<number | null> {
    try {
      const res = await get(icecastListenUrl(i), {});
      if (res.statusCode !== 200) {
        res.resume();
        log.warn("lag probe got %d from the mount", res.statusCode);
        return null;
      }
      const t0 = Date.now();
      const sent0 = this.sentBytes;
      let received = 0;
      res.on("data", (c: Buffer) => { received += c.length; });
      await new Promise((r) => setTimeout(r, PROBE_SPAN_MS));
      res.destroy();
      const elapsed = Date.now() - t0;
      const lag = burstLagMs(received, ((this.sentBytes - sent0) * 1000) / elapsed, elapsed);
      if (lag !== null) log("measured listener lag: %dms", lag);
      return lag;
    } catch (e) {
      log.warn("lag probe failed: %s", (e as Error).message);
      return null;
    }
  }

  private statsLoop(gen: number, i: IcecastConfig): void {
    if (!this.streaming) return;
    get(`${baseUrl(i)}/status-json.xsl`, {})
      .then(async (res) => {
        const body = res.statusCode === 200 ? await readBody(res) : (res.resume(), "");
        if (gen === this.gen) this.status.listeners = listenersFromStats(body, i.mount);
      })
      .catch(() => { if (gen === this.gen) this.status.listeners = null; })
      .finally(() => this.later(gen, STATS_EVERY_MS, () => this.statsLoop(gen, i)));
  }
}

// "Artist - Title" from a track_changed / playback_state frame, or "" when there is no item.
export function nowPlayingTitle(message: Record<string, unknown>): string {
  const d = (message.item as { decorations?: Record<string, any> } | undefined)?.decorations;
  if (!d) return "";
  const title = String(d.identity?.name ?? "");
  const creators: any[] = Array.isArray(d.creators) ? d.creators : [];
  const artist = creators.map((c) => c?.entity?.decorations?.identity?.name).filter(Boolean).join(", ");
  return [artist, title].filter(Boolean).join(" - ");
}
