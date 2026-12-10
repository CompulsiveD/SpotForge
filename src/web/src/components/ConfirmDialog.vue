<script setup lang="ts">
defineProps<{
  title: string
  message?: string
  confirmLabel?: string
  danger?: boolean
}>()
const emit = defineEmits<{ confirm: []; cancel: [] }>()
</script>

<template>
  <div class="overlay" role="dialog" aria-modal="true" @click.self="emit('cancel')" @keydown.esc="emit('cancel')">
    <div class="dialog card">
      <h3>{{ title }}</h3>
      <p v-if="message" class="muted">{{ message }}</p>
      <slot />
      <div class="actions">
        <button class="btn" @click="emit('cancel')">Keep</button>
        <button class="btn" :class="danger ? 'danger solid' : 'primary'" @click="emit('confirm')">
          {{ confirmLabel ?? 'Confirm' }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.overlay {
  position: fixed;
  inset: 0;
  background: var(--color-overlay);
  display: grid;
  place-items: center;
  z-index: 100;
  padding: var(--space-md);
}
.dialog {
  max-width: 420px;
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: var(--space-md);
  box-shadow: var(--shadow-lg);
}
.actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--space-sm);
}
</style>
