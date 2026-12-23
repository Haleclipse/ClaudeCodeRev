// Session state record module. Only its module dependencies are visible in
// the external build.
// Side-effect imports; no visible usage in this build.
import '../daemon/attach.js'
import '../daemon/protocol.js'
import '../ink/ink.js'
import '../services/analytics/index.js'
import '../utils/git.js'
import '../services/teamMemorySync/secretScanner.js'
import '../utils/truncate.js'
import '../utils/worktree.js'
import './state.js'

/** Written into a job directory on attach; the session then generates a recap. */
export const RECAP_TRIGGER_FILE = 'recap.trigger'
