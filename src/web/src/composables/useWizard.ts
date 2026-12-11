import { computed, reactive, ref, watch } from 'vue'
import { api } from '../services/api'
import type { ArbitrageResult, BatchJob, ComputeConfig, TaskType, WorkItem } from '../types'
import { optionKey } from '../utils/arbitrage'
import { buildComputeConfig, computeFormError, defaultComputeForm } from '../utils/compute'
import { isValidHfModelId } from '../utils/models'
import { useActivity } from './useActivity'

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
const createActivity = useActivity()
const arbitrageActivity = useActivity()
const launchActivity = useActivity()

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
  arbitrageActivity.reset()
}

function invalidateGeneration() {
  createSeq++
  createCtrl?.abort()
  createCtrl = null
  creating.value = false
  createActivity.reset()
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
  launchActivity.reset()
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
  createActivity.begin()
  createActivity.step('create', 'Create the batch and sample items', 'running', `${snap.itemCount} ${snap.taskType} work items requested.`)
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
    createActivity.step('create', 'Create the batch and sample items', 'completed', `Batch ${j.id} created.`)
    createActivity.step('queue', 'Persist and enqueue work items', 'running', 'Waiting for the control plane to confirm that all items are safely queued.')
    for (let i = 0; i < 60 && j.status === 'initializing'; i++) {
      await new Promise((r) => setTimeout(r, 1000))
      if (seq !== createSeq) return null
      j = await api.getJob(j.id)
      if (seq !== createSeq) return null
      job.value = j
    }
    if (j.status === 'initializing') throw new Error('Items are still being prepared. Check the batch in Jobs before generating another batch.')
    if (j.status !== 'draft') throw new Error(j.error || `Batch preparation ended with status ${j.status}.`)
    createActivity.step('queue', 'Persist and enqueue work items', 'completed', `${j.counts.total} items ready to launch. No compute started.`)
    generated.value = snap
    createActivity.step('preview', 'Load sample previews', 'running', 'Reading up to six work items.')
    try {
      const page = await api.listItems({ jobId: j.id, limit: 6 }, ctrl.signal)
      if (seq !== createSeq) return null
      previewItems.value = page.items
      createActivity.step('preview', 'Load sample previews', 'completed', `${page.items.length} preview items loaded.`)
    } catch (e) {
      if (seq !== createSeq) return null
      createActivity.step('preview', 'Load sample previews', 'warning', `Batch is ready, but previews could not be loaded: ${e instanceof Error ? e.message : String(e)}`)
    }
    createActivity.finish()
    return j
  } catch (e) {
    if (seq === createSeq) {
      createError.value = e instanceof Error ? e.message : String(e)
      createActivity.fail(e)
    }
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
  arbitrageActivity.begin()
  arbitrageActivity.step('request', 'Connect to region discovery', 'running', 'Requesting quota, placement, pricing and eligibility checks. Expand each step as updates arrive.')
  try {
    const res = await api.arbitrageWithProgress(
      { taskType: taskType.value, itemCount: itemCount.value, compute: computeConfig.value },
      update => {
        if (seq !== arbitrageSeq || job.value?.id !== snapJob) return
        arbitrageActivity.step('request', 'Connect to region discovery', 'completed', 'Connected. The checks below report actual backend progress.')
        arbitrageActivity.accept(update)
      },
      ctrl.signal,
    )
    if (seq !== arbitrageSeq || job.value?.id !== snapJob) return
    arbitrage.value = res
    arbitrageActivity.step('request', 'Connect to region discovery', 'completed', 'Region discovery response received.')
    arbitrageActivity.finish()
    const prev = selectedKey.value
    const still = res.options.find((o) => optionKey(o) === prev && o.eligible)
    if (!still) selectedKey.value = ''
    if (!selectedKey.value) {
      const best = res.options.find((o) => o.eligible)
      if (best && computeConfig.value.schedule.type === 'immediate') selectedKey.value = optionKey(best)
    }
  } catch (e) {
    if (seq === arbitrageSeq) {
      arbitrageError.value = e instanceof Error ? e.message : String(e)
      arbitrageActivity.fail(e)
    }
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
  launchActivity.begin()
  launchActivity.step('launch', 'Validate model and submit launch intent', 'running', 'The API validates the model and launch settings before accepting the request. Compute provisioning is tracked on the job page.')
  launchError.value = ''
  try {
    const j = await api.launchJob(snapJob, {
      compute: computeConfig.value,
      modelId: modelId.value,
      useHfToken: useHfToken.value,
      ...(pinned && sel ? { selection: { region: sel.region, vmSize: sel.vmSize } } : {}),
    })
    launchActivity.step('launch', 'Validate model and submit launch intent', 'completed', `Launch accepted. Job status: ${j.status}.`)
    launchActivity.finish()
    return j
  } catch (e) {
    launchError.value = e instanceof Error ? e.message : String(e)
    launchActivity.fail(e)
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
    createActivity: createActivity.state,
    arbitrageActivity: arbitrageActivity.state,
    launchActivity: launchActivity.state,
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
