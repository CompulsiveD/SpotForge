// Mirrors docs/CONTRACTS.md "Shared types". Keep in sync with the backend models.

export type TaskType = 'image-generation' | 'text-extraction' | 'audio-transcription' | 'embeddings'
export type Architecture = 'intel' | 'amd' | 'arm64' | 'gpu'
export type ConfigMode = 'basic' | 'advanced'
export type PlacementScore =
  | 'High'
  | 'Medium'
  | 'Low'
  | 'RestrictedSkuNotAvailable'
  | 'DataNotFoundOrStale'
  | 'Unknown'

export type JobStatus =
  | 'initializing'
  | 'draft'
  | 'scheduled'
  | 'provisioning'
  | 'pulling-model'
  | 'processing'
  | 'draining'
  | 'deleting'
  | 'completed'
  | 'failed'
  | 'cancelled'

export interface ScheduleConfig {
  type: 'immediate' | 'spot-window'
  targetMaxPricePerHour?: number
  minPlacementScore?: 'High' | 'Medium' | 'Low'
  deadline?: string
}

export interface ComputeConfig {
  mode: ConfigMode
  architecture: Architecture
  priority: number
  vmSkus?: string[]
  maxSpotPricePerHour?: number
  nodeCount?: number
  zones?: string[]
  napEnabled?: boolean
  schedule: ScheduleConfig
}

export interface RegionOption {
  region: string
  vmSize: string
  architecture: Architecture
  vcpusPerNode: number
  spotPricePerHour: number | null
  paygPricePerHour: number | null
  systemPoolPricePerHour: number | null
  placementScore: PlacementScore
  spotQuotaAvailable: number
  regularQuotaAvailable: number
  nodeCount: number
  estimatedMinutes: number
  estimatedCost: number
  estimatedPaygCost: number
  savingsPct: number
  eligible: boolean
  ineligibleReason?: string
  rank: number
}

export interface ArbitrageResult {
  generatedAt: string
  architecture: Architecture
  taskType: TaskType
  itemCount: number
  options: RegionOption[]
  warnings: string[]
}

export interface ActivityStep {
  id: string
  parentId?: string
  label: string
  status: 'running' | 'completed' | 'warning' | 'failed'
  detail?: string
  timestamp: string
}

export type ArbitrageStreamEvent =
  | { type: 'progress'; step: ActivityStep }
  | { type: 'heartbeat' }
  | { type: 'result'; result: ArbitrageResult }
  | { type: 'error'; message: string }

export interface PortalResources {
  controlResourceGroup?: string
  computeResourceGroup?: string
  storageAccount?: string
  cosmosAccount?: string
  containerRegistry?: string
  logs?: string
}

export interface JobSelection extends RegionOption {
  selectedAt: string
}

export interface JobCounts {
  total: number
  pending: number
  inFlight: number
  completed: number
  failed: number
  retried: number
}

export interface JobCosts {
  spotCost: number
  systemPoolCost: number
  paygEquivalentCost: number
  savingsPct: number
  nodeHours: number
}

export interface BatchJob {
  id: string
  name: string
  taskType: TaskType
  modelId: string
  useHfToken: boolean
  compute: ComputeConfig
  status: JobStatus
  queueName: string
  poisonQueueName: string
  selection?: JobSelection
  cluster?: {
    name: string
    resourceGroup: string
    region: string
    resourceId?: string
    status: string
    nap: boolean
  }
  counts: JobCounts
  costs: JobCosts
  evictions: number
  activeNodes: number
  activePods: number
  throughputPerMin: number
  avgSecondsPerItem: number
  cancelRequested?: boolean
  systemPool?: { vmSize: string; pricePerHour: number | null }
  effectiveSkus?: string[]
  error?: string
  createdAt: string
  launchedAt?: string
  processingStartedAt?: string
  completedAt?: string
  expiresAt?: string
}

export type ItemStatus = 'pending' | 'processing' | 'completed' | 'failed'

export interface WorkItem {
  id: string
  jobId: string
  index: number
  taskType: TaskType
  input: Record<string, unknown>
  status: ItemStatus
  attempts: number
  modelId?: string
  nodeName?: string
  podName?: string
  vmSize?: string
  architecture?: string
  region?: string
  priority?: 'Spot' | 'Regular'
  spotPricePerHour?: number
  inferenceMs?: number
  outputBlob?: string
  outputContentType?: string
  outputPreview?: string
  error?: string
  startedAt?: string
  completedAt?: string
}

export type EventPhase = JobStatus | 'quota-checked' | 'eviction' | 'info' | 'error'

export interface JobEvent {
  id: string
  jobId: string
  timestamp: string
  phase: EventPhase
  message: string
}

export interface AuthStatus {
  mode: 'pin' | 'easyauth' | 'none'
  authenticated: boolean
  user?: string
}

export interface UnlockResponse {
  token: string
  expiresAt: string
}

export interface TaskTypeConfig {
  defaultModel: string
  curatedModels: string[]
}

export interface AppConfig {
  regions: string[]
  architectures: Record<Architecture, string[]>
  taskTypes: Record<TaskType, TaskTypeConfig>
  features: { arbitrage: boolean; aks: boolean; nap: boolean; hfToken: boolean }
  portalResources?: PortalResources
}

export interface MetricsNode {
  name: string
  vmSize: string
  arch: string
  priority: string
  ready: boolean
}

export interface MetricsPoint {
  t: string
  completed: number
  throughputPerMin: number
  spotCost: number
}

export interface JobMetrics {
  job: BatchJob
  queue: { visible: number; poison: number }
  nodes: MetricsNode[]
  series: MetricsPoint[]
}

export interface ItemFilters {
  jobId?: string
  taskType?: TaskType | ''
  architecture?: string
  region?: string
  modelId?: string
  status?: ItemStatus | ''
  limit?: number
  continuation?: string
}

export interface ItemsPage {
  items: WorkItem[]
  continuation?: string
}

export interface BenchmarkRow {
  jobId: string
  name: string
  taskType: TaskType
  architecture: Architecture
  region: string
  vmSize: string
  modelId: string
  items: number
  costPer100: number
  avgSecondsPerItem: number
  runtimeMinutes: number
  savingsPct: number
  completedAt: string
}

export interface CreateJobRequest {
  name?: string
  taskType: TaskType
  itemCount: number
  theme?: string
}

export interface LaunchRequest {
  compute: ComputeConfig
  modelId: string
  useHfToken: boolean
  selection?: { region: string; vmSize: string }
}

export interface ArbitrageRequest {
  taskType: TaskType
  itemCount: number
  compute: ComputeConfig
}

export interface Bar {
  label: string
  value: number
  color?: string
  title?: string
}

export const TERMINAL_STATUSES: JobStatus[] = ['completed', 'failed', 'cancelled']
export const ACTIVE_STATUSES: JobStatus[] = [
  'scheduled',
  'provisioning',
  'pulling-model',
  'processing',
  'draining',
  'deleting',
]
