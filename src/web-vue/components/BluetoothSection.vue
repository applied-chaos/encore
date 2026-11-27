<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import {
  PhArrowUpRight, PhBluetooth, PhBluetoothConnected, PhBluetoothSlash, PhInfo, PhSpeakerHifi, PhTrash, PhWarning, PhXCircle,
} from "@phosphor-icons/vue";
import { useAppControl } from "../composables/useAppControl";
import { useBluetooth } from "../composables/useBluetooth";
import { bluezSinkMac, type BluetoothDeviceView, type BluetoothPromptKind, type BluetoothState, type ScanState } from "../../wire-contract.ts";

const TROUBLESHOOTING_URL = "https://github.com/applied-chaos/encore/blob/develop/site/audio/outputs.md#bluetooth-speakers";

const STATUS_LABEL: Record<BluetoothState, string> = { connected: "Connected", "no-sink": "No audio sink", disconnected: "Disconnected" };
const STATUS_PILL: Record<BluetoothState, string> = { connected: "ok", "no-sink": "warn", disconnected: "idle" };
const PROMPT_BODY: Record<BluetoothPromptKind, string> = {
  pin: "The speaker is asking for a PIN. It's usually in the speaker's manual.",
  passkey: "The speaker is asking for a 6-digit passkey. It's usually in the speaker's manual or on its display.",
  confirm: "Does the speaker show this passkey?",
};

const props = defineProps<{ placement: "docker" | "standalone"; outputDevice?: string }>();

type BtDevice = Pick<BluetoothDeviceView, "address" | "name" | "connected">;
type Action = "pair" | "connect" | "disconnect" | "forget";

const { view, loaded, refresh } = useBluetooth();
const available = computed(() => view.value.available);
const devices = computed(() => view.value.devices);

const scan = ref<ScanState | null>(null);
// endsAt is the host's clock; the browser's may differ by minutes.
let clockSkew = 0;
const now = ref(Date.now());
const pairing = ref<BtDevice | null>(null);
const busyAddress = ref<string | null>(null);
const failure = ref<{ title: string; message: string; address?: string; retry?: () => void } | null>(null);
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

async function post(path: string, body?: object): Promise<{ ok: boolean; error?: string; cancelled?: boolean }> {
  try {
    const res = await fetch(path, {
      method: "POST", credentials: "same-origin",
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => null);
    if (res.ok) return { ok: true, ...data };
    if (res.status === 401) return { ok: false, error: "Your session has expired. Reload the page and sign in again." };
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
    const serverNow = Date.parse(res.headers.get("date") ?? "");
    if (!Number.isNaN(serverNow)) clockSkew = Date.now() - serverNow;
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
    failure.value = { title: "Scan failed.", message: res.error ?? "", retry: () => void startScan() };
    return;
  }
  await poll();
  stopTimer();
  timer = setInterval(poll, 1000);
}

onMounted(async () => {
  await refresh();
  if (!available.value) return;
  await poll();
  if (scan.value?.scanning) timer = setInterval(poll, 1000);
});
onBeforeUnmount(() => { stopTimer(); stopPromptTimer(); });

const scanned = ref(false);
const scanning = computed(() => scan.value?.scanning === true);
const secondsLeft = computed(() => Math.max(0, Math.ceil(((scan.value?.endsAt ?? now.value) + clockSkew - now.value) / 1000)));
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
    const title = action === "pair" ? `Bluetooth Pairing with ${d.name} failed.` : `Couldn't ${action === "connect" ? "connect to" : action} ${d.name}.`;
    failure.value = { title, message: res.error ?? "", address: d.address, retry: action === "forget" ? undefined : () => void run(action, d) };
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

// A failed Bluetooth Pairing can remove the speaker from both lists; its error then shows under the header.
const failureAt = (address: string) => failure.value?.address === address;
const failureInSection = computed(() => {
  const f = failure.value;
  if (!f) return false;
  return !f.address || ![...devices.value, ...found.value].some((d) => d.address === f.address);
});

const outputMac = computed(() => bluezSinkMac(props.outputDevice ?? ""));
const isOutput = (d: BluetoothDeviceView) => props.placement === "standalone" && d.status === "connected" && d.address.toUpperCase() === outputMac.value;
</script>

<template>
  <template v-if="loaded">
    <component :is="placement === 'docker' ? 'section' : 'div'" v-if="!available" :class="placement === 'docker' ? 'card unavail-card' : ''">
      <div class="unavail"><PhBluetoothSlash :size="17" weight="fill" /><span>Bluetooth isn't available. Encore needs a Bluetooth adapter with BlueZ running on the host{{ placement === "docker" ? ", and the host's /run/dbus mounted into the container" : "" }}.
        <a class="lnk" :href="TROUBLESHOOTING_URL" target="_blank" rel="noopener">Troubleshooting <PhArrowUpRight :size="16" weight="fill" /></a></span></div>
    </component>

    <component :is="placement === 'docker' ? 'section' : 'div'" v-else :class="placement === 'docker' ? 'card sect' : ''">
      <header v-if="placement === 'docker'" class="sect-head">
        <div>
          <div class="sect-title">Bluetooth</div>
          <div class="sect-sub">Bluetooth speakers the host knows. A connected speaker shows up in Audio Outputs.</div>
        </div>
        <div class="sect-action">
          <span v-if="scanning" class="busy" role="status"><span class="spin"></span><span>Scanning…<span v-if="secondsLeft > 0" aria-hidden="true">&nbsp;{{ secondsLeft }} s</span></span></span>
          <button v-else type="button" class="btn" :disabled="busy" @click="startScan"><PhBluetooth :size="16" weight="fill" />{{ scanned ? "Scan again" : "Scan for speakers" }}</button>
        </div>
      </header>
      <div v-else class="dev-label">
        <span class="flabel">Bluetooth speakers</span>
        <span v-if="scanning" class="busy" role="status"><span class="spin"></span><span>Scanning…<span v-if="secondsLeft > 0" aria-hidden="true">&nbsp;{{ secondsLeft }} s</span></span></span>
        <button v-else type="button" class="linkbtn" :disabled="busy" @click="startScan">{{ scanned ? "Scan again" : "Scan for speakers" }}</button>
      </div>

      <div v-if="failureInSection" class="hint bad sect-alert" role="alert">
        <PhXCircle :size="16" weight="fill" />
        <div class="grow"><b>{{ failure!.title }}</b> {{ failure!.message }}</div>
        <button v-if="failure!.retry" type="button" class="btn" :disabled="busy" @click="failure!.retry()">Try again</button>
      </div>

      <div v-if="devices.length" class="list">
        <div v-for="d in devices" :key="d.address" class="out dev">
          <div class="out-head">
            <div class="tile" :class="{ live: d.status !== 'disconnected' }">
              <PhBluetoothConnected v-if="d.status !== 'disconnected'" :size="19" weight="fill" />
              <PhBluetooth v-else :size="19" weight="fill" />
            </div>
            <div class="meta">
              <div class="name" :class="{ live: d.status !== 'disconnected' }" :title="d.name">{{ d.name }}</div>
              <div class="mac">{{ d.address }}</div>
            </div>
            <span class="pill" :class="STATUS_PILL[d.status]">{{ STATUS_LABEL[d.status] }}</span>
            <div class="acts">
              <span v-if="isOutput(d)" class="pill set">Output device</span>
              <button type="button" class="btn" :disabled="busyAddress !== null && !busy" @click="run(d.connected ? 'disconnect' : 'connect', d)">{{ d.connected ? "Disconnect" : "Connect" }}</button>
              <button type="button" class="btn iconbtn" :aria-label="`Forget ${d.name}`" title="Forget" :disabled="busyAddress !== null && !busy" @click="askForget(d)"><PhTrash :size="16" weight="fill" /></button>
            </div>
          </div>
          <div v-if="d.status === 'no-sink'" class="hint warn inrow">
            <PhWarning :size="16" weight="fill" />
            <div class="grow"><b>Connected, but no audio sink appeared.</b> {{ placement === "docker"
              ? "The host is probably running a Bluetooth-enabled PipeWire or PulseAudio, which takes the speaker away from Encore. Turn off Bluetooth audio on the host, then reconnect."
              : "PipeWire on the host didn't create a sink for this speaker. Check that PipeWire's Bluetooth support is installed, then reconnect." }}
              <a class="lnk" :href="TROUBLESHOOTING_URL" target="_blank" rel="noopener">Troubleshooting <PhArrowUpRight :size="16" weight="fill" /></a></div>
          </div>
          <div v-if="failureAt(d.address)" class="hint bad inrow" role="alert">
            <PhXCircle :size="16" weight="fill" />
            <div class="grow"><b>{{ failure!.title }}</b> {{ failure!.message }}</div>
            <button v-if="failure!.retry" type="button" class="btn" :disabled="busyAddress !== null" @click="failure!.retry()">Try again</button>
          </div>
        </div>
      </div>
      <p v-else-if="!scanned" class="empty"><b>No speakers paired yet.</b> Put your speaker in Bluetooth pairing mode, usually by holding its Bluetooth button until the light flashes, then scan.</p>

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
                <div class="name live" :title="d.name">{{ d.name }}</div>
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
              <div>Keep the speaker in Bluetooth pairing mode. Encore will ask here if it needs a PIN or a confirmation.</div>
            </div>
            <div v-else-if="failureAt(d.address)" class="hint bad inrow" role="alert">
              <PhXCircle :size="16" weight="fill" />
              <div class="grow"><b>{{ failure!.title }}</b> {{ failure!.message }}</div>
              <button v-if="failure!.retry" type="button" class="btn" :disabled="busy || busyAddress !== null" @click="failure!.retry()">Try again</button>
            </div>
          </div>
        </div>
        <p v-else-if="scanning" class="empty-search">Looking for speakers in Bluetooth pairing mode…</p>
        <p v-else class="empty-search">No speakers found. Only speakers in Bluetooth pairing mode show up: put yours in pairing mode, then scan again.</p>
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
        <p class="confirm-body">{{ PROMPT_BODY[bluetoothPrompt.kind] }}</p>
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
.hint a { font-weight: 600; white-space: nowrap; }
.hint .grow { flex: 1; }
.hint.bad { background: var(--bad-s); border-color: transparent; color: var(--bad); align-items: center; }
.sect-alert { margin-bottom: 12px; }
.hint.bad svg, .hint.bad b { color: var(--bad); }
.hint.warn { background: var(--warn-s); color: var(--warn); }
.hint.warn b, .hint.warn svg { color: var(--warn); }
.lnk { display: inline-flex; align-items: center; gap: 3px; }
.inrow { margin: 0 14px 12px; }
.empty-search { font-size: 13px; line-height: 1.5; color: var(--dim); padding: 4px 0; margin: 0; }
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

.empty { font-size: 13px; line-height: 1.5; color: var(--dim); padding: 4px 0; margin: 0; }
.empty b { color: var(--txt); font-weight: 600; }
.unavail { display: flex; align-items: flex-start; gap: 10px; font-size: 13px; line-height: 1.5; color: var(--dim); }
.unavail svg { flex: 0 0 auto; color: var(--faint); margin-top: 1px; }
.unavail a { font-weight: 600; white-space: nowrap; }
.unavail-card { padding: 14px 18px; margin-bottom: 18px; }

@media (max-width: 640px) {
  .out-head { flex-wrap: wrap; row-gap: 10px; }
  .dev .meta { flex-basis: calc(100% - 52px); }
  .dev .name { white-space: normal; overflow-wrap: anywhere; }
  .dev .out-head > .pill { margin-left: 52px; }
  .dev .acts { margin-left: auto; }
  .hint.bad { flex-wrap: wrap; }
  .hint.bad .grow { flex-basis: calc(100% - 26px); }
  .hint.bad .btn { margin-left: auto; }
}
</style>
