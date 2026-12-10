import { computed, reactive, ref, watch } from 'vue'
import { api } from '../services/api'
import type { ArbitrageResult, BatchJob, ComputeConfig, TaskType, WorkItem } from '../types'
import { optionKey } from '../utils/arbitrage'
import { buildComputeConfig, computeFormError, defaultComputeForm } from '../utils/compute'
import { isValidHfModelId } from '../utils/models'

const CUSTOM = '__custom__'

// Module singleton: wizard state survives step changes and navigation until reset().
const step = ref(1)
const taskType = ref<TaskType>('image-generation')
const itemCount = ref(24)
const theme = ref('')
const job = ref<BatchJob | null>(null)
const generated = ref<{ taskType: TaskType; itemCount: number; theme: string } | null>(null)
const creating = ref(false)
const createError = ref('')
const previewItems = ref<WorkItem[]>([])

const form = reactive(defaultComputeForm())
const computeConfig = computed<ComputeConfig>(() => buildComputeConfig(form))
const computeError = computed(() => computeFormError(form))

const arbitrage = ref<ArbitrageResult | null>(null)
const arbitrageLoading = ref(false)
const arbitrageError = ref('')
const selectedKey = ref('')
const autoPick = ref(false)

const modelChoice = ref('')
const customModel = ref('')
const useHfToken = ref(false)
const launching = ref(false)
const launchError = ref('')

const selectedOption = computed(() => arbitrage.value?.options.find((o) => optionKey(o) === selectedKey.value) ?? null)
const modelValid = computed(() =>
  modelChoice.value === CUSTOM ? isValidHfModelId(customModel.value.trim()) : !!modelChoice.value,
)
const modelId = computed(() => (modelChoice.value === CUSTOM ? customModel.value.trim() : modelChoice.value))

// True when the generated sample data no longer matches the current inputs.
const stale = computed(() => {
  const g = generated.value
  if (!job.value || !g) return false
  return g.taskType !== taskType.value || g.itemCount !== itemCount.value || g.theme !== theme.value.trim()
})
const ready = computed(() => !!job.value && !!generated.value && !stale.value && !creating.value)
const pending = computed(() => creating.value || arbitrageLoading.value || launching.value)

// Sequence counters: any async result whose number is no longer current is discarded.
let createSeq = 0
let arbitrageSeq = 0
let createCtrl: AbortController | null = null
let arbitrageCtrl: AbortController | null = null

function invalidateArbitrage() {
  arbitrageSeq++
  arbitrageCtrl?.abort()
  arbitrageCtrl = null
  arbitrageLoading.value = false
  arbitrage.value = null
  arbitrageError.value = ''
  selectedKey.value = ''
}

function invalidateGeneration() {
  createSeq++
  createCtrl?.abort()
  createCtrl = null
  creating.value = false
}

function reset() {
  invalidateGeneration()
  invalidateArbitrage()
  step.value = 1
  job.value = null
  generated.value = null
  previewItems.value = []
  createError.value = ''
  launchError.value = ''
  launching.value = false
  Object.assign(form, defaultComputeForm())
  modelChoice.value = ''
  customModel.value = ''
  useHfToken.value = false
  autoPick.value = false
}

async function createJob(): Promise<BatchJob | null> {
  invalidateGeneration()
  invalidateArbitrage()
  const seq = ++createSeq
  const ctrl = (createCtrl = new AbortController())
  const snap = { taskType: taskType.value, itemCount: itemCount.value, theme: theme.value.trim() }
  creating.value = true
  createError.value = ''
  job.value = null
  generated.value = null
  previewItems.value = []
  try {
    let j = await api.createJob(
      { taskType: snap.taskType, itemCount: snap.itemCount, theme: snap.theme || undefined },
      ctrl.signal,
    )
    if (seq !== createSeq) return null
    job.value = j
    for (let i = 0; i < 60 && j.status === 'initializing'; i++) {
      await new Promise((r) => setTimeout(r, 1000))
      if (seq !== createSeq) return null
      j = await api.getJob(j.id)
      if (seq !== createSeq) return null
      job.value = j
    }
    generated.value = snap
    try {
      const page = await api.listItems({ jobId: j.id, limit: 6 }, ctrl.signal)
      if (seq === createSeq) previewItems.value = page.items
    } catch {
      /* preview is optional */
    }
    return j
  } catch (e) {
    if (seq === createSeq) createError.value = e instanceof Error ? e.message : String(e)
    return null
  } finally {
    if (seq === createSeq) {
      creating.value = false
      createCtrl = null
    }
  }
}

async function runArbitrage(): Promise<void> {
  if (!job.value || computeError.value) return
  invalidateArbitrage()
  const seq = ++arbitrageSeq
  const ctrl = (arbitrageCtrl = new AbortController())
  const snapJob = job.value.id
  arbitrageLoading.value = true
  try {
    const res = await api.arbitrage(
      { taskType: taskType.value, itemCount: itemCount.value, compute: computeConfig.value },
      ctrl.signal,
    )
    if (seq !== arbitrageSeq || job.value?.id !== snapJob) return
    arbitrage.value = res
    const prev = selectedKey.value
    const still = res.options.find((o) => optionKey(o) === prev && o.eligible)
    if (!still) selectedKey.value = ''
    if (!selectedKey.value) {
      const best = res.options.find((o) => o.eligible)
      if (best && computeConfig.value.schedule.type === 'immediate') selectedKey.value = optionKey(best)
    }
  } catch (e) {
    if (seq === arbitrageSeq) arbitrageError.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (seq === arbitrageSeq) {
      arbitrageLoading.value = false
      arbitrageCtrl = null
    }
  }
}

async function launch(): Promise<BatchJob | null> {
  if (!job.value || launching.value) return null
  const snapJob = job.value.id
  const spotWindow = computeConfig.value.schedule.type === 'spot-window'
  const pinned = !(spotWindow && autoPick.value)
  const sel = selectedOption.value
  if (pinned && !sel) {
    launchError.value = 'Select a region and SKU first.'
    return null
  }
  launching.value = true
  launchError.value = ''
  try {
    const j = await api.launchJob(snapJob, {
      compute: computeConfig.value,
      modelId: modelId.value,
      useHfToken: useHfToken.value,
      ...(pinned && sel ? { selection: { region: sel.region, vmSize: sel.vmSize } } : {}),
    })
    return j
  } catch (e) {
    launchError.value = e instanceof Error ? e.message : String(e)
    return null
  } finally {
    launching.value = false
  }
}

// Changing any input that fed the arbitrage query or the generated data invalidates what depends on it.
watch([taskType, itemCount, theme], () => {
  invalidateArbitrage()
  if (creating.value) invalidateGeneration()
})
watch(
  () => JSON.stringify(computeConfig.value),
  () => invalidateArbitrage(),
)
watch(
  () => computeConfig.value.schedule.type,
  (t) => {
    autoPick.value = t === 'spot-window'
  },
  { immediate: true },
)

export function useWizard() {
  return {
    step,
    taskType,
    itemCount,
    theme,
    job,
    creating,
    createError,
    previewItems,
    stale,
    ready,
    pending,
    form,
    computeConfig,
    computeError,
    arbitrage,
    arbitrageLoading,
    arbitrageError,
    selectedKey,
    selectedOption,
    autoPick,
    modelChoice,
    customModel,
    useHfToken,
    modelValid,
    launching,
    launchError,
    createJob,
    runArbitrage,
    launch,
    invalidate: invalidateArbitrage,
    reset,
  }
}
