// Numbers are accepted too (settings.json env values may be numbers)
export function isEnvTruthy(
  envVar: string | number | boolean | undefined,
): boolean {
  if (!envVar) return false
  if (typeof envVar === 'boolean') return envVar
  const normalizedValue = String(envVar).toLowerCase().trim()
  return ['1', 'true', 'yes', 'on'].includes(normalizedValue)
}

export function isEnvDefinedFalsy(
  envVar: string | number | boolean | undefined,
): boolean {
  if (envVar === undefined) return false
  if (typeof envVar === 'boolean') return !envVar
  const normalizedValue = String(envVar).toLowerCase().trim()
  return ['0', 'false', 'no', 'off'].includes(normalizedValue)
}
