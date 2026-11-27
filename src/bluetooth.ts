import dbus from "dbus-next";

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

export async function listBluetooth(connect: BusConnect = systemBus): Promise<BluetoothStatus> {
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
    return parseBluetooth(await Promise.race([query, failed]));
  } catch {
    return UNAVAILABLE;
  } finally {
    clearTimeout(timer);
    try { bus?.disconnect(); } catch {}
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
