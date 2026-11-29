// Auto mode state functions — lives in its own module so callers can
// conditionally require() it on feature('TRANSCRIPT_CLASSIFIER').

export type AutoModeState = {
  active: boolean
  flagCli: boolean
  // Set by the async verifyAutoModeGateAccess check when it
  // reads a fresh tengu_auto_mode_config.enabled === 'disabled' from GrowthBook.
  // Used by isAutoModeGateEnabled() to block SDK/explicit re-entry after kick-out.
  circuitBroken: boolean
}

export function createAutoModeState(): AutoModeState {
  return {
    active: false,
    flagCli: false,
    circuitBroken: false,
  }
}

let globalState: AutoModeState = createAutoModeState()

export function setAutoModeActive(active: boolean): void {
  globalState.active = active
}

export function isAutoModeActive(): boolean {
  return globalState.active
}

export function setAutoModeFlagCli(passed: boolean): void {
  globalState.flagCli = passed
}

export function getAutoModeFlagCli(): boolean {
  return globalState.flagCli
}

export function setAutoModeCircuitBroken(broken: boolean): void {
  globalState.circuitBroken = broken
}

export function isAutoModeCircuitBroken(): boolean {
  return globalState.circuitBroken
}

export function _setGlobalAutoModeStateForTesting(state: AutoModeState): void {
  globalState = state
}
