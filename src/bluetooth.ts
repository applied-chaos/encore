import { systemBus as dbusSystemBus, Variant, type MessageBus } from "dbus-native";
import { tryRegisterAgent } from "./bluetooth-agent.js";
import type { BluetoothDevice, ScanDevice, ScanState } from "./wire-contract.js";

export interface BluetoothStatus { available: boolean; devices: BluetoothDevice[] }

export type BusConnect = () => MessageBus;

const A2DP_SINK_UUID = "0000110b-0000-1000-8000-00805f9b34fb";
const BLUEZ_TIMEOUT_MS = 3000;
const UNAVAILABLE: BluetoothStatus = { available: false, devices: [] };

// dbus-native unmarshals variants as plain values, so a property is just its value.
type Props = Record<string, unknown>;
type Managed = Record<string, Record<string, Props>>;

export const systemBus: BusConnect = () => dbusSystemBus();

function lowestIndexAdapter(objects: Managed): string | null {
  const index = (p: string) => Number(/hci(\d+)$/.exec(p)?.[1] ?? Infinity);
  const adapters = Object.keys(objects)
    .filter((p) => "org.bluez.Adapter1" in objects[p])
    .sort((a, b) => index(a) - index(b) || a.localeCompare(b));
  return adapters[0] ?? null;
}

const COD_AUDIO_SERVICE = 0x200000;
const COD_MAJOR_AUDIO_VIDEO = 0x04;

function uuidsOf(d: Props): string[] {
  return (d.UUIDs as string[] | undefined) ?? [];
}

function isAudio(d: Props): boolean {
  return uuidsOf(d).includes(A2DP_SINK_UUID);
}

// Many speakers advertise no service UUIDs until paired; their Class of Device still says "audio".
function mightBeAudio(d: Props): boolean {
  if (uuidsOf(d).length > 0) return isAudio(d);
  const cod = Number(d.Class ?? 0);
  return (cod & COD_AUDIO_SERVICE) !== 0 && ((cod >> 8) & 0x1f) === COD_MAJOR_AUDIO_VIDEO;
}

function devicesOn(objects: Managed, adapter: string): Props[] {
  return Object.entries(objects)
    .filter(([path, ifaces]) => path.startsWith(`${adapter}/`) && ifaces["org.bluez.Device1"])
    .map(([, ifaces]) => ifaces["org.bluez.Device1"]);
}

function displayName(d: Props): string {
  return String(d.Alias || d.Name || "");
}

function toDevice(d: Props): BluetoothDevice {
  const address = String(d.Address ?? "");
  return { address, name: displayName(d) || address, connected: d.Connected === true };
}

const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);

export function parseBluetooth(objects: Managed): BluetoothStatus {
  const adapter = lowestIndexAdapter(objects);
  if (!adapter) return UNAVAILABLE;
  const devices = devicesOn(objects, adapter).filter((d) => d.Paired === true && isAudio(d)).map(toDevice);
  return { available: true, devices: devices.sort(byName) };
}

const ACTION_TIMEOUT_MS = 30_000;
const MAC = /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/i;
const MAC_SHAPED_NAME = /^([0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i;
const REJECTED_ERRORS = new Set(["org.bluez.Error.AuthenticationFailed", "org.bluez.Error.AuthenticationRejected"]);
const CANCEL_ERRORS = new Set(["org.bluez.Error.AuthenticationCanceled", "org.bluez.Error.AuthenticationTimeout"]);
const PAIR_TIMEOUT_MS = 120_000;

export const scanTiming = { durationMs: 20_000 };

export type BluetoothErrorKind = "busy" | "auth" | "bad-address" | "not-found" | "cancelled" | "failed";
export class BluetoothError extends Error {
  constructor(readonly kind: BluetoothErrorKind, message: string) {
    super(message);
  }
}

// close() is async in dbus-native; callers only need the connection torn down, not to wait for it.
function closeBus(bus: MessageBus): void {
  try { bus.close().catch(() => {}); } catch {}
}

interface Session { bus: MessageBus; objects: Managed; close(): void }

async function openSession(connect: BusConnect): Promise<Session> {
  let bus: MessageBus | undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    bus = connect();
    const failed = new Promise<never>((_, reject) => {
      bus!.connection.on("error", reject);
      timer = setTimeout(() => reject(new Error("bluez timeout")), BLUEZ_TIMEOUT_MS);
    });
    const query = (async () => {
      const mgr = await bus!.getInterface("org.bluez", "/", "org.freedesktop.DBus.ObjectManager");
      return (await mgr.GetManagedObjects()) as Managed;
    })();
    query.catch(() => {});
    const objects = await Promise.race([query, failed]);
    const open = bus;
    return { bus: open, objects, close: () => closeBus(open) };
  } catch (err) {
    if (bus) closeBus(bus);
    throw err;
  } finally {
    clearTimeout(timer);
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

export function parseScan(objects: Managed): ScanDevice[] {
  const adapter = lowestIndexAdapter(objects);
  if (!adapter) return [];
  const devices: ScanDevice[] = [];
  for (const d of devicesOn(objects, adapter)) {
    const paired = d.Paired === true;
    if (!(paired ? isAudio(d) : mightBeAudio(d))) continue;
    const name = displayName(d);
    if (!paired && (name === "" || MAC_SHAPED_NAME.test(name))) continue;
    devices.push({ ...toDevice(d), paired });
  }
  return devices.sort(byName);
}

function toBluetoothError(err: unknown, what: string): BluetoothError {
  if (err instanceof BluetoothError) return err;
  const type = (err as { dbusName?: string }).dbusName;
  if (type && REJECTED_ERRORS.has(type)) return new BluetoothError("auth", "The speaker rejected the PIN or passkey");
  if (type && CANCEL_ERRORS.has(type)) return new BluetoothError("cancelled", CANCELLED);
  const detail = (err as Error).message;
  const known = detail && KNOWN_FAILURES.find(([pattern]) => pattern.test(detail));
  if (known) return new BluetoothError("failed", known[1]);
  return new BluetoothError("failed", detail ? `${what}: ${detail}` : what);
}

// BlueZ's Failed errors carry terse reason codes; say what they mean and what to do.
const KNOWN_FAILURES: [RegExp, string][] = [
  [/profile-unavailable/i, "Encore's Bluetooth audio isn't running, so the speaker has nothing to connect to. Restart Encore and try again."],
  [/page-timeout|host is down|timed out/i, "The speaker didn't respond. Check it's switched on and in range, then try again."],
  [/refused|abort-by-remote|connection-canceled/i, "The speaker turned the connection down. It may be connected to another device: disconnect it there, then try again."],
  [/in progress|already connected/i, "The speaker is already connecting. Give it a few seconds."],
];

function withTimeout<T>(p: Promise<T>, what: string, ms = ACTION_TIMEOUT_MS): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timed out")), ms);
  });
  p.catch(() => {});
  return Promise.race([p, late]).finally(() => clearTimeout(timer)).catch((err) => {
    throw toBluetoothError(err, what);
  });
}

async function getIface(bus: MessageBus, path: string, name: string) {
  return bus.getInterface("org.bluez", path, name);
}

function adapterPath(session: Session): string {
  const path = lowestIndexAdapter(session.objects);
  if (!path) throw new BluetoothError("failed", "No Bluetooth adapter is available");
  return path;
}

async function setProp(bus: MessageBus, path: string, iface: string, name: string, value: Variant) {
  const props = await getIface(bus, path, "org.freedesktop.DBus.Properties");
  await props.Set(iface, name, value);
}

const scanState: { scanning: boolean; timer?: NodeJS.Timeout; endsAt: number | null; stop?: () => Promise<void> } = { scanning: false, endsAt: null };

const heldDisconnected = new Set<string>();

export function isHeldDisconnected(address: string): boolean {
  return heldDisconnected.has(address.toUpperCase());
}

export function releaseDisconnectHold(address: string): void {
  heldDisconnected.delete(address.toUpperCase());
}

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
  return { scanning: scanState.scanning, endsAt: scanState.endsAt, devices };
}

export async function startScan(
  connect: BusConnect = systemBus,
  durationMs = scanTiming.durationMs,
): Promise<{ started: boolean; scanning: true; endsAt: number }> {
  if (scanState.scanning) return { started: false, scanning: true, endsAt: scanState.endsAt! };
  scanState.scanning = true;
  scanState.endsAt = Date.now() + durationMs;
  let session: Session | undefined;
  let adapter: Awaited<ReturnType<typeof getIface>> | undefined;
  let finished = false;
  const finish = async () => {
    if (finished) return;
    finished = true;
    scanState.stop = undefined;
    clearTimeout(scanState.timer);
    try { await adapter?.StopDiscovery(); } catch {}
    session?.close();
    scanState.scanning = false;
    scanState.endsAt = null;
  };
  try {
    session = await openSession(connect);
    const path = adapterPath(session);
    const props = session.objects[path]["org.bluez.Adapter1"];
    if (props.Powered !== true) await setProp(session.bus, path, "org.bluez.Adapter1", "Powered", new Variant("b", true));
    adapter = await getIface(session.bus, path, "org.bluez.Adapter1");
    await adapter.SetDiscoveryFilter({ Transport: new Variant("s", "bredr") });
    await adapter.StartDiscovery();
    session.bus.connection.on("error", () => void finish());
    scanState.timer = setTimeout(() => void finish(), durationMs);
    scanState.stop = finish;
    return { started: true, scanning: true, endsAt: scanState.endsAt };
  } catch (err) {
    await finish();
    throw toBluetoothError(err, "Could not start scanning");
  }
}

function findDevice(session: Session, address: string): { path: string; props: Props } {
  const adapter = lowestIndexAdapter(session.objects);
  const mac = address.toUpperCase();
  for (const [path, ifaces] of Object.entries(session.objects)) {
    const d = ifaces["org.bluez.Device1"];
    if (d && adapter && path.startsWith(`${adapter}/`) && String(d.Address).toUpperCase() === mac) {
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

async function withDevice<T>(
  address: unknown,
  connect: BusConnect,
  fn: (session: Session, adapter: string, device: { path: string; props: Props }) => Promise<T>,
): Promise<T> {
  const mac = validAddress(address);
  let session: Session;
  try {
    session = await openSession(connect);
  } catch (err) {
    throw toBluetoothError(err, "Bluetooth is not available");
  }
  try {
    return await fn(session, adapterPath(session), findDevice(session, mac));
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
    await withDevice(current.address, connect, async (session, _adapter, device) => {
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
    await withDevice(address, connect, async (session, adapter, device) => {
      const wasPaired = device.props.Paired === true;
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
          await scanState.stop?.();
          if (state.cancelled) throw new BluetoothError("cancelled", CANCELLED);
          await withTimeout(dev.Pair().catch((err: { dbusName?: string }) => {
            if (err.dbusName !== "org.bluez.Error.AlreadyExists") throw err;
          }), "Bluetooth Pairing failed", PAIR_TIMEOUT_MS);
          if (state.cancelled) throw new BluetoothError("cancelled", CANCELLED);
          paired = true;
        }
        releaseDisconnectHold(mac);
        await setProp(session.bus, device.path, "org.bluez.Device1", "Trusted", new Variant("b", true));
        await withTimeout(dev.Connect(), "Could not connect to the speaker");
      } catch (err) {
        if (!paired) {
          try { await dev.CancelPairing(); } catch {}
          try { await (await getIface(session.bus, adapter, "org.bluez.Adapter1")).RemoveDevice(device.path); } catch {}
        }
        if (state.cancelled && !paired) throw new BluetoothError("cancelled", CANCELLED);
        throw toBluetoothError(err, "Bluetooth Pairing failed");
      } finally {
        await unregister();
      }
    });
  } finally {
    pairing = null;
  }
}

export async function connectBluetooth(address: unknown, connect: BusConnect = systemBus): Promise<void> {
  const mac = validAddress(address);
  await withDevice(mac, connect, async (session, _adapter, device) => {
    const dev = await getIface(session.bus, device.path, "org.bluez.Device1");
    await withTimeout(dev.Connect(), "Could not connect");
  });
  releaseDisconnectHold(mac);
}

export async function disconnectBluetooth(address: unknown, connect: BusConnect = systemBus): Promise<void> {
  const mac = validAddress(address);
  heldDisconnected.add(mac);
  try {
    await withDevice(mac, connect, async (session, _adapter, device) => {
      const dev = await getIface(session.bus, device.path, "org.bluez.Device1");
      await withTimeout(dev.Disconnect(), "Could not disconnect");
    });
  } catch (err) {
    heldDisconnected.delete(mac);
    throw err;
  }
}

export async function forgetBluetooth(address: unknown, connect: BusConnect = systemBus): Promise<void> {
  const mac = validAddress(address);
  await withDevice(mac, connect, async (session, adapter, device) => {
    const a = await getIface(session.bus, adapter, "org.bluez.Adapter1");
    await withTimeout(a.RemoveDevice(device.path), "Could not forget the speaker");
  });
  releaseDisconnectHold(mac);
}
