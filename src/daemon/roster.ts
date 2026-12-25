import { mkdir, readFile, rename } from 'fs/promises'
import { dirname } from 'path'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import { atomicWriteFile } from '../utils/atomicWrite.js'
import { getErrnoCode, isENOENT } from '../utils/errors.js'
import { logError } from '../utils/log.js'
import { jsonParse, jsonStringify } from '../utils/slowOperations.js'
import { getDaemonRosterPath } from './paths.js'
import {
  DAEMON_PROTOCOL_VERSION,
  type Roster,
  rosterSchema,
  SHORT_ID_RE,
} from './protocol.js'

function emptyRoster(): Roster {
  return {
    proto: DAEMON_PROTOCOL_VERSION,
    supervisorPid: process.pid,
    updatedAt: Date.now(),
    workers: {},
  }
}

/**
 * Read the roster. When it does not parse, an empty one with `parseFailed` is
 * returned and the file is moved aside; `silent` leaves it in place and logs
 * nothing.
 */
export async function readRoster(options?: {
  silent?: boolean
}): Promise<Roster & { parseFailed?: boolean }> {
  let raw: unknown
  try {
    raw = jsonParse(await readFile(getDaemonRosterPath(), 'utf8'))
  } catch (error) {
    if (isENOENT(error)) return emptyRoster()
    if (!options?.silent) {
      logError(error)
      logEvent('tengu_bg_roster_parse_failed', {
        orphaned: -1,
        quarantined: 1,
        errCode: (getErrnoCode(error) ??
          (error as Error)?.name) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      await quarantineRoster()
    }
    return { ...emptyRoster(), parseFailed: true }
  }
  const parsed = rosterSchema().safeParse(raw)
  if (parsed.success) return parsed.data
  if (!options?.silent) {
    const orphaned = countRawWorkers(raw),
      issue = parsed.error.issues[0]
    logError(
      new Error(
        `roster.json parse failed (orphaning ${orphaned} worker(s)): ${issue?.message}`,
      ),
    )
    logEvent('tengu_bg_roster_parse_failed', {
      orphaned,
      quarantined: 1,
      // Worker ids are left out of the path
      issuePath: issue?.path
        .map(segment =>
          typeof segment === 'string' && SHORT_ID_RE.test(segment)
            ? '*'
            : String(segment),
        )
        .join('.') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      issueCode:
        issue?.code as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    await quarantineRoster()
  }
  return { ...emptyRoster(), parseFailed: true }
}

/** Move a roster that does not parse to `roster.json.corrupt.<time>`. */
async function quarantineRoster(): Promise<void> {
  await rename(
    getDaemonRosterPath(),
    `${getDaemonRosterPath()}.corrupt.${Date.now()}`,
  ).catch(error => logError(error))
}

/** Number of workers in a roster that did not pass the schema. */
function countRawWorkers(raw: unknown): number {
  const workers =
    raw !== null && typeof raw === 'object'
      ? (raw as { workers?: unknown }).workers
      : undefined
  return workers !== null &&
    typeof workers === 'object' &&
    !Array.isArray(workers)
    ? Object.keys(workers).length
    : 0
}

async function writeRoster(roster: Roster): Promise<void> {
  const rosterPath = getDaemonRosterPath()
  await mkdir(dirname(rosterPath), { recursive: true, mode: 0o700 }).catch(
    () => {},
  )
  await atomicWriteFile(rosterPath, jsonStringify(roster, null, 2), 0o600)
}

/** Updates run one after another on this chain. */
let writeChain: Promise<unknown> = Promise.resolve()

/**
 * Apply `mutate` to the roster and write it back. A `mutate` that returns
 * nothing has changed the roster in place.
 */
export function updateRoster(
  mutate: (roster: Roster) => Roster | void,
): Promise<void> {
  const result = writeChain.then(async () => {
    const current = await readRoster()
    const next = (mutate(current) as Roster | undefined) ?? current
    next.supervisorPid = process.pid
    next.updatedAt = Date.now()
    await writeRoster(next)
  })
  writeChain = result.catch(() => {})
  return result
}
