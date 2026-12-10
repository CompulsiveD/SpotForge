import { onBeforeUnmount, onMounted, ref } from 'vue'

export interface PollerOptions {
  intervalMs: number
  // Return false to stop polling permanently (e.g. job reached a terminal state).
  tick: () => Promise<boolean | void>
  immediate?: boolean
}

// Self-scheduling poller (no overlapping requests); stops on unmount or when tick returns false.
export function usePolling(opts: PollerOptions) {
  const running = ref(false)
  let timer: ReturnType<typeof setTimeout> | null = null
  let stopped = true

  async function loop() {
    if (stopped) return
    running.value = true
    let keepGoing = true
    try {
      keepGoing = (await opts.tick()) !== false
    } catch {
      // transient errors are surfaced by the tick itself; keep polling
    } finally {
      running.value = false
    }
    if (stopped) return
    if (!keepGoing) {
      stopped = true
      return
    }
    timer = setTimeout(loop, opts.intervalMs)
  }

  function start() {
    if (!stopped) return
    stopped = false
    if (opts.immediate === false) timer = setTimeout(loop, opts.intervalMs)
    else void loop()
  }

  function stop() {
    stopped = true
    if (timer) clearTimeout(timer)
    timer = null
  }

  onMounted(start)
  onBeforeUnmount(stop)
  return { start, stop, running }
}
