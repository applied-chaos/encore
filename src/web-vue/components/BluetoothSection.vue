<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { PhArrowUpRight, PhBluetooth, PhBluetoothConnected, PhBluetoothSlash, PhWarning } from "@phosphor-icons/vue";

const TROUBLESHOOTING_URL = "https://github.com/applied-chaos/encore/blob/develop/docs/adr/0033-bluetooth-via-host-bluez-over-system-bus.md";

const props = defineProps<{ placement: "docker" | "standalone"; outputDevice?: string }>();

interface BtDevice { address: string; name: string; connected: boolean; selected?: boolean; status?: "connected" | "disconnected" | "no-sink" }

const available = ref(false);
const devices = ref<BtDevice[]>([]);
const loaded = ref(false);

onMounted(async () => {
  try {
    const res = await fetch("/api/bluetooth", { credentials: "same-origin" });
    const data = res.ok ? await res.json() : null;
    available.value = data?.available === true;
    devices.value = data?.devices ?? [];
  } catch {
    available.value = false;
  } finally {
    loaded.value = true;
  }
});

const outputMac = computed(() => /^bluez_output\.([0-9A-Fa-f]{2}(?:_[0-9A-Fa-f]{2}){5})/.exec(props.outputDevice ?? "")?.[1].replace(/_/g, ":").toUpperCase());
const statusOf = (d: BtDevice) => d.status ?? (d.connected ? "connected" : "disconnected");
const isOutput = (d: BtDevice) => props.placement === "standalone" && statusOf(d) === "connected" && d.address.toUpperCase() === outputMac.value;
</script>

<template>
  <template v-if="loaded">
    <section v-if="!available && placement === 'docker'" class="card unavail-card">
      <div class="unavail"><PhBluetoothSlash :size="17" weight="fill" /><span>Bluetooth isn't available: the host has no Bluetooth adapter, or BlueZ isn't running.</span></div>
    </section>
    <div v-else-if="!available" class="unavail"><PhBluetoothSlash :size="17" weight="fill" /><span>Bluetooth isn't available: the host has no Bluetooth adapter, or BlueZ isn't running.</span></div>

    <component :is="placement === 'docker' ? 'section' : 'div'" v-else :class="placement === 'docker' ? 'card sect' : ''">
      <header v-if="placement === 'docker'" class="sect-head">
        <div>
          <div class="sect-title">Bluetooth</div>
          <div class="sect-sub">Bluetooth speakers the host knows. A connected speaker shows up in Audio Outputs.</div>
        </div>
      </header>
      <div v-else class="dev-label"><span class="flabel">Bluetooth speakers</span></div>

      <div v-if="devices.length" class="list">
        <div v-for="d in devices" :key="d.address" class="out dev">
          <div class="out-head">
            <div class="tile" :class="{ live: statusOf(d) !== 'disconnected' }">
              <PhBluetoothConnected v-if="statusOf(d) !== 'disconnected'" :size="19" weight="fill" />
              <PhBluetooth v-else :size="19" weight="fill" />
            </div>
            <div class="meta">
              <div class="name" :class="{ live: statusOf(d) !== 'disconnected' }">{{ d.name }}</div>
              <div class="mac">{{ d.address }}</div>
            </div>
            <span class="pill" :class="{ ok: statusOf(d) === 'connected', warn: statusOf(d) === 'no-sink', idle: statusOf(d) === 'disconnected' }">{{ statusOf(d) === "connected" ? "Connected" : statusOf(d) === "no-sink" ? "No audio sink" : "Disconnected" }}</span>
            <span v-if="isOutput(d)" class="pill set">Output device</span>
          </div>
          <div v-if="statusOf(d) === 'no-sink'" class="hint warn inrow">
            <PhWarning :size="16" weight="fill" />
            <div class="grow"><b>Connected, but no audio sink appeared.</b> {{ placement === "docker"
              ? "The host is probably running a Bluetooth-enabled PipeWire or PulseAudio, which takes the speaker away from Encore. Turn off Bluetooth audio on the host, then reconnect."
              : "PipeWire on the host didn't create a sink for this speaker. Check that PipeWire's Bluetooth support is installed, then reconnect." }}
              <a class="lnk" :href="TROUBLESHOOTING_URL" target="_blank" rel="noopener">Troubleshooting <PhArrowUpRight :size="16" weight="fill" /></a></div>
          </div>
        </div>
      </div>
      <p v-else class="empty">No Bluetooth Devices yet.</p>
    </component>
  </template>
</template>

<style scoped>
.sect { padding: 22px; margin-bottom: 18px; }
.sect-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 14px; margin-bottom: 16px; }
.sect-title { font-family: var(--disp); font-size: 16px; font-weight: 700; letter-spacing: -.01em; }
.sect-sub { font-size: 12.5px; color: var(--dim); margin-top: 2px; }
.dev-label { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; min-height: 20px; }

.list { display: flex; flex-direction: column; gap: 10px; }
.out { border: 1px solid var(--line); border-radius: 12px; background: var(--sub); overflow: hidden; }
.out-head { display: flex; align-items: center; gap: 14px; padding: 12px 14px; }
.tile { width: 38px; height: 38px; border-radius: 9px; flex: 0 0 auto; display: flex; align-items: center; justify-content: center; background: var(--line); color: var(--faint); }
.tile.live { background: var(--ind); color: var(--on-ind); }
.meta { flex: 1; min-width: 0; }
.name { font-size: 14px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: var(--dim); }
.name.live { color: var(--txt); }
.mac { font-size: 12px; color: var(--faint); margin-top: 2px; font-variant-numeric: tabular-nums; }

.pill { white-space: nowrap; }
.pill::before { content: ""; width: 8px; height: 8px; border-radius: 50%; background: currentColor; }
.pill.ok { background: var(--ok-s); color: var(--ok); }
.pill.warn { background: var(--warn-s); color: var(--warn); }
.pill.idle { background: var(--line); color: var(--dim); }
.pill.set { background: var(--ind-s); color: var(--link); }
.pill.set::before { display: none; }

.hint { display: flex; gap: 10px; align-items: flex-start; font-size: 12.5px; line-height: 1.5; border-radius: 10px; padding: 10px 12px; }
.hint svg { flex: 0 0 auto; margin-top: 1px; }
.hint.warn { background: var(--warn-s); color: var(--warn); }
.hint.warn b, .hint.warn svg { color: var(--warn); }
.hint.warn b { font-weight: 600; }
.hint .grow { flex: 1; }
.hint a { font-weight: 600; white-space: nowrap; }
.lnk { display: inline-flex; align-items: center; gap: 3px; }
.inrow { margin: 0 14px 12px; }

.empty { font-size: 13px; color: var(--faint); padding: 18px 0 4px; text-align: center; }
.unavail { display: flex; align-items: center; gap: 10px; font-size: 13px; color: var(--dim); }
.unavail svg { flex: 0 0 auto; color: var(--faint); }
.unavail-card { padding: 14px 18px; margin-bottom: 18px; }

@media (max-width: 640px) { .out-head { flex-wrap: wrap; } }
</style>
