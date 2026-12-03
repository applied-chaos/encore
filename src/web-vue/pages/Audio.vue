<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, useId, watch } from "vue";
import { buildOutputRows, type OutputRow } from "../lib/outputRows";
import type { IcecastStatus, PwSink } from "../../wire-contract";
import { useBluetooth } from "../composables/useBluetooth";
import { useConfig } from "../composables/useConfig";
import ToggleSwitch from "../components/ToggleSwitch.vue";
import SectionCard from "../components/SectionCard.vue";
import LoadingState from "../components/LoadingState.vue";
import BluetoothSection from "../components/BluetoothSection.vue";
import SecretRow from "../components/SecretRow.vue";
import {
  PhBluetooth, PhBluetoothConnected, PhBroadcast, PhCheck, PhCopy, PhIdentificationCard, PhInfo, PhPlugsConnected, PhRadio, PhSpeakerHifi, PhWarning, PhWaveform,
} from "@phosphor-icons/vue";

// Synthetic sentinel node.name for the Snapcast toggle (mirrors SNAPCAST_KEY in
// src/pipewire.ts). Real PipeWire nodes never use it.
const SNAPCAST_KEY = "snapcast";
const MAX_DELAY_MS = 5000;


// useConfig's Config is deliberately loose (masked passthrough); narrow the slice we
// edit. Same reactive proxy, so mutations still feed the shared dirty computed.
interface IcecastCfg {
  enabled: boolean; host: string; port: number; tls: boolean; mount: string; username: string; password: string | boolean;
  format: "mp3" | "aac" | "opus" | "vorbis"; bitrate: number; name: string; genre: string; description: string; sendTitles: boolean; public: boolean; listenUrl: string;
}
interface AudioCfg {
  audio: { snapcast: boolean; outputs: string[]; outputDelays: Record<string, number>; icecast: IcecastCfg };
  streamName: string;
}

const { config, loaded, secretSet } = useConfig();
const c = config as unknown as AudioCfg;

const sinks = ref<PwSink[]>([]);
const sinksLoaded = ref(false);
const refreshedAt = ref(0);
const refreshing = ref(false);

async function refresh(force = false) {
  refreshing.value = true;
  try {
    const res = await fetch(force ? "/api/pipewire-sinks?refresh=1" : "/api/pipewire-sinks", { credentials: "same-origin" });
    const data = res.ok ? await res.json() : { sinks: [], refreshedAt: 0 };
    sinks.value = data.sinks ?? [];
    refreshedAt.value = data.refreshedAt ?? 0;
  } catch {
    sinks.value = [];
  } finally {
    sinksLoaded.value = true;
    refreshing.value = false;
  }
}
onMounted(() => refresh());

const { byMac, sinkEpoch, loaded: btLoaded } = useBluetooth();
watch([btLoaded, sinkEpoch], (_now, [wasLoaded]) => { if (wasLoaded) void refresh(true); });

const refreshedLabel = computed(() =>
  refreshedAt.value ? `Updated ${new Date(refreshedAt.value).toLocaleTimeString()}` : "",
);

// Switched-on outputs PipeWire doesn't report (e.g. an unplugged DAC) still get a row,
// so they can be switched off without editing the Config File.
const rows = computed<OutputRow[]>(() => buildOutputRows(sinks.value, c.audio.outputs, SNAPCAST_KEY));

const btSelected = computed(() => rows.value.filter((s) => s.bluetooth && isOn(s)).length);

const hardwareOn = computed(() => rows.value.some((s) => !s.bluetooth && s.name !== SNAPCAST_KEY && isOn(s)));
const showDelayHint = computed(() => btSelected.value > 0 && hardwareOn.value);

const btDevice = (s: OutputRow) => (s.mac ? byMac.value.get(s.mac) : undefined);

function kindOf(s: OutputRow) {
  if (isSnap(s)) return "Snapcast stream";
  if (s.gone) {
    const status = btDevice(s)?.status;
    return status === "no-sink" ? "Bluetooth speaker · connected, no audio sink" : "Bluetooth speaker · disconnected, reconnecting";
  }
  return s.bluetooth ? "Bluetooth speaker" : "Hardware sink";
}

const isSnap = (s: PwSink) => s.name === SNAPCAST_KEY;
const isOn = (s: PwSink) => (isSnap(s) ? c.audio.snapcast : c.audio.outputs.includes(s.name));

function toggle(s: PwSink) {
  if (isSnap(s)) {
    c.audio.snapcast = !c.audio.snapcast;
    return;
  }
  const outs = c.audio.outputs;
  const i = outs.indexOf(s.name);
  if (i >= 0) outs.splice(i, 1);
  else outs.push(s.name);
}

const ice = computed(() => c.audio.icecast);
const iceStatus = ref<IcecastStatus | null>(null);
let iceTimer: number | undefined;
async function refreshIce() {
  try {
    const r = await fetch("/api/icecast", { credentials: "same-origin" });
    if (r.ok) iceStatus.value = await r.json();
  } catch { /* keep last known status */ }
}
onMounted(() => { void refreshIce(); iceTimer = window.setInterval(refreshIce, 3000); });
onBeforeUnmount(() => clearInterval(iceTimer));

// Reflects the saved config (what the server is running), not unsaved edits.
const icePill = computed(() => {
  const st = iceStatus.value;
  if (!st?.enabled) return null;
  if (st.connected) return { cls: "ok", text: st.listeners === null ? "Live" : `Live · ${st.listeners} ${st.listeners === 1 ? "listener" : "listeners"}` };
  return st.lastError ? { cls: "bad", text: "Not connected" } : { cls: "warn", text: "Connecting…" };
});
const iceError = computed(() => (iceStatus.value?.enabled && !iceStatus.value.connected ? iceStatus.value.lastError : null));

const BITRATES = [96, 128, 160, 192, 256, 320];
const FORMATS = [
  { v: "mp3", label: "MP3" }, { v: "opus", label: "Ogg Opus" }, { v: "vorbis", label: "Ogg Vorbis" }, { v: "aac", label: "AAC" },
];
const isOgg = computed(() => ice.value.format === "opus" || ice.value.format === "vorbis");

const icePort = computed({
  get: () => String(ice.value.port ?? ""),
  set: (v: string) => { ice.value.port = Number.parseInt(v, 10) || 0; },
});

const iceUrl = computed(() => {
  const i = ice.value;
  if (!i.host) return "";
  const def = i.tls ? 443 : 80;
  const mount = `/${(i.mount || "").replace(/^\/+/, "") || "soloist"}`;
  return `${i.tls ? "https" : "http"}://${i.host}${i.port === def ? "" : `:${i.port}`}${mount}`;
});
const copied = ref(false);
async function copyIceUrl() {
  try {
    await navigator.clipboard.writeText(iceUrl.value);
    copied.value = true;
    setTimeout(() => { copied.value = false; }, 1500);
  } catch { /* clipboard unavailable */ }
}

const uid = useId();
const fieldId = (name: string) => `${uid}-${name}`;

const delayOf = (name: string) => c.audio.outputDelays[name] || 0;
function setDelay(name: string, v: string) {
  c.audio.outputDelays[name] = Math.min(MAX_DELAY_MS, Math.max(0, Math.floor(Number(v) || 0)));
}
</script>

<template>
  <div>
  <SectionCard title="Audio Outputs" subtitle="Route Soloist's stream to Snapcast, Icecast or a hardware sink.">
    <template #action>
      <span v-if="refreshedLabel" class="stamp">{{ refreshedLabel }}</span>
      <button type="button" class="btn" :disabled="refreshing" @click="refresh(true)">
        {{ refreshing ? "Refreshing…" : "Refresh sinks" }}
      </button>
    </template>

    <div v-if="loaded && rows.length" class="list">
      <div v-if="btSelected > 1" class="hint warn">
        <PhWarning :size="16" weight="fill" />
        <div><b>{{ btSelected }} Bluetooth outputs are selected.</b> While connected they share one Bluetooth radio, so expect dropouts, and they can drift out of step with each other.</div>
      </div>
      <div v-if="showDelayHint" class="hint">
        <PhInfo :size="16" weight="fill" />
        <div><b>Bluetooth speakers play a little late.</b> To keep the hardware sinks in step with a Bluetooth output, give them a <b>Delay</b>.</div>
      </div>
      <template v-for="s in rows" :key="s.name">
      <div class="out" :class="isOn(s) && !s.gone ? 'on' : 'off'">
        <div class="out-head">
          <div class="tile">
            <PhBroadcast v-if="isSnap(s)" :size="19" weight="fill" />
            <PhBluetooth v-else-if="s.gone" :size="19" weight="fill" />
            <PhBluetoothConnected v-else-if="s.bluetooth" :size="19" weight="fill" />
            <PhSpeakerHifi v-else :size="19" weight="fill" />
          </div>
          <div class="meta">
            <div class="name">{{ s.gone ? btDevice(s)?.name ?? s.description : s.description }}</div>
            <div class="kind">{{ kindOf(s) }}</div>
          </div>
          <ToggleSwitch :on="isOn(s)" :label="`${s.description} output`" @toggle="toggle(s)" />
        </div>

        <div v-if="isSnap(s) && isOn(s)" class="sub">
          <label class="flabel" :for="fieldId(s.name)">Stream name</label>
          <input :id="fieldId(s.name)" class="field stream" v-model="c.streamName" />
        </div>
        <div v-else-if="!isSnap(s) && !s.gone && isOn(s)" class="sub">
          <label class="flabel" :for="fieldId(s.name)">Delay (ms)</label>
          <input
            :id="fieldId(s.name)"
            class="field delay"
            type="number"
            min="0"
            :max="MAX_DELAY_MS"
            :value="delayOf(s.name)"
            @input="setDelay(s.name, ($event.target as HTMLInputElement).value)"
          />
        </div>
      </div>

      <div v-if="isSnap(s)" class="out" :class="ice.enabled ? 'on' : 'off'">
        <div class="out-head">
          <div class="tile"><PhRadio :size="19" weight="fill" /></div>
          <div class="meta">
            <div class="name">Icecast</div>
            <div class="kind">Icecast stream · external server</div>
          </div>
          <span v-if="icePill" class="pill" :class="icePill.cls">{{ icePill.text }}</span>
          <ToggleSwitch :on="ice.enabled" label="Icecast output" @toggle="ice.enabled = !ice.enabled" />
        </div>

        <div v-if="ice.enabled" class="sub ice">
          <div v-if="iceError" class="ice-err" role="alert">{{ iceError }}</div>

          <div class="group-title first"><PhPlugsConnected :size="15" weight="fill" />Server</div>
          <div class="ice-grid">
            <div>
              <label class="flabel" :for="fieldId('ice-host')">Server host</label>
              <input :id="fieldId('ice-host')" class="field" placeholder="icecast.example.lan" v-model.trim="ice.host" />
            </div>
            <div>
              <label class="flabel" :for="fieldId('ice-port')">Port</label>
              <input :id="fieldId('ice-port')" class="field" type="number" min="1" max="65535" v-model="icePort" />
            </div>
            <div>
              <label class="flabel" :for="fieldId('ice-mount')">Mount point</label>
              <input :id="fieldId('ice-mount')" class="field mono" placeholder="/soloist" v-model.trim="ice.mount" />
            </div>
            <label class="check"><input type="checkbox" v-model="ice.tls" /> TLS</label>
            <div>
              <label class="flabel" :for="fieldId('ice-user')">Source username</label>
              <input :id="fieldId('ice-user')" class="field" placeholder="source" v-model.trim="ice.username" />
            </div>
            <div></div>
            <div class="full">
              <SecretRow
                label="Source password" section="audio.icecast" field-key="password" revealable
                :is-set="secretSet['audio.icecast.password']" v-model="ice.password"
              />
            </div>
          </div>

          <div class="group">
            <div class="group-title"><PhWaveform :size="15" weight="fill" />Encoding</div>
            <div class="ice-grid2">
              <div>
                <label class="flabel" :for="fieldId('ice-format')">Format</label>
                <select :id="fieldId('ice-format')" class="field" v-model="ice.format">
                  <option v-for="f in FORMATS" :key="f.v" :value="f.v">{{ f.label }}</option>
                </select>
              </div>
              <div>
                <label class="flabel" :for="fieldId('ice-bitrate')">Bitrate</label>
                <select :id="fieldId('ice-bitrate')" class="field" v-model.number="ice.bitrate">
                  <option v-for="b in BITRATES" :key="b" :value="b">{{ b }} kbps</option>
                </select>
              </div>
            </div>
            <div class="dev-hint">Encoded from Soloist's 48 kHz stereo stream. Higher bitrates cost the server more upload bandwidth per listener.</div>
          </div>

          <div class="group">
            <div class="group-title"><PhIdentificationCard :size="15" weight="fill" />Stream details</div>
            <div class="ice-grid2">
              <div>
                <label class="flabel" :for="fieldId('ice-name')">Name</label>
                <input :id="fieldId('ice-name')" class="field" placeholder="Soloist" v-model="ice.name" />
              </div>
              <div>
                <label class="flabel" :for="fieldId('ice-genre')">Genre</label>
                <input :id="fieldId('ice-genre')" class="field" placeholder="Various" v-model="ice.genre" />
              </div>
              <div class="full">
                <label class="flabel" :for="fieldId('ice-desc')">Description</label>
                <input :id="fieldId('ice-desc')" class="field" placeholder="What's playing at the party" v-model="ice.description" />
              </div>
            </div>
            <div class="inline">
              <div>
                <div class="inline-title">Send track titles</div>
                <div class="inline-sub">{{ isOgg ? "Icecast won't take title updates for Ogg streams. Use MP3 or AAC to show the track." : "Set the stream's title to the current track on every track change." }}</div>
              </div>
              <ToggleSwitch :on="ice.sendTitles" label="Send track titles" @toggle="ice.sendTitles = !ice.sendTitles" />
            </div>
            <div class="inline">
              <div>
                <div class="inline-title">List in public directory</div>
                <div class="inline-sub">Ask the server to list the stream in its public (YP) directory.</div>
              </div>
              <ToggleSwitch :on="ice.public" label="List in public directory" @toggle="ice.public = !ice.public" />
            </div>
          </div>

          <div v-if="iceUrl" class="group">
            <label class="flabel" :for="fieldId('ice-url')">Listen URL</label>
            <div class="urlrow">
              <input :id="fieldId('ice-url')" class="field ro mono" readonly :value="iceUrl" @focus="($event.target as HTMLInputElement).select()" />
              <button type="button" class="btn sm" @click="copyIceUrl">
                <PhCheck v-if="copied" :size="14" weight="fill" /><PhCopy v-else :size="14" weight="fill" />{{ copied ? "Copied" : "Copy" }}
              </button>
            </div>
          </div>
        </div>
      </div>
      </template>
    </div>

    <p v-else-if="loaded && sinksLoaded" class="empty">No PipeWire sinks reported. Is the audio path up?</p>
    <LoadingState v-else />
  </SectionCard>
  <BluetoothSection placement="docker" />
  </div>
</template>

<style scoped>
.stamp { font-size: 12px; color: var(--faint); white-space: nowrap; }
.list { display: flex; flex-direction: column; gap: 10px; }

.hint { display: flex; gap: 10px; align-items: flex-start; font-size: 12.5px; line-height: 1.5; border-radius: 10px; padding: 10px 12px; }
.hint svg { flex: 0 0 auto; margin-top: 1px; }
.hint { background: var(--sub); border: 1px solid var(--line); color: var(--dim); }
.hint b { color: var(--txt); font-weight: 600; }
.hint.warn { background: var(--warn-s); border-color: transparent; color: var(--warn); }
.hint.warn b { color: var(--warn); }

.out { border: 1px solid var(--line); border-radius: 12px; background: var(--sub); overflow: hidden; }
.out.on { border-color: var(--ind); background: var(--ind-s); }

.out-head { display: flex; align-items: center; gap: 14px; padding: 12px 14px; }
.tile {
  width: 38px; height: 38px; border-radius: 9px; flex: 0 0 auto;
  display: flex; align-items: center; justify-content: center;
  background: var(--line); color: var(--faint);
}
.out.on .tile { background: var(--ind); color: var(--on-ind); }

.meta { flex: 1; min-width: 0; }
.name { font-size: 14px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: var(--dim); }
.out.on .name { color: var(--txt); }
.kind { font-size: 11px; font-weight: 600; letter-spacing: .06em; text-transform: uppercase; color: var(--faint); margin-top: 2px; }

.sub { padding: 12px 14px; border-top: 1px solid var(--line); }
.stream { max-width: 360px; width: 100%; }
.delay { width: 160px; max-width: 100%; }

.pill.ok { background: var(--ok-s); color: var(--ok); }
.pill.warn { background: var(--warn-s); color: var(--warn); }
.pill.bad { background: var(--bad-s); color: var(--bad); }
.pill::before { content: ""; width: 8px; height: 8px; border-radius: 50%; background: currentColor; }
.out.on .sub.ice { border-top-color: color-mix(in srgb, var(--ind), transparent 78%); }
.ice-err { font-size: 12px; color: var(--bad); margin: 0 0 12px; overflow-wrap: anywhere; }
.group { margin-top: 16px; }
.group-title { font-size: 12px; font-weight: 600; color: var(--txt); margin: 16px 0 10px; display: flex; align-items: center; gap: 7px; }
.group-title.first { margin-top: 0; }
.group > .group-title { margin-top: 0; }
.group-title svg { color: var(--faint); }
.ice-grid { display: grid; grid-template-columns: 1fr 120px; gap: 14px 16px; }
.ice-grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 14px 16px; }
.full { grid-column: 1 / -1; }
.ice .field { width: 100%; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; }
.check { display: flex; gap: 8px; align-items: center; align-self: end; padding-bottom: 10px; font-size: 13px; font-weight: 600; }
.dev-hint { font-size: 11.5px; color: var(--faint); margin-top: 5px; }
.inline { display: flex; align-items: center; justify-content: space-between; gap: 16px; margin-top: 14px; }
.inline + .inline { margin-top: 12px; }
.inline-title { font-size: 13px; font-weight: 600; }
.inline-sub { font-size: 12px; color: var(--dim); margin-top: 2px; }
.urlrow { display: flex; gap: 8px; }
.urlrow .field { flex: 1; min-width: 0; }
.btn.sm { padding: 6px 10px; font-size: 12px; }
@media (max-width: 600px) { .ice-grid, .ice-grid2 { grid-template-columns: 1fr; } }

.empty { font-size: 13px; color: var(--faint); padding: 20px 0; text-align: center; }
</style>
