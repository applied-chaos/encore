import type { Config } from "./config.js";
import type { PwSink } from "./pipewire.js";
import { connectBluetoothDevice, listBluetooth, systemBus, type BluetoothDevice, type BusConnect } from "./bluetooth.js";
import { getPipewireDeviceOverride, isDockerMode } from "./runtime.js";

export const RECONNECT_BASE_MS = 15_000;
export const RECONNECT_MAX_MS = 300_000;
const TICK_MS = 5_000;

export type BluetoothState = "connected" | "disconnected" | "no-sink";
export interface BluetoothDeviceView extends BluetoothDevice { selected: boolean; status: BluetoothState }

const SINK_MAC = /^bluez_output\.([0-9A-Fa-f]{2}(?:_[0-9A-Fa-f]{2}){5})\./;

function macOf(node: string): string | null {
  const m = SINK_MAC.exec(node.trim());
  return m ? m[1].replace(/_/g, ":").toUpperCase() : null;
}

export function selectedBluetoothMacs(cfg: Config, docker = isDockerMode(), override = getPipewireDeviceOverride()): Set<string> {
  const nodes = docker ? cfg.audio.outputs : [cfg.soloist.pipewireDevice || override];
  const macs = new Set<string>();
  for (const n of nodes) {
    const mac = macOf(n);
    if (mac) macs.add(mac);
  }
  return macs;
}

export function bluetoothView(devices: BluetoothDevice[], sinks: PwSink[], selected: Set<string>): BluetoothDeviceView[] {
  const withSink = new Set(sinks.map((s) => macOf(s.name)).filter((m): m is string => m !== null));
  return devices.map((d) => {
    const mac = d.address.toUpperCase();
    const isSelected = selected.has(mac);
    const status: BluetoothState = !d.connected ? "disconnected" : isSelected && !withSink.has(mac) ? "no-sink" : "connected";
    return { ...d, selected: isSelected, status };
  });
}

export interface ReconnectorOptions {
  connect?: BusConnect;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
  docker?: () => boolean;
  override?: () => string;
}

export interface Reconnector { tick: () => Promise<void>; stop: () => void }

export function startBluetoothReconnector(cfg: Config, opts: ReconnectorOptions = {}): Reconnector {
  const connect = opts.connect ?? systemBus;
  const now = opts.now ?? Date.now;
  const setTimer = opts.setTimer ?? ((fn, ms) => setInterval(fn, ms));
  const clearTimer = opts.clearTimer ?? ((t) => clearInterval(t as NodeJS.Timeout));
  const retry = new Map<string, { nextAt: number; delay: number }>();
  let inflight: Promise<void> | null = null;

  // A powered-off speaker is normal: failures are swallowed and never surface anywhere.
  const run = async () => {
    try {
      const selected = selectedBluetoothMacs(cfg, (opts.docker ?? isDockerMode)(), (opts.override ?? getPipewireDeviceOverride)());
      for (const mac of retry.keys()) if (!selected.has(mac)) retry.delete(mac);
      if (selected.size === 0) return;
      const { devices } = await listBluetooth(connect);
      for (const d of devices) {
        const mac = d.address.toUpperCase();
        if (!selected.has(mac)) continue;
        if (d.connected) { retry.delete(mac); continue; }
        const st = retry.get(mac) ?? { nextAt: 0, delay: RECONNECT_BASE_MS };
        retry.set(mac, st);
        if (now() < st.nextAt) continue;
        try {
          await connectBluetoothDevice(d.address, connect);
          retry.delete(mac);
        } catch {
          st.nextAt = now() + st.delay;
          st.delay = Math.min(st.delay * 2, RECONNECT_MAX_MS);
        }
      }
    } catch {
      // nothing to do until the next tick
    }
  };
  const tick = () => (inflight ??= run().finally(() => { inflight = null; }));

  const timer = setTimer(() => void tick(), TICK_MS);
  (timer as { unref?: () => void } | undefined)?.unref?.();
  void tick();
  return { tick, stop: () => clearTimer(timer) };
}
