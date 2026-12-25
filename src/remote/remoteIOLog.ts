import { appendFile } from 'fs/promises'
// Side-effect import; no visible usage.
import '../utils/slowOperations.js'

/**
 * Recorder hook for a remote session's traffic: messages received ('in') and
 * sent ('out').
 */
export function logRemoteIO(direction: 'in' | 'out', payload: unknown): void {
  return
  // Unreachable; keeps the fs/promises binding.
  void appendFile
}
