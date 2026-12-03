// Fronts Soloist's unauthenticated localhost-only control WS with token auth.

import { SNAPSTREAM_PATH, proxyStreamUpgrade, handleListenerRequest } from "./snapstream-proxy.js";
import { createServer, type Server, type IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { randomUUID } from "node:crypto";
import { WebSocketServer } from "ws";
import type { Config } from "./config.js";
import type { SoloistControl } from "./supervisor.js";
import { sameOrigin, resolveAuth, type ClientAuth } from "./auth.js";
import { attachPromptChannel } from "./bluetooth-agent.js";
import { AppControl, APP_CONTROL_PATH, appControlAllowed } from "./appcontrol.js";
import { attachWebhooks, WebhookHistory, type WebhookDelivery } from "./webhooks.js";
import { SoloistRelay, type RelayStatus } from "./relay.js";
import { ExternalSnapcast } from "./snapexternal.js";
import { IcecastOutput, nowPlayingTitle } from "./icecast.js";
import { handleWebRequest } from "./web.js";
import { reconcileOutputs, startSinkPolling } from "./pipewire.js";
import { startBluetoothReconnector } from "./bluetooth-reconnect.js";
import { isDockerMode } from "./runtime.js";
import { SoloistHub, type UpstreamFrame } from "./hub.js";
import { makeLog } from "./log.js";
import type { ClientMeta, IcecastStatus, ProxyStatus } from "./wire-contract.js";

export type { ClientMeta, ProxyStatus } from "./wire-contract.js";

const log = makeLog("proxy");

// Heartbeat for the proxy_status diagnostic stream. Eager pushes on client churn keep it
// fresh between beats; this only bounds staleness of the fields that change on their own.
const PROXY_STATUS_INTERVAL_MS = 3000;

export interface AutoplayState {
  fired: boolean;
}

export function shouldAutoplay(prev: AutoplayState, next: UpstreamFrame): boolean {
  return !prev.fired && next.type === "auth_state" && next.message.logged_in === true;
}

// Parses "HOST:PORT" from the last colon, so an IPv6 literal like "[::1]:8687" still
// splits at the port separator rather than an inner colon. Surrounding brackets are
// stripped: server.listen wants "::1", not "[::1]".
export function listenParts(listen: string): { host: string; port: number } {
  const i = listen.lastIndexOf(":");
  if (i < 0) throw new Error(`invalid proxy.listen "${listen}": expected HOST:PORT`);
  const host = (listen.slice(0, i) || "0.0.0.0").replace(/^\[(.*)\]$/, "$1");
  const port = Number(listen.slice(i + 1));
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`invalid proxy.listen "${listen}": bad port`);
  }
  return { host, port };
}

// ENCORE_PORT overrides only the port, and only at bind time, so it is never written
// back into the Config File (the round-trip problem ADR-0010 removed env to avoid).
export function effectiveListen(listen: string, env: NodeJS.ProcessEnv = process.env): { host: string; port: number } {
  const parts = listenParts(listen);
  const raw = env.ENCORE_PORT?.trim();
  if (!raw) return parts;
  const port = Number(raw);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`invalid ENCORE_PORT "${raw}": expected 1-65535`);
  }
  return { host: parts.host, port };
}

function bindError(err: NodeJS.ErrnoException, port: number): Error {
  if (err.code === "EACCES") {
    return new Error(`cannot listen on port ${port}: permission denied (ports below 1024 need root). Set ENCORE_PORT or proxy.listen to a higher port, e.g. 8687`);
  }
  if (err.code === "EADDRINUSE") {
    return new Error(`cannot listen on port ${port}: already in use. Set ENCORE_PORT or proxy.listen to a free port`);
  }
  return err;
}

export interface RunningProxy {
  server: Server;
  hub: SoloistHub;
  appControl: AppControl;
  close(): Promise<void>;
}

// Soloist commands take type "command" + a command field (not type:"activate").
export const AUTOPLAY_FRAMES: Record<string, unknown>[] = [
  { type: "command", command: "activate" },
  { type: "command", command: "play" },
];

// activate makes this the active Connect device, which resets its volume to 100%. If
// Soloist has reported a volume, append a set_volume so autoplay restores what the user
// was listening at instead of jumping to full volume.
export function autoplayFrames(preservedVolume: number | null): Record<string, unknown>[] {
  return preservedVolume === null
    ? AUTOPLAY_FRAMES
    : [...AUTOPLAY_FRAMES, { type: "command", command: "set_volume", volume: preservedVolume }];
}

// How long after activating to keep re-asserting the preserved volume. Soloist applies its
// initial volume (the audio system default, ~100%) when the stream *starts playing*, which
// lands a second or two after activate — so a single up-front set_volume gets clobbered.
const AUTOPLAY_VOLUME_RESTORE_MS = 8000;

// Reads cfg.autoplay live so a PUT /api/config toggle applies without a restart.
function attachAutoplay(hub: SoloistHub, cfg: Config): void {
  const state: AutoplayState = { fired: false };
  // Login -> get_state (side-effect-free) -> activate off the volume it reports, then hold
  // that volume against Soloist's delayed initial-volume reset for a short window.
  let awaitingState = false;
  let target: number | null = null; // volume to hold after activation, null once settled
  let corrected = false;
  let deadline = 0;
  const stopRestore = () => {
    target = null;
    corrected = false;
    deadline = 0;
  };
  hub.onConnect(() => {
    state.fired = false;
    awaitingState = false;
    stopRestore();
  });
  hub.observe((frame) => {
    if (!cfg.autoplay) return;
    if (frame.type === "error") log.error("autoplay: upstream error frame: %s", frame.raw);
    if (target !== null) {
      if (Date.now() > deadline) {
        stopRestore();
      } else if (typeof frame.message.volume === "number") {
        const v = frame.message.volume;
        if (v !== target) {
          log("autoplay: volume reset to %d, restoring %d", v, target);
          hub.inject({ type: "command", command: "set_volume", volume: target });
          corrected = true;
        } else if (corrected) {
          stopRestore();
        }
      }
    }
    if (awaitingState && frame.type === "playback_state") {
      awaitingState = false;
      const vol = frame.message.volume;
      const preserved = typeof vol === "number" ? vol : null;
      log("autoplay: activating, restoring volume %s", preserved ?? "unchanged");
      for (const autoplayFrame of autoplayFrames(preserved)) hub.inject(autoplayFrame);
      if (preserved !== null) {
        target = preserved;
        corrected = false;
        deadline = Date.now() + AUTOPLAY_VOLUME_RESTORE_MS;
      }
      return;
    }
    if (!shouldAutoplay(state, frame)) return;
    state.fired = true;
    awaitingState = true;
    log("autoplay: logged in, requesting playback state before activating");
    hub.inject({ type: "command", command: "get_state" });
  });
}

function webhookOk(d: WebhookDelivery): boolean {
  return d.error === null && d.status !== null && d.status >= 200 && d.status < 300;
}

// Compact Proxy Status snapshot for the `proxy_status` diagnostic stream. The webhook field
// carries the last delivery's summary only — timestamp, type, HTTP status, ok — never its
// headers or body; full-detail webhook history rides the separate `webhooks` stream.
export function buildProxyStatus(
  hub: SoloistHub,
  relay: RelayStatus,
  history: WebhookHistory,
  control?: SoloistControl,
  icecast: IcecastStatus | null = null,
): ProxyStatus {
  const last = history.last();
  return {
    soloist: {
      state: control?.soloistStatus().state ?? null,
      upstream: hub.upstreamConnected,
      loggedIn: hub.loggedIn(),
    },
    clients: hub.clientCount(),
    relay,
    webhook: last ? { at: last.at, type: last.type, status: last.status, ok: webhookOk(last) } : null,
    icecast,
  };
}

interface DiagnosticsHandles {
  publishProxyStatus: () => void;
  statusTimer: ReturnType<typeof setInterval>;
  unlistenWebhooks: () => void;
}

// Diagnostic streams over the App-Control WS: Debug Subscribers only, never
// hub.broadcastMessage (that is the pure `/` Downstream path) or the Relay.
function wireDiagnostics(
  hub: SoloistHub,
  relay: SoloistRelay,
  appControl: AppControl,
  history: WebhookHistory,
  control: SoloistControl | undefined,
  icecast: () => IcecastStatus | null,
): DiagnosticsHandles {
  const snapshot = () => buildProxyStatus(hub, relay.status, history, control, icecast());
  const publishProxyStatus = () => appControl.publish("proxy_status", snapshot());
  hub.observe((frame) => appControl.publish("frame", frame.message));
  const unlistenWebhooks = history.onEntry((d) => appControl.publish("webhooks", d));
  // On subscribe, seed the new socket with the current snapshot so a diagnostics UI paints
  // immediately instead of waiting for the next change/heartbeat.
  appControl.onSubscribe((stream, send) => {
    if (stream === "proxy_status") send(snapshot());
    else if (stream === "clients") send(hub.clientList());
    else if (stream === "webhooks") send(history.entries());
  });
  const statusTimer = setInterval(publishProxyStatus, PROXY_STATUS_INTERVAL_MS);
  statusTimer.unref?.();
  return { publishProxyStatus, statusTimer, unlistenWebhooks };
}

function handleUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  cfg: Config,
  hub: SoloistHub,
  appControl: AppControl,
  wss: WebSocketServer,
  publishProxyStatus: () => void,
): void {
  const path = new URL(req.url ?? "/", "http://localhost").pathname;
  // App-Control WebSocket: operator-only diagnostics on a session cookie + same-host
  // origin (no tokens). Registered as a Debug Subscriber, never a Downstream Client.
  if (path === APP_CONTROL_PATH) {
    if (!appControlAllowed(req, cfg)) {
      log.warn("rejected app-control upgrade from %s: no session or cross-origin", req.socket.remoteAddress);
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\nForbidden\n");
      socket.destroy();
      return;
    }
    appControl.handleUpgrade(req, socket, head);
    return;
  }
  if (path === SNAPSTREAM_PATH && cfg.listener) {
    proxyStreamUpgrade(req, socket, head);
    return;
  }
  const { tier, auth } = resolveAuth(req, cfg);
  if (tier === "none") {
    log.warn("rejected connection from %s: bad/missing token", req.socket.remoteAddress);
    socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\nUnauthorized\n");
    socket.destroy();
    return;
  }
  // A cookie-authed upgrade must be same-origin, or a malicious page could ride the
  // ambient session cookie into full control (cross-site WebSocket hijacking). Keyed on
  // the derived auth kind, not token presence: a bogus token alongside a valid cookie
  // still resolves to session-cookie and must not slip past this gate.
  if (auth === "session-cookie" && !sameOrigin(req)) {
    log.warn("rejected cookie upgrade from %s: cross-origin", req.socket.remoteAddress);
    socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\nForbidden\n");
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (client) => {
    hub.register(client, {
      id: randomUUID(),
      remoteAddr: req.socket.remoteAddress ?? "",
      tier,
      auth: auth as ClientAuth,
      connectedAt: Date.now(),
      userAgent: req.headers["user-agent"] ?? "",
    });
    // Eager diagnostic push: a Downstream Client join/leave changes the Client Count and
    // list, so refresh Debug Subscribers now rather than waiting for the heartbeat.
    publishProxyStatus();
    appControl.publish("clients", hub.clientList());
    // ws emits `close` after `error`, so fire once: one disconnect is one diagnostic event.
    let gone = false;
    const onGone = () => {
      if (gone) return;
      gone = true;
      hub.unregister(client);
      publishProxyStatus();
      appControl.publish("clients", hub.clientList());
    };
    client.on("message", (data, isBinary) => hub.forward(client, data, isBinary));
    client.on("close", onGone);
    client.on("error", onGone);
  });
}

export function makeServer(cfg: Config, configPath: string, control?: SoloistControl): Promise<RunningProxy> {
  const { host, port } = effectiveListen(cfg.proxy.listen);
  const hub = new SoloistHub(() => `ws://${cfg.soloistWs}`, control);
  attachAutoplay(hub, cfg);
  const history = attachWebhooks(hub, cfg);
  const relay = new SoloistRelay(hub, cfg);
  const externalSnapcast = new ExternalSnapcast(cfg, () =>
    void reconcileOutputs(cfg).catch((e) => log.error("external snapcast relink failed: %s", (e as Error).message)),
  );
  const icecast = new IcecastOutput(cfg, () =>
    void reconcileOutputs(cfg).catch((e) => log.error("icecast relink failed: %s", (e as Error).message)),
  );
  hub.observe((frame) => {
    if (frame.type === "track_changed" || frame.type === "playback_state") {
      const title = nowPlayingTitle(frame.message);
      if (title) icecast.setTitle(title);
    }
  });
  const appControl = new AppControl(cfg);
  attachPromptChannel(appControl);
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

  // Broadcast the (possibly changed) Overlay Config to open overlays so they restyle
  // live on save — no reload needed in OBS — and re-dial the Relay if its url/auth changed.
  const onConfigChange = (c: Config) => {
    hub.broadcastMessage({ type: "overlay_config", overlay: c.overlay });
    relay.apply();
    if (isDockerMode()) {
      externalSnapcast.apply();
      icecast.apply();
    }
  };

  const { publishProxyStatus, statusTimer, unlistenWebhooks } = wireDiagnostics(hub, relay, appControl, history, control, () => (isDockerMode() ? icecast.status : null));

  const server = createServer((req, res) => {
    if (cfg.listener && handleListenerRequest(req, res, cfg.web.sessionSecret)) return;
    if (!handleWebRequest(req, res, cfg, configPath, control, onConfigChange, relay.status, (r) => appControl.closeForRequest(r), () => externalSnapcast.status, () => icecast.status)) res.writeHead(404, { "content-type": "text/plain" }).end("Not found\n");
  });

  server.on("upgrade", (req, socket, head) => handleUpgrade(req, socket, head, cfg, hub, appControl, wss, publishProxyStatus));

  const hubRun = hub.run();
  hubRun.catch((e) => log.error("hub crashed: %s", (e as Error).message));

  const relayRun = relay.run();
  relayRun.catch((e) => log.error("relay crashed: %s", (e as Error).message));

  // Docker only: the Snapcast + hardware fan-out and its sink cache. In
  // standalone there is no soloist-sink to reconcile — Soloist outputs to its device direct.
  if (isDockerMode()) {
    // Boot-time fan-out: link soloist-sink:monitor to the configured Audio Outputs.
    // Fire-and-forget — it waits/retries for target nodes and must not block listen.
    void reconcileOutputs(cfg).catch((e) => log.error("boot reconcile failed: %s", (e as Error).message));
    // Keeps the Audio page's sink list warm and relinks outputs after a PipeWire restart or hot-plug.
    startSinkPolling(cfg);
    externalSnapcast.apply();
    icecast.apply();
  }
  const bluetooth = startBluetoothReconnector(cfg);

  return new Promise((resolve, reject) => {
    server.once("error", (err) => reject(bindError(err, port)));
    server.listen(port, host, () => {
      log("proxy listening on %s:%d -> ws://%s", host, port, cfg.soloistWs);
      resolve({
        server,
        hub,
        appControl,
        close: async () => {
          clearInterval(statusTimer);
          unlistenWebhooks();
          hub.stop();
          relay.stop();
          externalSnapcast.stop();
          icecast.stop();
          bluetooth.stop();
          await appControl.stop();
          wss.close();
          await new Promise<void>((res) => server.close(() => res()));
        },
      });
    });
  });
}

export async function serveProxy(cfg: Config, configPath: string, signal: AbortSignal, control?: SoloistControl): Promise<void> {
  const running = await makeServer(cfg, configPath, control);
  if (!signal.aborted) {
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
  }
  await running.close();
}
