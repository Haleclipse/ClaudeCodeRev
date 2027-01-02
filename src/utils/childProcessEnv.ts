/**
 * Environment variables for the subprocesses Claude Code starts: shell
 * commands, hook, status line and subagent status line commands, and the file
 * suggestion command.
 */
import { getTraceparent } from './telemetry/sessionTracing.js'
import { getAiAgentName } from './userAgent.js'

export type ChildProcessEnvParams = {
  sessionId: string
  effortLevel?: string
  /** 'agent' for commands run through Shell.exec, 'harness' for the others */
  source: 'agent' | 'harness'
}

export function buildChildProcessEnv(
  params: ChildProcessEnvParams,
): Record<string, string> {
  const env: Record<string, string> = {
    CLAUDECODE: '1',
    CLAUDE_CODE_SESSION_ID: params.sessionId,
  }
  if (params.source === 'agent') env.AI_AGENT = getAiAgentName('agent')
  if (params.effortLevel !== undefined) env.CLAUDE_EFFORT = params.effortLevel
  // Trace context of the active span
  const traceparent = getTraceparent()
  if (traceparent !== undefined) env.TRACEPARENT = traceparent
  return env
}

/** The fields of a command's JSON input that its environment is built from. */
export type ChildEnvHookInput = {
  session_id: string
  effort?: { level: string }
}

/** The parameters for a command that receives `hookInput` on stdin. */
export function childEnvParamsFromHookInput(
  hookInput: ChildEnvHookInput,
): ChildProcessEnvParams {
  return {
    sessionId: hookInput.session_id,
    effortLevel: hookInput.effort?.level,
    source: 'harness',
  }
}
