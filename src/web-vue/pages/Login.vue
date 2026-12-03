<script setup lang="ts">
import { onMounted, ref } from "vue";
import AuthShell from "../components/AuthShell.vue";
import { PhHeadphones } from "@phosphor-icons/vue";

const listener = (window as unknown as { __ENCORE_LOGIN__?: { listener?: boolean } }).__ENCORE_LOGIN__?.listener === true;
// Native form POST to /login — the server owns the 302 redirect and sets ?error=1 on a
// bad credential, which we surface as the banner.
const showError = ref(false);

// Reveal after mount, not during the first render: a role=alert present in the initial
// a11y tree is announced by no screen reader — the region must change post-mount to fire.
onMounted(() => {
  showError.value = new URLSearchParams(location.search).has("error");
});
</script>

<template>
  <AuthShell title="Sign in to Encore">
    <form class="card glass" method="POST" action="/login">
      <div v-if="showError" class="err" role="alert">Incorrect username or password.</div>
      <div class="fgroup">
        <label class="lbl" for="username">Username</label>
        <input class="field" id="username" name="username" autocomplete="username" autofocus required :aria-invalid="showError || undefined" />
      </div>
      <div class="fgroup last">
        <label class="lbl" for="password">Password</label>
        <input class="field" id="password" name="password" type="password" autocomplete="current-password" required :aria-invalid="showError || undefined" />
      </div>
      <button class="btn pri wide" type="submit">Sign in</button>
    </form>
    <a v-if="listener" class="listen" href="/listen"><PhHeadphones :size="16" weight="fill" />Listen without signing in</a>
  </AuthShell>
</template>

<style scoped>
.listen { display: flex; align-items: center; justify-content: center; gap: 7px; margin-top: 18px; font-size: 13px; font-weight: 600; color: var(--link); }
.listen:hover { color: var(--ind-h); }
.listen:focus-visible { outline: 2px solid var(--ind); outline-offset: 3px; border-radius: 6px; }
</style>
