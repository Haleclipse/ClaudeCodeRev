// Side-effect import; no visible usage.
import '../../utils/envUtils.js'

// Constant false: when true, the transcript ask after a rating skips the
// "Don't ask again" preference and the sampling rate.
export function isTranscriptAskForced(): boolean {
  return false
}
