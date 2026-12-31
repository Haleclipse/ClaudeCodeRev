import { readFile, stat } from 'fs/promises'
import {
  logFeatureBad,
  logFeatureOk,
} from '../../services/analytics/featureHealth.js'
import { firstPartyApi } from '../../services/http/firstParty.js'
import { isPolicyAllowed } from '../../services/policyLimits/index.js'
import type { Message } from '../../types/message.js'
import { buildChunkedContentPayload } from '../../utils/chunkedJsonPayload.js'
import { logForDebugging } from '../../utils/debug.js'
import { classifyAxiosError, errorMessage } from '../../utils/errors.js'
import { getHead } from '../../utils/git.js'
import { getUserAgent, withOAuth401Retry } from '../../utils/http.js'
import { normalizeMessagesForAPI } from '../../utils/messages.js'
import { isEssentialTrafficOnly } from '../../utils/privacyLevel.js'
import {
  redact,
  redactObject,
} from '../../utils/redact.js'
import { getTranscriptPath } from '../../utils/sessionPaths.js'
import {
  extractAgentIdsFromMessages,
  loadSubagentTranscripts,
  MAX_TRANSCRIPT_READ_BYTES,
} from '../../utils/sessionStorage.js'
import { jsonParse, jsonStringify } from '../../utils/slowOperations.js'

// Fields serialized element by element (arrays) and entry by entry (objects of
// arrays) when building the request body
const TRANSCRIPT_ARRAY_FIELDS = new Set(['transcript'])
const TRANSCRIPT_RECORD_FIELDS = new Set(['subagentTranscripts'])

type TranscriptShareResult = {
  success: boolean
  transcriptId?: string
  errorCode?: string
}

export type TranscriptShareTrigger =
  | 'bad_feedback_survey'
  | 'good_feedback_survey'
  | 'frustration'
  | 'memory_survey'

export async function submitTranscriptShare(
  messages: Message[],
  trigger: TranscriptShareTrigger,
  appearanceId: string,
): Promise<TranscriptShareResult> {
  if (isEssentialTrafficOnly()) {
    logFeatureBad('feedback_transcript_share', 'essential_traffic_only')
    return { success: false, errorCode: 'essential_traffic_only' }
  }
  if (!isPolicyAllowed('allow_product_feedback')) {
    logFeatureBad('feedback_transcript_share', 'policy_blocked')
    return { success: false, errorCode: 'policy_blocked' }
  }
  try {
    logForDebugging('Collecting transcript for sharing', { level: 'info' })

    const transcript = normalizeMessagesForAPI(messages)

    // Collect subagent transcripts
    const agentIds = extractAgentIdsFromMessages(messages)
    const [subagentTranscripts, commitSha] = await Promise.all([
      loadSubagentTranscripts(agentIds),
      getHead(),
    ])

    // Read raw JSONL transcript (with size guard to prevent OOM)
    let rawTranscriptJsonl: string | undefined
    try {
      const transcriptPath = getTranscriptPath()
      const { size } = await stat(transcriptPath)
      if (size <= MAX_TRANSCRIPT_READ_BYTES) {
        rawTranscriptJsonl = await readFile(transcriptPath, 'utf-8')
      } else {
        logForDebugging(
          `Skipping raw transcript read: file too large (${size} bytes)`,
          { level: 'warn' },
        )
      }
    } catch {
      // File may not exist
    }

    // Redact the raw JSONL line by line; a line that does not parse is
    // redacted as plain text
    const redactedTranscriptJsonl = rawTranscriptJsonl
      ?.split('\n')
      .map(line => {
        if (!line) return line
        try {
          return jsonStringify(redactObject(jsonParse(line)))
        } catch {
          return redact(line)
        }
      })
      .join('\n')

    const data = {
      ...redactObject({
        trigger,
        version: MACRO.VERSION,
        platform: process.platform,
        commitSha: commitSha || null,
        transcript,
        subagentTranscripts:
          Object.keys(subagentTranscripts).length > 0
            ? subagentTranscripts
            : undefined,
      }),
      rawTranscriptJsonl: redactedTranscriptJsonl,
    }

    const body = buildChunkedContentPayload(
      data,
      TRANSCRIPT_ARRAY_FIELDS,
      TRANSCRIPT_RECORD_FIELDS,
      {
        extraOuterFields: { appearance_id: appearanceId },
      },
    )

    const response = await withOAuth401Retry(() =>
      firstPartyApi.post<{ transcript_id?: string }>(
        '/api/claude_code_shared_session_transcripts',
        body,
        {
          timeout: 30000,
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': getUserAgent(),
          },
        },
      ),
    )
    if (!response.ok) {
      switch (response.reason) {
        case 'essential-traffic-only':
          logFeatureBad('feedback_transcript_share', 'essential_traffic_only')
          return { success: false, errorCode: 'essential_traffic_only' }
        case 'data-residency':
          logFeatureBad('feedback_transcript_share', 'data_residency')
          return { success: false, errorCode: 'data_residency' }
        case 'no-auth':
          logFeatureBad('feedback_transcript_share', 'auth_unavailable')
          return { success: false, errorCode: 'auth_unavailable' }
      }
    }

    if (response.status === 200 || response.status === 201) {
      logForDebugging('Transcript shared successfully', { level: 'info' })
      logFeatureOk('feedback_transcript_share')
      return {
        success: true,
        transcriptId: response.data?.transcript_id,
      }
    }

    const errorCode = `http_${response.status}`
    logFeatureBad('feedback_transcript_share', errorCode)
    return { success: false, errorCode }
  } catch (err) {
    logForDebugging(errorMessage(err), {
      level: 'error',
    })
    const errorCode = getShareErrorCode(err)
    logFeatureBad('feedback_transcript_share', errorCode)
    return { success: false, errorCode }
  }
}

/** Error code of a share that threw. */
function getShareErrorCode(error: unknown): string {
  if (error instanceof RangeError) return 'payload_range_error'
  const { kind, status } = classifyAxiosError(error)
  switch (kind) {
    case 'timeout':
    case 'network':
      return kind
    case 'auth':
    case 'http':
      if (status !== undefined) return `http_${status}`
      return (error as { code?: string }).code?.toLowerCase() ?? 'no_response'
    case 'other':
      return 'exception'
  }
}
