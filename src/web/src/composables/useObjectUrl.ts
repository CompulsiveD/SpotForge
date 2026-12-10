import { onBeforeUnmount, ref, watch, type Ref } from 'vue'

// Holds one object URL at a time and revokes it on replacement/unmount.
export function useObjectUrl() {
  const url = ref('')
  function set(blob: Blob | null) {
    clear()
    if (blob) url.value = URL.createObjectURL(blob)
  }
  function clear() {
    if (url.value) URL.revokeObjectURL(url.value)
    url.value = ''
  }
  onBeforeUnmount(clear)
  return { url, set, clear }
}

// Loads a blob via `loader` whenever `key` changes, exposing an object URL.
// In-flight loads are aborted when the key changes or the component unmounts, and a late
// response can never create an object URL once superseded.
export function useBlobUrl(key: Ref<string | null>, loader: (k: string, signal: AbortSignal) => Promise<Blob>) {
  const { url, set, clear } = useObjectUrl()
  const loading = ref(false)
  const error = ref('')

  watch(
    key,
    async (k, _old, onCleanup) => {
      const ctrl = new AbortController()
      onCleanup(() => ctrl.abort())
      clear()
      error.value = ''
      loading.value = false
      if (!k) return
      loading.value = true
      try {
        const blob = await loader(k, ctrl.signal)
        if (!ctrl.signal.aborted) set(blob)
      } catch (e) {
        if (!ctrl.signal.aborted) error.value = e instanceof Error ? e.message : String(e)
      } finally {
        if (!ctrl.signal.aborted) loading.value = false
      }
    },
    { immediate: true },
  )
  return { url, loading, error }
}
