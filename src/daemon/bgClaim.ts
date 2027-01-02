// The claim of a spare: what it is told to become, how it waits for that, and
// how it takes it on.

import { createServer } from 'net'
import {
  resetStartTime,
  setCwdState,
  setOriginalCwd,
  setProjectRoot,
  switchSession,
} from '../bootstrap/state.js'
import { asSessionId } from '../types/ids.js'
import { canonicalizePath } from '../utils/sessionStoragePortable.js'
import { jsonParse } from '../utils/slowOperations.js'
import { markWarmSpareClaimed } from '../utils/telemetry/remoteStartupTiming.js'

/** What a spare is told to become, sent as one line of JSON. */
export type ClaimMessage = {
  cwd: string
  env: Record<string, string | undefined>
  argv: string[]
  sessionId?: string
}

/**
 * Listen on the claim socket until one line of JSON arrives. `onListening` runs
 * once the server listens; if it throws, the wait fails.
 */
export function receiveClaim(
  sockPath: string,
  onListening?: () => void,
): Promise<ClaimMessage> {
  return new Promise((resolve, reject) => {
    const fail = (error: unknown) => {
      server.close()
      reject(error)
    }
    const server = createServer(socket => {
      let buffer = ''
      socket.setEncoding('utf8')
      socket.on('data', chunk => {
        buffer += chunk
        const newline = buffer.indexOf('\n')
        if (newline < 0) return
        server.close()
        try {
          resolve(jsonParse(buffer.slice(0, newline)) as ClaimMessage)
        } catch (error) {
          reject(error)
        }
      })
      socket.on('error', fail)
    })
    server.on('error', fail)
    if (onListening) {
      server.once('listening', () => {
        try {
          onListening()
        } catch (error) {
          fail(error)
        }
      })
    }
    server.listen(sockPath)
  })
}

/** Become the claimed session and run the CLI. */
export async function applyClaim(
  claim: ClaimMessage,
  mainModule: Promise<typeof import('../main.js')>,
): Promise<void> {
  const cwd = await canonicalizePath(claim.cwd)
  process.chdir(cwd)
  setOriginalCwd(cwd)
  setProjectRoot(cwd)
  setCwdState(cwd)
  if (claim.sessionId) switchSession(asSessionId(claim.sessionId))
  resetStartTime()
  markWarmSpareClaimed()
  Object.assign(process.env, claim.env)
  process.argv = [process.argv[0]!, process.argv[1]!, ...claim.argv]
  const { main } = await mainModule
  await main()
}
