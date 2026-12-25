// Side-effect import; no visible usage.
import '../bootstrap/state.js'
import '../constants/files.js'
import '../tools/BashTool/BashTool.js'
import '../tools/FileEditTool/types.js'
import '../tools/FileEditTool/utils.js'
import '../tools/FileWriteTool/FileWriteTool.js'
import '../tools/FileWriteTool/prompt.js'
import '../tools/NotebookEditTool/NotebookEditTool.js'
import './cleanupRegistry.js'
import './commitAttribution.js'
import './debug.js'
import './envUtils.js'
import './execFileNoThrow.js'
import './git.js'
import './model/model.js'
import './postCommitUnused.js'
import './sessionStorage.js'

// Only the session state factory and its singleton are visible in the
// external build. No use of the singleton is visible there.
function createSessionState() {
  return {
    fileContentCache: new Map(),
    turnBaselines: new Map(),
    dirtyAttributions: new Map(),
    gitStatusInFlight: new Map(),
    hooksRegistered: false,
  }
}

const sessionState = createSessionState()

export {}
