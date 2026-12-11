<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRouter, type View } from './composables/useRouter'
import { useSession } from './composables/useSession'
import UnlockScreen from './components/UnlockScreen.vue'
import SetupWizard from './components/SetupWizard.vue'
import MissionControl from './components/MissionControl.vue'
import JobsList from './components/JobsList.vue'
import BenchmarksView from './components/BenchmarksView.vue'
import GalleryView from './components/GalleryView.vue'
import AzureResources from './components/AzureResources.vue'
import ElapsedTime from './components/ElapsedTime.vue'

const { route, go } = useRouter()
const { auth, authChecked, needsUnlock, config, bootError, bootstrap, lock } = useSession()
const menuOpen = ref(false)
const bootStartedAt = Date.now()

const links: { view: View; label: string }[] = [
  { view: 'setup', label: 'New run' },
  { view: 'jobs', label: 'Jobs' },
  { view: 'benchmarks', label: 'Benchmarks' },
  { view: 'gallery', label: 'Gallery' },
]

const activeView = computed<View>(() => (route.value.view === 'job' ? 'jobs' : route.value.view))
const flags = computed(() => config.value?.features)

function nav(v: View) {
  menuOpen.value = false
  go({ view: v })
}

onMounted(bootstrap)
</script>

<template>
  <div v-if="!authChecked" class="boot"><div class="boot-content"><span class="spinner" /><p>Connecting to the control plane and checking your session…</p><ElapsedTime :start="bootStartedAt" running prominent /></div></div>
  <div v-else-if="bootError && !auth" class="boot err">
    <div class="card">
      <h2>Cannot reach the control plane</h2>
      <p class="muted">{{ bootError }}</p>
      <button class="btn primary" @click="bootstrap">Retry</button>
    </div>
  </div>
  <UnlockScreen v-else-if="needsUnlock" />
  <template v-else>
    <nav class="nav">
      <div class="inner">
        <a class="brand" href="#/setup" @click="menuOpen = false">⚡ SpotForge</a>
        <button class="burger btn ghost small" aria-label="Menu" :aria-expanded="menuOpen" @click="menuOpen = !menuOpen">☰</button>
        <div class="links" :class="{ open: menuOpen }">
          <button v-for="l in links" :key="l.view" :class="{ on: activeView === l.view }" @click="nav(l.view)">{{ l.label }}</button>
          <span class="spacer" />
          <AzureResources />
          <span v-if="flags" class="flags" title="Control plane capabilities">
            <span class="pill" :class="flags.aks ? 'good' : 'muted'">AKS</span>
            <span class="pill" :class="flags.arbitrage ? 'good' : 'muted'">Arbitrage</span>
            <span class="pill" :class="flags.nap ? 'good' : 'muted'">NAP</span>
            <span class="pill" :class="flags.hfToken ? 'good' : 'muted'">HF token</span>
          </span>
          <span v-if="auth?.user" class="user">{{ auth.user }}</span>
          <button v-if="auth?.mode === 'pin'" class="lock" @click="lock">Lock</button>
        </div>
      </div>
    </nav>

    <main>
      <SetupWizard v-if="route.view === 'setup'" />
      <JobsList v-else-if="route.view === 'jobs'" />
      <MissionControl v-else-if="route.view === 'job' && route.jobId" :key="route.jobId" :job-id="route.jobId" />
      <BenchmarksView v-else-if="route.view === 'benchmarks'" />
      <GalleryView v-else-if="route.view === 'gallery'" :key="route.query.jobId ?? ''" />
    </main>
  </template>
</template>

<style scoped>
.boot {
  min-height: 100vh;
  display: grid;
  place-items: center;
  padding: var(--space-lg);
}
.boot-content { display: grid; justify-items: center; gap: 16px; text-align: center; color: var(--color-text-secondary); }
.nav {
  position: sticky;
  top: 0;
  z-index: 50;
  height: var(--nav-height);
  background: var(--color-surface);
  border-bottom: 1px solid var(--color-border);
}
.inner {
  max-width: 1280px;
  margin: 0 auto;
  height: 100%;
  padding: 0 var(--space-lg);
  display: flex;
  align-items: center;
  gap: var(--space-lg);
}
.brand {
  font-weight: 700;
  color: var(--color-accent);
  text-decoration: none;
  font-size: var(--text-lg);
}
.links {
  flex: 1;
  display: flex;
  align-items: center;
  gap: 4px;
}
.links > button {
  background: none;
  border: 0;
  padding: 8px 14px;
  border-radius: var(--radius-md);
  cursor: pointer;
  color: var(--color-text-secondary);
  font-size: var(--text-sm);
}
.links > button:hover {
  background: var(--color-surface-hover);
}
.links > button.on {
  color: var(--color-accent);
  background: var(--color-accent-light);
  font-weight: 600;
}
.spacer {
  flex: 1;
}
.flags {
  display: flex;
  gap: 4px;
}
.user {
  font-size: var(--text-xs);
  color: var(--color-text-secondary);
  margin-left: var(--space-sm);
}
.links > .lock {
  font-size: var(--text-xs);
}
.burger {
  display: none;
  margin-left: auto;
}
@media (max-width: 768px) {
  .inner {
    padding: 0 var(--space-md);
  }
  .burger {
    display: inline-flex;
  }
  .links {
    display: none;
    position: absolute;
    top: var(--nav-height);
    left: 0;
    right: 0;
    flex-direction: column;
    align-items: stretch;
    background: var(--color-surface);
    border-bottom: 1px solid var(--color-border);
    padding: var(--space-sm) var(--space-md) var(--space-md);
  }
  .links.open {
    display: flex;
  }
  .spacer {
    display: none;
  }
  .flags {
    padding: var(--space-sm) 0;
  }
}
</style>
