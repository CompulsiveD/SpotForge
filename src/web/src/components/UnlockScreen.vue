<script setup lang="ts">
import { ref } from 'vue'
import { useSession } from '../composables/useSession'
import ElapsedTime from './ElapsedTime.vue'

const { auth, unlock, bootError } = useSession()
const pin = ref('')
const busy = ref(false)
const error = ref('')
const startedAt = ref<number | null>(null)

function reload() {
  window.location.reload()
}

async function submit() {
  if (!pin.value || busy.value) return
  busy.value = true
  startedAt.value = Date.now()
  error.value = ''
  try {
    await unlock(pin.value.trim())
    pin.value = ''
  } catch (e) {
    const status = (e as { status?: number }).status
    error.value =
      status === 429
        ? 'Too many attempts. Please wait a minute and try again.'
        : status === 401 || status === 403
          ? 'That PIN was not recognised.'
          : e instanceof Error
            ? e.message
            : 'Unable to unlock.'
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div class="unlock">
    <form v-if="!auth || auth.mode === 'pin'" class="card box" @submit.prevent="submit">
      <div class="logo">⚡</div>
      <h1>SpotForge</h1>
      <p class="muted">Enter your Lab PIN to continue.</p>
      <input
        v-model="pin"
        type="password"
        inputmode="text"
        autocomplete="current-password"
        placeholder="Lab PIN"
        aria-label="Lab PIN"
        autofocus
      />
      <p v-if="error || bootError" class="err">{{ error || bootError }}</p>
      <p v-if="busy" class="hint" role="status">Checking your session and loading workshop configuration…</p>
      <ElapsedTime v-if="busy" :start="startedAt" running label="Signing in" />
      <button class="btn primary" type="submit" :disabled="busy || !pin">
        <span v-if="busy" class="spinner" /> Unlock
      </button>
    </form>
    <div v-else class="card box">
      <div class="logo">⚡</div>
      <h1>SpotForge</h1>
      <p class="muted">Your session is not authorised. Reload the page to sign in again.</p>
      <button class="btn primary" @click="reload">Reload</button>
    </div>
  </div>
</template>

<style scoped>
.unlock {
  min-height: 100vh;
  display: grid;
  place-items: center;
  padding: var(--space-lg);
}
.box {
  width: 100%;
  max-width: 360px;
  display: flex;
  flex-direction: column;
  gap: var(--space-md);
  text-align: center;
  padding: var(--space-xl);
}
.logo {
  font-size: 32px;
}
.err {
  color: var(--color-danger);
  font-size: var(--text-sm);
}
</style>
