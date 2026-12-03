<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import qrcode from "qrcode-generator";
import { PhBroadcast, PhCopy, PhCheck, PhRadio } from "@phosphor-icons/vue";
import type { IcecastStatus } from "../../../wire-contract";
import { useConfig } from "../../composables/useConfig";
import SectionCard from "../../components/SectionCard.vue";
import LoadingState from "../../components/LoadingState.vue";
import ToggleSwitch from "../../components/ToggleSwitch.vue";
import TextField from "../../components/TextField.vue";
import AccentPicker from "../../components/AccentPicker.vue";
import { listenUrl, isLoopbackHost } from "../../lib/listenUrl";

const { config, loaded, summary } = useConfig();
const c = config as any;

const listenerOn = computed(() => summary.listener === true);

const ice = computed(() => c.audio.icecast);
const iceWhere = computed(() => ice.value.listenUrl?.trim() || (ice.value.host ? `${ice.value.host}${ice.value.mount || "/soloist"}` : "your Icecast server"));
const iceDefaultUrl = computed(() => {
  const i = ice.value;
  if (!i.host) return "the Icecast server's address";
  const host = i.host.includes(":") && !i.host.startsWith("[") ? `[${i.host}]` : i.host;
  return `${i.tls ? "https" : "http"}://${host}${i.port === (i.tls ? 443 : 80) ? "" : `:${i.port}`}${i.mount || "/soloist"}`;
});
const iceStatus = ref<IcecastStatus | null>(null);
let timer: number | undefined;
async function refreshIce() {
  try {
    const r = await fetch("/api/icecast", { credentials: "same-origin" });
    if (r.ok) iceStatus.value = await r.json();
  } catch { /* keep last known status */ }
}
onMounted(() => { void refreshIce(); timer = window.setInterval(refreshIce, 5000); });
onBeforeUnmount(() => clearInterval(timer));
const lagText = computed(() => {
  const ms = iceStatus.value?.lagMs;
  return ms == null ? null : `Measured · ${(ms / 1000).toFixed(1)} s`;
});
function pickSource(v: "snapcast" | "icecast") {
  if (v === "icecast" && !ice.value.enabled) return;
  c.listenerSource = v;
}
const publicListenUrl = listenUrl(window.location.origin);
const loopback = isLoopbackHost(window.location.hostname);
const copied = ref(false);
const linkInput = ref<HTMLInputElement>();
async function copyLink() {
  try { await navigator.clipboard.writeText(publicListenUrl); } catch { linkInput.value?.select(); return; }
  copied.value = true;
  setTimeout(() => { copied.value = false; }, 1500);
}
const qrSvg = computed(() => {
  const qr = qrcode(0, "M");
  qr.addData(publicListenUrl);
  qr.make();
  return qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
});
</script>

<template>
  <LoadingState v-if="!loaded" />
  <SectionCard v-else title="Listener" subtitle="The public listen-along page anyone on your network can open at /listen.">
    <div class="frow">
      <div class="ftext">
        <div class="ftitle">Public listener page</div>
        <div class="fhelp">Serve <code>/listen</code> so people on your network can tune in and sing along. No sign-in needed. Turning it on or off needs a Snapcast restart.</div>
      </div>
      <ToggleSwitch :on="c.listener" label="Public listener page" @toggle="c.listener = !c.listener" />
    </div>

    <div class="block">
      <div class="flabel" id="listener-source-label">Audio source</div>
      <div class="srcs" role="radiogroup" aria-labelledby="listener-source-label">
        <button type="button" class="src" :class="{ on: c.listenerSource === 'snapcast' }" role="radio" :aria-checked="c.listenerSource === 'snapcast'" @click="pickSource('snapcast')">
          <span class="src-tile"><PhBroadcast :size="17" weight="fill" /></span>
          <span><span class="src-name">Snapcast</span><span class="src-sub">In step with the room. Best on the local network.</span></span>
        </button>
        <button
          type="button" class="src" :class="{ on: c.listenerSource === 'icecast', dis: !ice.enabled }" role="radio"
          :aria-checked="c.listenerSource === 'icecast'" :aria-disabled="!ice.enabled" @click="pickSource('icecast')"
        >
          <span class="src-tile"><PhRadio :size="17" weight="fill" /></span>
          <span><span class="src-name">Icecast</span><span class="src-sub">Plays from {{ iceWhere }}. Works anywhere, a few seconds behind.</span></span>
        </button>
      </div>
      <div v-if="!ice.enabled" class="hint warn">Turn on the Icecast output in Audio Outputs first.</div>
      <div v-else-if="c.listenerSource === 'snapcast'" class="hint">Listeners stream over the bundled Snapcast server, in step with every speaker.</div>
      <div v-else class="lag">
        <div class="lagrow">
          <span class="flabel lagl">Stream lag</span>
          <span v-if="lagText" class="pill ok">{{ lagText }}</span>
          <span v-else class="pill idle">Not measured yet</span>
        </div>
        <div class="hint">Encore measures how far behind live a new listener starts and delays the lyrics by that much, plus each guest's own buffering. Guests can fine-tune it on the page.</div>
      </div>
      <div v-if="ice.enabled && c.listenerSource === 'icecast'" class="lag">
        <TextField label="Stream URL" :placeholder="iceDefaultUrl" v-model="ice.listenUrl" />
        <div class="hint">Where guests play the stream from, if it isn't the server Encore sends to (for example behind a reverse proxy). Leave blank to use {{ iceDefaultUrl }}.</div>
      </div>
    </div>

    <div class="block">
      <TextField label="Display name" placeholder="Encore" v-model="c.listenerDisplayName" />
      <div class="hint">Shown as the title on the listener page. Leave blank to show “Encore”.</div>
    </div>

    <div class="block">
      <div class="flabel">Accent colour</div>
      <AccentPicker v-model="c.listenerAccent" />
      <div class="hint">Recolours the listener page for everyone. Text contrast adjusts automatically.</div>
    </div>

    <div class="block">
      <div class="flabel">Listener link</div>
      <div class="linkrow">
        <input ref="linkInput" class="field ro" :value="publicListenUrl" readonly aria-label="Listener link" @focus="($event.target as HTMLInputElement).select()" />
        <button type="button" class="btn" @click="copyLink">
          <PhCheck v-if="copied" :size="15" weight="fill" /><PhCopy v-else :size="15" weight="fill" />{{ copied ? "Copied" : "Copy" }}
        </button>
      </div>
      <div class="hint">Share this link, or show the QR on the screen.</div>
      <div v-if="listenerOn" class="qr" role="img" aria-label="QR code for the listener link" v-html="qrSvg"></div>
      <div v-if="loopback" class="hint warn">This address only works on this machine. Open Settings via the server's network address to share a working link.</div>
    </div>
  </SectionCard>
</template>

<style scoped>
.frow { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding-bottom: 14px; }
.ftext { max-width: 60ch; }
.ftitle { font-size: 14px; font-weight: 600; }
.fhelp { font-size: 12.5px; color: var(--dim); margin-top: 3px; }
.block { padding: 16px 0 4px; border-top: 1px solid var(--line); }
.block + .block { margin-top: 12px; }
.hint { font-size: 12px; color: var(--faint); margin-top: 6px; }
.hint.warn { color: var(--warn); }
.srcs { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
.src { display: flex; gap: 12px; align-items: flex-start; padding: 12px 14px; border: 1px solid var(--line2); border-radius: 12px; background: var(--sub); cursor: pointer; text-align: left; font: inherit; color: inherit; }
.src:focus-visible { outline: 2px solid var(--ind); outline-offset: 2px; }
.src.on { border-color: var(--ind); background: var(--ind-s); box-shadow: 0 0 0 1px var(--ind) inset; }
.src.dis { opacity: .55; cursor: default; }
.src-tile { width: 34px; height: 34px; border-radius: 9px; flex: 0 0 auto; display: grid; place-items: center; background: var(--line); color: var(--faint); }
.src.on .src-tile { background: var(--ind); color: var(--on-ind); }
.src-name { display: block; font-size: 14px; font-weight: 600; }
.src-sub { display: block; font-size: 12px; color: var(--dim); margin-top: 2px; line-height: 1.4; }
.lag { margin-top: 12px; }
.lagrow { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.lagl { margin: 0; }
.pill.ok { background: var(--ok-s); color: var(--ok); }
.pill.idle { background: var(--line); color: var(--dim); }
.pill::before { content: ""; width: 8px; height: 8px; border-radius: 50%; background: currentColor; }
@media (max-width: 600px) { .srcs { grid-template-columns: 1fr; } }
.linkrow { display: flex; gap: 8px; align-items: center; }
.linkrow .field { flex: 1; min-width: 0; }
.qr { width: 120px; height: 120px; margin-top: 12px; background: #fff; border-radius: 10px; overflow: hidden; }
.qr :deep(svg) { width: 100%; height: 100%; display: block; }
</style>
