/**
 * Debug log of the Agent SDK, written when DEBUG_CLAUDE_AGENT_SDK is set.
 */

import { randomUUID } from 'crypto'
import { appendFile, mkdir } from 'fs/promises'
import { join } from 'path'
import { getClaudeConfigHomeDir, isEnvTruthy } from './envUtils.js'

// null once initialization found logging disabled
let debugLogPath: string | null | undefined
let initPromise: Promise<void> | null = null

function initSdkDebugLog(): Promise<void> {
  if (initPromise) return initPromise
  if (!isEnvTruthy(process.env.DEBUG_CLAUDE_AGENT_SDK)) {
    debugLogPath = null
    initPromise = Promise.resolve()
    return initPromise
  }
  const debugDir = join(getClaudeConfigHomeDir(), 'debug')
  debugLogPath = join(debugDir, `sdk-${randomUUID()}.txt`)
  process.stderr.write(`SDK debug logs: ${debugLogPath}\n`)
  initPromise = mkdir(debugDir, { recursive: true })
    .then(() => {})
    .catch(() => {})
  return initPromise
}

/** Path of the SDK debug log, or null when SDK debugging is off. */
export function getSdkDebugLogPath(): string | null {
  void initSdkDebugLog()
  return debugLogPath ?? null
}

export function logForSdkDebugging(message: string): void {
  if (debugLogPath === null) return
  const timestamp = new Date().toISOString()
  const line = `${timestamp} ${message}\n`
  void initSdkDebugLog().then(() => {
    if (debugLogPath) void appendFile(debugLogPath, line).catch(() => {})
  })
}
