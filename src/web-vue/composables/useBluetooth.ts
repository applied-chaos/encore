import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import type { BluetoothDeviceView, BluetoothView } from "../../wire-contract";

const POLL_MS = 5000;

const view = ref<BluetoothView>({ available: false, devices: [] });
const loaded = ref(false);
let users = 0;
let timer: ReturnType<typeof setInterval> | undefined;
let inflight: Promise<void> | null = null;

function refresh(): Promise<void> {
  inflight ??= (async () => {
    try {
      const res = await fetch("/api/bluetooth", { credentials: "same-origin" });
      if (res.ok) view.value = await res.json();
      else if (!loaded.value) view.value = { available: false, devices: [] };
    } catch {
      if (!loaded.value) view.value = { available: false, devices: [] };
    } finally {
      loaded.value = true;
      inflight = null;
    }
  })();
  return inflight;
}

const byMac = computed(() => new Map<string, BluetoothDeviceView>(view.value.devices.map((d) => [d.address.toUpperCase(), d])));
// Changes whenever a device connects, drops or gains its sink: the moment the sink list is worth re-reading.
const sinkEpoch = computed(() => view.value.devices.map((d) => `${d.address}=${d.status}/${d.hasSink}`).join());

export function useBluetoothState() {
  return { view, loaded, refresh, byMac, sinkEpoch };
}

// One shared /api/bluetooth poll while any consumer is mounted, so background reconnects show up live.
export function useBluetooth() {
  onMounted(() => {
    if (users++ > 0) return;
    void refresh();
    timer = setInterval(() => { if (document.visibilityState === "visible") void refresh(); }, POLL_MS);
  });
  onBeforeUnmount(() => {
    if (--users > 0) return;
    clearInterval(timer);
    timer = undefined;
  });
  return useBluetoothState();
}
