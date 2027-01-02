import { useSyncExternalStore } from 'react'
import supportsHyperlinksLib from 'supports-hyperlinks'
import { getAttacherCaps, onAttacherCapsChange } from '../bootstrap/state.js'

// Additional terminals that support OSC 8 hyperlinks but aren't detected by supports-hyperlinks.
// Checked against both TERM_PROGRAM and LC_TERMINAL (the latter is preserved inside tmux).
export const ADDITIONAL_HYPERLINK_TERMINALS = [
  'ghostty',
  'Hyper',
  'kitty',
  'alacritty',
  'iTerm.app',
  'iTerm2',
]

type EnvLike = Record<string, string | undefined>

type SupportsHyperlinksOptions = {
  env?: EnvLike
  stdoutSupported?: boolean
}

/**
 * Returns whether stdout supports OSC 8 hyperlinks.
 * Extends the supports-hyperlinks library with additional terminal detection.
 * @param options Optional overrides for testing (env, stdoutSupported)
 */
export function supportsHyperlinks(
  options?: SupportsHyperlinksOptions,
): boolean {
  const env = options?.env ?? process.env
  // In a background session, the attached client's terminal decides
  const attacherSupport = getAttacherCaps()?.hyperlinks
  if (attacherSupport !== undefined) {
    return attacherSupport
  }
  // Evaluated per call (not the library's import-time `stdout`) so env set
  // later, e.g. from settings.json, is honored
  const stdoutSupported =
    options?.stdoutSupported ??
    supportsHyperlinksLib.supportsHyperlink(process.stdout)
  // FORCE_HYPERLINK is an explicit override; the library already honors it
  if ('FORCE_HYPERLINK' in env) {
    return stdoutSupported
  }
  if (stdoutSupported) {
    return true
  }

  // Check for additional terminals not detected by supports-hyperlinks
  const termProgram = env['TERM_PROGRAM']
  if (termProgram && ADDITIONAL_HYPERLINK_TERMINALS.includes(termProgram)) {
    return true
  }

  // tmux 3.4+ supports OSC 8 hyperlinks
  if (termProgram === 'tmux') {
    const [major, minor] = (env['TERM_PROGRAM_VERSION'] ?? '').split('.')
    const majorNum = parseInt(major ?? '', 10)
    const minorNum = parseInt(minor ?? '', 10)
    if (majorNum > 3 || (majorNum === 3 && minorNum >= 4)) {
      return true
    }
  }

  // LC_TERMINAL is set by some terminals (e.g. iTerm2) and preserved inside tmux,
  // where TERM_PROGRAM is overwritten to 'tmux'.
  const lcTerminal = env['LC_TERMINAL']
  if (lcTerminal && ADDITIONAL_HYPERLINK_TERMINALS.includes(lcTerminal)) {
    return true
  }

  // Kitty sets TERM=xterm-kitty
  const term = env['TERM']
  if (term?.includes('kitty')) {
    return true
  }

  return false
}

/**
 * supportsHyperlinks, re-rendering when an attaching client reports its
 * capabilities.
 */
export function useSupportsHyperlinks(): boolean {
  return useSyncExternalStore(onAttacherCapsChange, supportsHyperlinks)
}
