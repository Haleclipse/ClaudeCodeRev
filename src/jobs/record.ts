// Session state record module. Only its module dependencies are visible in
// the external build.
// Side-effect imports; no visible usage in this build.
import '../constants/figures.js'
import '../ink/ink.js'
import '../services/analytics/index.js'
import '../utils/execFileNoThrow.js'
import '../utils/git.js'
import '../services/teamMemorySync/secretScanner.js'
import '../utils/worktree.js'
import './state.js'
