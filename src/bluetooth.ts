import dbus from "dbus-next";
import { tryRegisterAgent } from "./bluetooth-agent.js";

export interface BluetoothDevice { address: string; name: string; connected: boolean }
export interface BluetoothStatus { available: boolean; devices: BluetoothDevice[] }

export type BusConnect = () => dbus.MessageBus;

const A2DP_SINK_UUID = "0000110b-0000-1000-8000-00805f9b34fb";
const BLUEZ_TIMEOUT_MS = 3000;
const UNAVAILABLE: BluetoothStatus = { available: false, devices: [] };

type Props = Record<string, dbus.Variant>;
type Managed = Record<string, Record<string, Props>>;

export const systemBus: BusConnect = () => dbus.systemBus();

function lowestIndexAdapter(objects: Managed): string | null {
  const index = (p: string) => Number(/hci(\d+)$/.exec(p)?.[1] ?? Infinity);
  const adapters = Object.keys(objects)
    .filter((p) => "org.bluez.Adapter1" in objects[p])
    .sort((a, b) => index(a) - index(b) || a.localeCompare(b));
  return adapters[0] ?? null;
}

function isAudio(d: Props): boolean {
  return ((d.UUIDs?.value as string[] | undefined) ?? []).includes(A2DP_SINK_UUID);
}

export function parseBluetooth(objects: Managed): BluetoothStatus {
  const adapter = lowestIndexAdapter(objects);
  if (!adapter) return UNAVAILABLE;
  const devices: BluetoothDevice[] = [];
  for (const [path, ifaces] of Object.entries(objects)) {
    const d = ifaces["org.bluez.Device1"];
    if (!d || !path.startsWith(`${adapter}/`) || d.Paired?.value !== true || !isAudio(d)) continue;
    const address = String(d.Address?.value ?? "");
    devices.push({
      address,
      name: String(d.Alias?.value || d.Name?.value || address),
      connected: d.Connected?.value === true,
    });
  }
  devices.sort((a, b) => a.name.localeCompare(b.name));
  return { available: true, devices };
}

const ACTION_TIMEOUT_MS = 30_000;
const MAC = /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/i;
const MAC_SHAPED_NAME = /^([0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i;
const REJECTED_ERRORS = new Set(["org.bluez.Error.AuthenticationFailed", "org.bluez.Error.AuthenticationRejected"]);
const CANCEL_ERRORS = new Set(["org.bluez.Error.AuthenticationCanceled", "org.bluez.Error.AuthenticationTimeout"]);
const PAIR_TIMEOUT_MS = 120_000;

export const scanTiming = { durationMs: 20_000 };

export interface ScanDevice extends BluetoothDevice { paired: boolean }
export interface ScanState { scanning: boolean; endsAt: number | null; devices: ScanDevice[] }

export type BluetoothErrorKind = "busy" | "auth" | "bad-address" | "not-found" | "cancelled" | "failed";
export class BluetoothError extends Error {
  constructor(readonly kind: BluetoothErrorKind, message: string) {
    super(message);
  }
}

interface Session { bus: dbus.MessageBus; objects: Managed; close(): void }

async function openSession(connect: BusConnect): Promise<Session> {
  let bus: dbus.MessageBus | undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    bus = connect();
    const failed = new Promise<never>((_, reject) => {
      bus!.on("error", reject);
      timer = setTimeout(() => reject(new Error("bluez timeout")), BLUEZ_TIMEOUT_MS);
    });
    const query = (async () => {
      const root = await bus!.getProxyObject("org.bluez", "/");
      const mgr = root.getInterface("org.freedesktop.DBus.ObjectManager");
      return (await mgr.GetManagedObjects()) as Managed;
    })();
    query.catch(() => {});
    const objects = await Promise.race([query, failed]);
    const open = bus;
    return { bus: open, objects, close: () => { try { open.disconnect(); } catch {} } };
  } catch (err) {
    try { bus?.disconnect(); } catch {}
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

const CONNECT_TIMEOUT_MS = 30_000;

export async function connectBluetoothDevice(address: string, connect: BusConnect = systemBus): Promise<void> {
  const bus = connect();
  let timer: NodeJS.Timeout | undefined;
  try {
    const run = (async () => {
      const root = await bus.getProxyObject("org.bluez", "/");
      const objects = (await root.getInterface("org.freedesktop.DBus.ObjectManager").GetManagedObjects()) as Managed;
      const path = Object.keys(objects).find((p) => objects[p]["org.bluez.Device1"]?.Address?.value === address);
      if (!path) throw new Error(`no BlueZ device ${address}`);
      const dev = await bus.getProxyObject("org.bluez", path);
      await dev.getInterface("org.bluez.Device1").Connect();
    })();
    run.catch(() => {});
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("bluez connect timeout")), CONNECT_TIMEOUT_MS);
    });
    await Promise.race([run, timeout]);
  } finally {
    clearTimeout(timer);
    try { bus.disconnect(); } catch {}
  }
}

export async function listBluetooth(connect: BusConnect = systemBus): Promise<BluetoothStatus> {
  try {
    const session = await openSession(connect);
    try {
      return parseBluetooth(session.objects);
    } finally {
      session.close();
    }
  } catch {
    return UNAVAILABLE;
  }
}

function displayName(d: Props): string {
  return String(d.Alias?.value || d.Name?.value || "");
}

export function parseScan(objects: Managed): ScanDevice[] {
  const adapter = lowestIndexAdapter(objects);
  if (!adapter) return [];
  const devices: ScanDevice[] = [];
  for (const [path, ifaces] of Object.entries(objects)) {
    const d = ifaces["org.bluez.Device1"];
    if (!d || !path.startsWith(`${adapter}/`) || !isAudio(d)) continue;
    const paired = d.Paired?.value === true;
    const name = displayName(d);
    if (!paired && (name === "" || MAC_SHAPED_NAME.test(name))) continue;
    const address = String(d.Address?.value ?? "");
    devices.push({ address, name: name || address, paired, connected: d.Connected?.value === true });
  }
  devices.sort((a, b) => a.name.localeCompare(b.name));
  return devices;
}

function failure(err: unknown, what: string): BluetoothError {
  if (err instanceof BluetoothError) return err;
  const type = (err as { type?: string }).type;
  if (type && REJECTED_ERRORS.has(type)) return new BluetoothError("auth", "The speaker rejected the PIN or passkey");
  if (type && CANCEL_ERRORS.has(type)) return new BluetoothError("cancelled", CANCELLED);
  const detail = (err as Error).message;
  return new BluetoothError("failed", detail ? `${what}: ${detail}` : what);
}

function withTimeout<T>(p: Promise<T>, what: string, ms = ACTION_TIMEOUT_MS): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timed out")), ms);
  });
  p.catch(() => {});
  return Promise.race([p, late]).finally(() => clearTimeout(timer)).catch((err) => {
    throw failure(err, what);
  });
}

async function getIface(bus: dbus.MessageBus, path: string, name: string) {
  const obj = await bus.getProxyObject("org.bluez", path);
  return obj.getInterface(name);
}

async function adapterPath(session: Session): Promise<string> {
  const path = lowestIndexAdapter(session.objects);
  if (!path) throw new BluetoothError("failed", "No Bluetooth adapter is available");
  return path;
}

async function setProp(bus: dbus.MessageBus, path: string, iface: string, name: string, value: dbus.Variant) {
  const props = await getIface(bus, path, "org.freedesktop.DBus.Properties");
  await props.Set(iface, name, value);
}

const scan: { scanning: boolean; timer?: NodeJS.Timeout; endsAt: number | null } = { scanning: false, endsAt: null };

async function refreshDevices(connect: BusConnect): Promise<ScanDevice[]> {
  try {
    const session = await openSession(connect);
    try {
      return parseScan(session.objects);
    } finally {
      session.close();
    }
  } catch {
    return [];
  }
}

export async function getScan(connect: BusConnect = systemBus): Promise<ScanState> {
  const devices = await refreshDevices(connect);
  return { scanning: scan.scanning, endsAt: scan.endsAt, devices };
}

export async function startScan(
  connect: BusConnect = systemBus,
  durationMs = scanTiming.durationMs,
): Promise<{ started: boolean; scanning: true; endsAt: number }> {
  if (scan.scanning) return { started: false, scanning: true, endsAt: scan.endsAt! };
  scan.scanning = true;
  scan.endsAt = Date.now() + durationMs;
  let session: Session | undefined;
  let adapter: Awaited<ReturnType<typeof getIface>> | undefined;
  let finished = false;
  const finish = async () => {
    if (finished) return;
    finished = true;
    clearTimeout(scan.timer);
    try { await adapter?.StopDiscovery(); } catch {}
    session?.close();
    scan.scanning = false;
    scan.endsAt = null;
  };
  try {
    session = await openSession(connect);
    const path = await adapterPath(session);
    const props = session.objects[path]["org.bluez.Adapter1"];
    if (props.Powered?.value !== true) await setProp(session.bus, path, "org.bluez.Adapter1", "Powered", new dbus.Variant("b", true));
    adapter = await getIface(session.bus, path, "org.bluez.Adapter1");
    await adapter.StartDiscovery();
    session.bus.on("error", () => void finish());
    scan.timer = setTimeout(() => void finish(), durationMs);
    return { started: true, scanning: true, endsAt: scan.endsAt };
  } catch (err) {
    await finish();
    throw failure(err, "Could not start scanning");
  }
}

function findDevice(session: Session, address: string): { path: string; props: Props } {
  const adapter = lowestIndexAdapter(session.objects);
  const mac = address.toUpperCase();
  for (const [path, ifaces] of Object.entries(session.objects)) {
    const d = ifaces["org.bluez.Device1"];
    if (d && adapter && path.startsWith(`${adapter}/`) && String(d.Address?.value).toUpperCase() === mac) {
      return { path, props: d };
    }
  }
  throw new BluetoothError("not-found", "That speaker is no longer known to Bluetooth. Scan again");
}

function validAddress(address: unknown): string {
  if (typeof address !== "string" || !MAC.test(address)) {
    throw new BluetoothError("bad-address", "Not a valid Bluetooth address");
  }
  return address.toUpperCase();
}

async function onDevice<T>(
  address: unknown,
  connect: BusConnect,
  fn: (session: Session, adapter: string, device: { path: string; props: Props }) => Promise<T>,
): Promise<T> {
  const mac = validAddress(address);
  let session: Session;
  try {
    session = await openSession(connect);
  } catch (err) {
    throw failure(err, "Bluetooth is not available");
  }
  try {
    return await fn(session, await adapterPath(session), findDevice(session, mac));
  } finally {
    session.close();
  }
}

const CANCELLED = "Bluetooth Pairing was cancelled";
let pairing: { address: string; cancelled: boolean } | null = null;

export async function cancelPairing(connect: BusConnect = systemBus): Promise<void> {
  const current = pairing;
  if (!current) return;
  current.cancelled = true;
  try {
    await onDevice(current.address, connect, async (session, _adapter, device) => {
      const dev = await getIface(session.bus, device.path, "org.bluez.Device1");
      await dev.CancelPairing();
    });
  } catch {}
}

export async function pairBluetooth(address: unknown, connect: BusConnect = systemBus, fingerprint: string | null = null): Promise<void> {
  const mac = validAddress(address);
  if (pairing) throw new BluetoothError("busy", "Another Bluetooth Pairing is already in progress");
  const state = { address: mac, cancelled: false };
  pairing = state;
  try {
    await onDevice(address, connect, async (session, adapter, device) => {
      const wasPaired = device.props.Paired?.value === true;
      let paired = wasPaired;
      const dev = await getIface(session.bus, device.path, "org.bluez.Device1");
      const unregister = wasPaired
        ? async () => {}
        : await tryRegisterAgent(session.bus, {
            fingerprint,
            cancelPairing: () => { state.cancelled = true; void dev.CancelPairing().catch(() => {}); },
          });
      try {
        if (!wasPaired) {
          if (state.cancelled) throw new BluetoothError("cancelled", CANCELLED);
          try { await (await getIface(session.bus, adapter, "org.bluez.Adapter1")).StopDiscovery(); } catch {}
          await withTimeout(dev.Pair().catch((err: { type?: string }) => {
            if (err.type !== "org.bluez.Error.AlreadyExists") throw err;
          }), "Bluetooth Pairing failed", PAIR_TIMEOUT_MS);
          paired = true;
        }
        await setProp(session.bus, device.path, "org.bluez.Device1", "Trusted", new dbus.Variant("b", true));
        await withTimeout(dev.Connect(), "Could not connect to the speaker");
      } catch (err) {
        if (!paired) {
          try { await dev.CancelPairing(); } catch {}
          try { await (await getIface(session.bus, adapter, "org.bluez.Adapter1")).RemoveDevice(device.path); } catch {}
        }
        if (state.cancelled && !paired) throw new BluetoothError("cancelled", CANCELLED);
        throw failure(err, "Bluetooth Pairing failed");
      } finally {
        await unregister();
      }
    });
  } finally {
    pairing = null;
  }
}

export function connectBluetooth(address: unknown, connect: BusConnect = systemBus): Promise<void> {
  return onDevice(address, connect, async (session, _adapter, device) => {
    const dev = await getIface(session.bus, device.path, "org.bluez.Device1");
    await withTimeout(dev.Connect(), "Could not connect");
  });
}

export function disconnectBluetooth(address: unknown, connect: BusConnect = systemBus): Promise<void> {
  return onDevice(address, connect, async (session, _adapter, device) => {
    const dev = await getIface(session.bus, device.path, "org.bluez.Device1");
    await withTimeout(dev.Disconnect(), "Could not disconnect");
  });
}

export function forgetBluetooth(address: unknown, connect: BusConnect = systemBus): Promise<void> {
  return onDevice(address, connect, async (session, adapter, device) => {
    const a = await getIface(session.bus, adapter, "org.bluez.Adapter1");
    await withTimeout(a.RemoveDevice(device.path), "Could not forget the speaker");
  });
}
