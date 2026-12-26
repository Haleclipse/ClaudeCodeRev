// Stop the background session this process runs: /stop, typed or sent through
// Remote Control.
import { getSessionId } from '../bootstrap/state.js'
import { buildDetachSequence } from '../daemon/protocol.js'
import { logFeatureOk } from '../services/analytics/featureHealth.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import { isBgSession, isDaemonBgBackend } from '../utils/concurrentSessions.js'
import { gracefulShutdown } from '../utils/gracefulShutdown.js'
import { logError } from '../utils/log.js'
import { isSettledJob, readJobState, writeJobState } from './state.js'

function getCurrentJobDir(): string | undefined {
  return process.env.CLAUDE_JOB_DIR
}

/** Mark an unsettled job stopped and exit; the transcript is kept. */
export async function stopBackgroundSession(
  source: 'stop_command' | 'bridge',
): Promise<void> {
  logEvent('tengu_bg_agent_action', {
    action:
      'stop' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    source:
      source as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    jobSessionId:
      getSessionId() as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
  const jobDir = getCurrentJobDir()
  if (isBgSession() && jobDir) {
    const now = new Date().toISOString()
    const state = await readJobState(jobDir)
    if (state && !isSettledJob(state)) {
      await writeJobState(jobDir, {
        ...state,
        state: 'stopped',
        detail: 'stopped from session',
        tempo: 'idle',
        needs: undefined,
        block: undefined,
        inFlight: undefined,
        updatedAt: now,
        firstTerminalAt: state.firstTerminalAt ?? now,
      }).catch(logError)
    }
    // Detach the attached client, which prints the message
    if (isDaemonBgBackend()) {
      process.stdout.write(buildDetachSequence('Session stopped.'))
    }
  }
  logFeatureOk('job_stop_self')
  return gracefulShutdown(0, 'prompt_input_exit', { suppressResumeHint: true })
}
