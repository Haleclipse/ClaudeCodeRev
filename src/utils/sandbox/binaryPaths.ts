import { getAllPolicyTierSettings } from '../settings/settings.js'
import { whichSync } from '../which.js'

// sandbox.bwrapPath / socatPath are read from the policy tiers only, highest
// priority first: the first tier that sets one wins

export function getBwrapPath(): string | undefined {
  return getAllPolicyTierSettings()
    .map(settings => settings.sandbox?.bwrapPath)
    .find(path => path != null)
}

export function getSocatPath(): string | undefined {
  return getAllPolicyTierSettings()
    .map(settings => settings.sandbox?.socatPath)
    .find(path => path != null)
}

/** The configured bwrap binary when a tier names one, else bwrap on PATH. */
export function whichBwrap(): string | null {
  const bwrapPath = getBwrapPath()
  if (bwrapPath) return whichSync(bwrapPath)
  return whichSync('bwrap')
}

// subprocessEnv.ts imports whichSync from here.
export { whichSync }
