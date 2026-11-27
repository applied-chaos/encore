<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import {
  PhArrowUpRight, PhBluetooth, PhBluetoothConnected, PhBluetoothSlash, PhInfo, PhSpeakerHifi, PhTrash, PhWarning, PhXCircle,
} from "@phosphor-icons/vue";
import { useAppControl } from "../composables/useAppControl";

const TROUBLESHOOTING_URL = "https://github.com/applied-chaos/encore/blob/develop/docs/adr/0033-bluetooth-via-host-bluez-over-system-bus.md";

const props = defineProps<{ placement: "docker" | "standalone"; outputDevice?: string }>();

interface BtDevice { address: string; name: string; connected: boolean; selected?: boolean; status?: "connected" | "disconnected" | "no-sink" }
interface FoundDevice extends BtDevice { paired: boolean }
interface ScanState { scanning: boolean; endsAt: number | null; devices: FoundDevice[] }
type Action = "pair" | "connect" | "disconnect" | "forget";

const available = ref(false);
const devices = ref<BtDevice[]>([]);
const loaded = ref(false);

const scan = ref<ScanState | null>(null);
const now = ref(Date.now());
const pairing = ref<BtDevice | null>(null);
const busyAddress = ref<string | null>(null);
const failure = ref<{ title: string; message: string; retry?: BtDevice } | null>(null);
const forgetTarget = ref<BtDevice | null>(null);
const forgetDlg = ref<HTMLDialogElement | null>(null);
let timer: ReturnType<typeof setInterval> | undefined;

const { bluetoothPrompt, answerBluetoothPrompt } = useAppControl();
const promptDlg = ref<HTMLDialogElement | null>(null);
const promptInput = ref<HTMLInputElement | null>(null);
const promptText = ref("");
const promptNow = ref(Date.now());
let promptTimer: ReturnType<typeof setInterval> | undefined;

function stopPromptTimer() {
  if (promptTimer) clearInterval(promptTimer);
  promptTimer = undefined;
}

watch(() => bluetoothPrompt.value?.id, async (id) => {
  stopPromptTimer();
  promptText.value = "";
  if (!id) {
    promptDlg.value?.close();
    return;
  }
  promptNow.value = Date.now();
  promptTimer = setInterval(() => { promptNow.value = Date.now(); }, 1000);
  await nextTick();
  if (!promptDlg.value?.open) promptDlg.value?.showModal();
  promptInput.value?.focus();
});

const promptSeconds = computed(() => Math.max(0, Math.ceil(((bluetoothPrompt.value?.deadline ?? promptNow.value) - promptNow.value) / 1000)));
const promptValid = computed(() => {
  const k = bluetoothPrompt.value?.kind;
  if (k === "passkey") return /^\d{6}$/.test(promptText.value);
  return promptText.value.length > 0;
});
const passkeyShown = computed(() => (bluetoothPrompt.value?.passkey ?? "").replace(/^(\d{3})(\d{3})$/, "$1 $2"));

function onPromptInput() {
  if (bluetoothPrompt.value?.kind === "passkey") promptText.value = promptText.value.replace(/\D/g, "").slice(0, 6);
}
function submitPrompt() {
  if (bluetoothPrompt.value?.kind === "confirm") answerBluetoothPrompt(true);
  else if (promptValid.value) answerBluetoothPrompt(promptText.value);
}
function cancelPrompt(ev?: Event) {
  ev?.preventDefault();
  answerBluetoothPrompt(bluetoothPrompt.value?.kind === "confirm" ? false : null);
}

async function refresh() {
  try {
    const res = await fetch("/api/bluetooth", { credentials: "same-origin" });
    const data = res.ok ? await res.json() : null;
    available.value = data?.available === true;
    devices.value = data?.devices ?? [];
  } catch {
    available.value = false;
  }
}

async function post(path: string, body?: object): Promise<{ ok: boolean; error?: string; cancelled?: boolean }> {
  try {
    const res = await fetch(path, {
      method: "POST", credentials: "same-origin",
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => null);
    if (res.ok) return { ok: true, ...data };
    return { ok: false, error: data?.error ?? `Request failed (${res.status})`, cancelled: data?.cancelled === true };
  } catch {
    return { ok: false, error: "Couldn't reach Encore." };
  }
}

async function poll() {
  now.value = Date.now();
  try {
    const res = await fetch("/api/bluetooth/scan", { credentials: "same-origin" });
    if (!res.ok) return;
    scan.value = await res.json();
  } catch {
    return;
  }
  if (scan.value?.scanning || scan.value?.devices.length) scanned.value = true;
  if (!scan.value?.scanning) stopTimer();
}

function stopTimer() {
  if (timer) clearInterval(timer);
  timer = undefined;
}

async function startScan() {
  failure.value = null;
  scanned.value = true;
  const res = await post("/api/bluetooth/scan");
  if (!res.ok) {
    failure.value = { title: "Scan failed.", message: res.error ?? "" };
    return;
  }
  await poll();
  stopTimer();
  timer = setInterval(poll, 1000);
}

onMounted(async () => {
  await refresh();
  loaded.value = true;
  if (!available.value) return;
  await poll();
  if (scan.value?.scanning) timer = setInterval(poll, 1000);
});
onBeforeUnmount(() => { stopTimer(); stopPromptTimer(); });

const scanned = ref(false);
const scanning = computed(() => scan.value?.scanning === true);
const secondsLeft = computed(() => Math.max(0, Math.ceil(((scan.value?.endsAt ?? now.value) - now.value) / 1000)));
const found = computed(() => (scan.value?.devices ?? []).filter((d) => !d.paired));
const busy = computed(() => pairing.value !== null);

async function run(action: Action, d: BtDevice) {
  failure.value = null;
  busyAddress.value = d.address;
  if (action === "pair") pairing.value = d;
  const res = await post(`/api/bluetooth/${action}`, { address: d.address });
  pairing.value = null;
  busyAddress.value = null;
  if (!res.ok && !res.cancelled) {
    const title = action === "pair" ? `Bluetooth Pairing with ${d.name} failed.` : `Couldn't ${action} ${d.name}.`;
    failure.value = { title, message: res.error ?? "", retry: action === "pair" ? d : undefined };
  }
  await Promise.all([refresh(), action === "pair" ? poll() : undefined]);
}

function cancelPair() {
  void post("/api/bluetooth/cancel-pairing", {});
}

function askForget(d: BtDevice) {
  forgetTarget.value = d;
  forgetDlg.value?.showModal();
}
function confirmForget() {
  const d = forgetTarget.value;
  forgetDlg.value?.close();
  if (d) void run("forget", d);
}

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
        <div class="sect-action">
          <span v-if="scanning" class="busy"><span class="spin"></span>Scanning… {{ secondsLeft }} s</span>
          <button v-else type="button" class="btn" :disabled="busy" @click="startScan"><PhBluetooth :size="16" weight="fill" />{{ scanned ? "Scan again" : "Scan for speakers" }}</button>
        </div>
      </header>
      <div v-else class="dev-label">
        <span class="flabel">Bluetooth speakers</span>
        <span v-if="scanning" class="busy"><span class="spin"></span>Scanning… {{ secondsLeft }} s</span>
        <button v-else type="button" class="linkbtn" :disabled="busy" @click="startScan">{{ scanned ? "Scan again" : "Scan for speakers" }}</button>
      </div>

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
            <div class="acts">
              <span v-if="isOutput(d)" class="pill set">Output device</span>
              <button type="button" class="btn" :disabled="busyAddress !== null && !busy" @click="run(d.connected ? 'disconnect' : 'connect', d)">{{ d.connected ? "Disconnect" : "Connect" }}</button>
              <button type="button" class="btn iconbtn" :aria-label="`Forget ${d.name}`" title="Forget" :disabled="busyAddress !== null && !busy" @click="askForget(d)"><PhTrash :size="16" weight="fill" /></button>
            </div>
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
      <p v-else class="empty">No Bluetooth Devices yet. Scan to find a speaker nearby.</p>

      <div v-if="failure" class="hint bad" role="alert">
        <PhXCircle :size="16" weight="fill" />
        <div class="grow"><b>{{ failure.title }}</b> {{ failure.message }}</div>
        <button v-if="failure.retry" type="button" class="btn" :disabled="busy" @click="run('pair', failure.retry)">Try again</button>
      </div>

      <div v-if="scanned" class="group">
        <div class="group-head">
          <span class="lbl">Found nearby</span>
          <span v-if="!scanning" class="stamp">Scan finished</span>
        </div>
        <div v-if="found.length" class="list">
          <div v-for="d in found" :key="d.address" class="out dev">
            <div class="out-head">
              <div class="tile"><PhSpeakerHifi :size="19" weight="fill" /></div>
              <div class="meta">
                <div class="name live">{{ d.name }}</div>
                <div class="mac">{{ d.address }}</div>
              </div>
              <div class="acts">
                <span v-if="pairing?.address === d.address" class="busy"><span class="spin"></span>Bluetooth Pairing…</span>
                <button v-if="pairing?.address === d.address" type="button" class="btn" @click="cancelPair">Cancel</button>
                <button v-else type="button" class="btn" :disabled="busy || busyAddress !== null" @click="run('pair', d)">Pair speaker</button>
              </div>
            </div>
            <div v-if="pairing?.address === d.address" class="hint inrow">
              <PhInfo :size="16" weight="fill" />
              <div>Put the speaker in Bluetooth pairing mode if it isn't already. Encore will ask here if it needs a PIN or a confirmation.</div>
            </div>
          </div>
        </div>
        <p v-else-if="!scanning" class="empty-search">No speakers found. Put the speaker in Bluetooth pairing mode and scan again.</p>
      </div>
    </component>

    <dialog ref="forgetDlg" class="confirm" aria-labelledby="bt-forget-title">
      <h2 id="bt-forget-title" class="confirm-title">Forget {{ forgetTarget?.name }}?</h2>
      <p class="confirm-body">The host will remove its Bluetooth Pairing. To use the speaker again, scan for it and start a new Bluetooth Pairing.</p>
      <div class="confirm-actions">
        <button type="button" class="btn" @click="forgetDlg?.close()">Cancel</button>
        <button type="button" class="btn pri-warn" @click="confirmForget">Forget</button>
      </div>
    </dialog>

    <dialog ref="promptDlg" class="confirm" aria-labelledby="bt-prompt-title" @cancel="cancelPrompt">
      <template v-if="bluetoothPrompt">
        <h2 id="bt-prompt-title" class="confirm-title">Bluetooth Pairing: {{ bluetoothPrompt.name }}</h2>
        <p class="confirm-body">{{ bluetoothPrompt.kind === "pin"
          ? "The speaker is asking for a PIN. It's usually in the speaker's manual."
          : bluetoothPrompt.kind === "passkey"
            ? "The speaker is asking for a 6-digit passkey. It's usually in the speaker's manual or on its display."
            : "Does the speaker show this passkey?" }}</p>
        <div v-if="bluetoothPrompt.kind === 'confirm'" class="passkey">{{ passkeyShown }}</div>
        <form v-else @submit.prevent="submitPrompt">
          <label class="flabel" for="bt-prompt-input">{{ bluetoothPrompt.kind === "pin" ? "PIN" : "Passkey" }}</label>
          <input id="bt-prompt-input" ref="promptInput" v-model="promptText" class="field pinfield" autocomplete="off"
            :maxlength="bluetoothPrompt.kind === 'pin' ? 16 : 6"
            :inputmode="bluetoothPrompt.kind === 'passkey' ? 'numeric' : undefined"
            :placeholder="bluetoothPrompt.kind === 'passkey' ? '000000' : undefined" @input="onPromptInput" />
        </form>
        <div class="confirm-actions">
          <span class="stamp">Cancels in {{ promptSeconds }} s</span>
          <button type="button" class="btn" @click="cancelPrompt()">{{ bluetoothPrompt.kind === "confirm" ? "No, cancel" : "Cancel" }}</button>
          <button type="button" class="btn pri" :disabled="bluetoothPrompt.kind !== 'confirm' && !promptValid" @click="submitPrompt">{{ bluetoothPrompt.kind === "confirm" ? "Yes, it matches" : "Continue" }}</button>
        </div>
      </template>
    </dialog>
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

.sect-action { flex: 0 0 auto; display: flex; align-items: center; gap: 12px; }
.acts { display: flex; align-items: center; gap: 8px; flex: 0 0 auto; }
.iconbtn { width: 36px; height: 36px; padding: 0; justify-content: center; color: var(--dim); }
.iconbtn:hover { color: var(--bad); border-color: var(--bad); }
.group { margin-top: 20px; }
.group-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
.stamp { font-size: 12px; color: var(--faint); white-space: nowrap; }
.spin { width: 14px; height: 14px; border-radius: 50%; border: 2px solid var(--line2); border-top-color: var(--ind); animation: ls-spin .7s linear infinite; flex: 0 0 auto; }
@keyframes ls-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .spin { animation-duration: 1.6s; } }
.busy { display: inline-flex; align-items: center; gap: 8px; font-size: 13px; font-weight: 600; color: var(--link); white-space: nowrap; }
.hint { display: flex; gap: 10px; align-items: flex-start; font-size: 12.5px; line-height: 1.5; color: var(--dim); background: var(--sub); border: 1px solid var(--line); border-radius: 10px; padding: 10px 12px; }
.hint svg { flex: 0 0 auto; margin-top: 1px; color: var(--faint); }
.hint b { color: var(--txt); font-weight: 600; }
.hint.bad { background: var(--bad-s); border-color: transparent; color: var(--bad); align-items: center; margin-top: 12px; }
.hint.bad svg, .hint.bad b { color: var(--bad); }
.hint .grow { flex: 1; }
.inrow { margin: 0 14px 12px; }
.empty-search { font-size: 13px; color: var(--faint); padding: 10px 0; }
.linkbtn { background: none; border: none; padding: 0; cursor: pointer; font-size: 12px; font-weight: 600; color: var(--link); font-family: var(--sans); display: inline-flex; align-items: center; gap: 6px; }
.linkbtn:disabled { color: var(--faint); cursor: default; }
.confirm {
  border: 1px solid var(--line2); border-radius: 16px; background: var(--card); color: var(--txt);
  box-shadow: var(--sh2); padding: 22px; max-width: 380px; width: calc(100% - 40px);
}
.confirm::backdrop { background: rgba(20, 20, 30, .45); }
.confirm-title { font-family: var(--disp); font-size: 16px; font-weight: 700; margin: 0 0 8px; letter-spacing: -.01em; }
.confirm-body { font-size: 13px; color: var(--dim); line-height: 1.5; margin: 0 0 16px; }
.confirm-actions { display: flex; justify-content: flex-end; align-items: center; gap: 8px; }
.confirm-actions .stamp { margin-right: auto; }
.passkey { font-family: var(--disp); font-size: 30px; font-weight: 700; letter-spacing: .06em; font-variant-numeric: tabular-nums; text-align: center;
  background: var(--sub); border: 1px solid var(--line); border-radius: 12px; padding: 14px; margin: 0 0 16px; }
.pinfield { width: 100%; margin-bottom: 16px; font-variant-numeric: tabular-nums; letter-spacing: .08em; box-sizing: border-box; }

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

@media (max-width: 640px) {
  .out-head { flex-wrap: wrap; }
  .dev .acts { width: 100%; justify-content: flex-end; }
  .hint.bad { flex-wrap: wrap; }
  .hint.bad .btn { margin-left: auto; }
}
</style>
