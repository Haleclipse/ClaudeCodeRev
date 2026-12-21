// Side-effect import; no visible usage in this build.
import './paths.js'
import { DAEMON_DETACH_SEQUENCE } from './protocol.js'

/** DAEMON_DETACH_SEQUENCE as bytes; no reader is visible in this build. */
export const DETACH_SEQUENCE_BUFFER = Buffer.from(
  DAEMON_DETACH_SEQUENCE,
  'ascii',
)
