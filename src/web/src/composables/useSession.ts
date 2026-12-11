import { ref } from 'vue'
import { api, getToken, setToken, setUnauthorizedHandler } from '../services/api'
import type { AppConfig, AuthStatus } from '../types'

const auth = ref<AuthStatus | null>(null)
const authChecked = ref(false)
const needsUnlock = ref(false)
const config = ref<AppConfig | null>(null)
const configError = ref('')
const configLoading = ref(false)
const configStartedAt = ref<number | null>(null)
const bootError = ref('')
let redirecting = false

setUnauthorizedHandler(() => {
  if (auth.value?.mode === 'easyauth') {
    // EasyAuth session expired: re-authenticate with Entra instead of showing the PIN form.
    if (!redirecting) {
      redirecting = true
      const back = encodeURIComponent(location.pathname + location.search + location.hash)
      location.assign(`/.auth/login/aad?post_login_redirect_uri=${back}`)
    }
    return
  }
  needsUnlock.value = true
})

async function loadConfig() {
  if (configLoading.value) return
  configLoading.value = true
  configStartedAt.value = Date.now()
  try {
    config.value = await api.getConfig()
    configError.value = ''
  } catch (e) {
    configError.value = e instanceof Error ? e.message : String(e)
  } finally {
    configLoading.value = false
  }
}

async function bootstrap() {
  try {
    const status = await api.authStatus()
    auth.value = status
    // In pin mode a stored token may be stale; /config will 401 and bounce us to unlock.
    needsUnlock.value = status.mode === 'pin' && !status.authenticated && !getToken()
    bootError.value = ''
  } catch (e) {
    bootError.value = e instanceof Error ? e.message : String(e)
  } finally {
    authChecked.value = true
  }
  if (!needsUnlock.value && !bootError.value) await loadConfig()
}

async function unlock(pin: string) {
  const res = await api.unlock(pin)
  setToken(res.token)
  needsUnlock.value = false
  await loadConfig()
  // A valid token might not have been accepted if the server restarted with a new secret.
  if (!config.value && configError.value) needsUnlock.value = true
}

function lock() {
  setToken(null)
  needsUnlock.value = auth.value?.mode === 'pin'
  config.value = null
}

export function useSession() {
  return { auth, authChecked, needsUnlock, config, configError, configLoading, configStartedAt, bootError, bootstrap, unlock, lock, loadConfig }
}
