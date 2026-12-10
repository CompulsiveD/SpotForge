export const HF_MODEL_ID_REGEX = /^[A-Za-z0-9][\w.-]*\/[\w.-]+$/

export function isValidHfModelId(id: string): boolean {
  return HF_MODEL_ID_REGEX.test(id.trim())
}

export function modelIdError(id: string): string | null {
  const v = id.trim()
  if (!v) return null
  return isValidHfModelId(v) ? null : 'Use the form owner/model-name (letters, digits, "_", "." and "-").'
}
