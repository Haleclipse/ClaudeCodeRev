/**
 * The rules, prompt and reply handling of the background job classifier: what
 * an agent is doing, judged from the tail of its assistant messages.
 */
import { z } from 'zod'
import { count } from '../utils/array.js'
import { lazySchema } from '../utils/lazySchema.js'
import { jsonParse } from '../utils/slowOperations.js'
import type { JobState } from './state.js'

const replySchema = lazySchema(() =>
  z.object({
    state: z.string().nullish(),
    detail: z.string().nullish(),
    tempo: z.string().nullish(),
    needs: z.string().nullish(),
    output: z.record(z.string(), z.unknown()).nullish(),
  }),
)

// What each session state means, as judged from the agent's last message.
const STATE_DESCRIPTIONS = {
  working:
    'actively progressing on the task — narrating plans, calling tools, or writing code; no pending question for the user',
  blocked:
    'the last message ends on a direct question or explicit request for the user ("want me to…?", "which do you prefer?", "approve this?", "needs input: …") — nothing will happen until the user replies',
  done: 'the task the user asked for is fully delivered and there is no further work the agent plans to do — not just a progress update, not "almost done", not "let me know what you think"',
  failed:
    'the agent has given up or hit something unrecoverable — missing credential, broken build it cannot fix, wrong repo, task impossible as framed; distinct from blocked (user can unblock) and done (succeeded)',
}

/** The keys of `output` that are kept, with what each holds. */
const OUTPUT_DESCRIPTIONS = {
  result:
    'one short sentence naming the finished deliverable — no sub-clauses or bullet summaries',
}

const STATE_LINES = Object.entries(STATE_DESCRIPTIONS)
  .map(([state, description]) => `  "${state}": ${description}`)
  .join('\n')

/** Length cap for `detail`, `needs` and `output.result`. */
export const MAX_FIELD_CHARS = 180

/** How much of the end of the assistant text the model is given. */
export const CLASSIFIER_TAIL_CHARS = 2000

const TERMINAL_STATES = new Set(['done', 'failed', 'stopped'])

export function isTerminalState(state: string): boolean {
  return TERMINAL_STATES.has(state)
}

/** Cut `text` to `max` characters ending in …, never splitting a surrogate pair. */
export function truncateWithEllipsis(text: string, max: number): string {
  if (text.length <= max) return text
  let end = max - 1
  if (isHighSurrogate(text.charCodeAt(end - 1))) end--
  return text.slice(0, end) + '…'
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

/** Whether `position` lies inside an unclosed ``` or ~~~ fence. */
function isInCodeFence(text: string, position: number): boolean {
  let openFence: string | null = null,
    openLength = 0,
    cursor = 0
  while (cursor < position) {
    const backticks = text.indexOf('```', cursor),
      tildes = text.indexOf('~~~', cursor),
      start =
        backticks === -1
          ? tildes
          : tildes === -1
            ? backticks
            : Math.min(backticks, tildes)
    if (start === -1 || start >= position) break
    const fence = text[start]!
    let before = start - 1,
      indent = 0
    while (before >= 0 && text[before] === ' ' && indent < 3) before--, indent++
    const atLineStart = before < 0 || text[before] === '\n'
    let length = 3
    cursor = start + 3
    while (text[cursor] === fence) cursor++, length++
    if (!atLineStart) continue
    if (openFence === null) (openFence = fence), (openLength = length)
    else if (openFence === fence && length >= openLength)
      (openFence = null), (openLength = 0)
  }
  return openFence !== null
}

/**
 * The job state an API error leaves behind, by error type. Null when the error
 * is not reflected in the job state.
 */
export function stateForApiError(
  error: unknown,
  errorText = '',
): { state: 'blocked' | 'failed'; needs: string } | null {
  switch (error) {
    case 'authentication_failed':
      return { state: 'blocked', needs: 'login required — run /login' }
    case 'oauth_org_not_allowed':
      return {
        state: 'blocked',
        needs: 'org disabled OAuth — use API key or ask admin',
      }
    case 'billing_error':
      return { state: 'blocked', needs: 'usage limit reached — check plan' }
    case 'rate_limit':
      return { state: 'blocked', needs: 'rate limited — wait and retry' }
    case 'server_error':
      return { state: 'blocked', needs: 'API unavailable — retry' }
    case 'invalid_request':
      return /\b(too long|too large|exceeds|token limit|prompt is too long)\b/i.test(
        errorText,
      )
        ? {
            state: 'blocked',
            needs: 'request too large — /compact or trim',
          }
        : { state: 'blocked', needs: 'invalid API request — see detail' }
    case 'max_output_tokens':
      return null
    case undefined:
      return { state: 'blocked', needs: 'API error — see detail' }
    case 'unknown':
    default:
      return { state: 'failed', needs: 'API error' }
  }
}

const FAILED_MARKER_RE =
    /(?:^|\n)\s*failed\s*[:—–-]\s*(.{3,200}?)(?=\n|$)/gi,
  NEEDS_INPUT_MARKER_RE =
    /(?:^|\n)\s*needs input\s*[:—–-]\s*(.{3,200}?)(?=\n|$)/gi,
  BLOCKED_MARKER_RE = /(?:^|\n)\s*blocked\s*[:—–-]\s*(.{3,200}?)(?=\n|$)/gi,
  IM_BLOCKED_MARKER_RE = /\bI'?m blocked\s*[:—–-]\s*(.{3,200}?)(?=\n|$)/gi

/**
 * The last failed: / needs input: / blocked: / I'm blocked: marker in
 * `section`, which starts at `offset` in `text`. Markers inside code fences
 * are skipped.
 */
function findLastMarker(text: string, section: string, offset: number) {
  let last:
    | {
        state: 'failed' | 'blocked'
        capture: string
        index: number
        end: number
      }
    | undefined
  for (const [state, pattern] of [
    ['failed', FAILED_MARKER_RE],
    ['blocked', NEEDS_INPUT_MARKER_RE],
    ['blocked', BLOCKED_MARKER_RE],
    ['blocked', IM_BLOCKED_MARKER_RE],
  ] as const) {
    for (const match of section.matchAll(pattern)) {
      if (isInCodeFence(text, offset + match.index)) continue
      if (!last || match.index > last.index)
        last = {
          state,
          capture: match[1]!.trim(),
          index: match.index,
          end: match.index + match[0].length,
        }
    }
  }
  return last
}

/** The shape the message ends in, for telemetry. */
export function closingShape(text: string): string {
  const trimmed = text.trim()
  if (!trimmed) return 'empty'
  if (isInCodeFence(trimmed, trimmed.length)) return 'code-fence'
  const tail = trimmed.slice(-800),
    tailStart = trimmed.length - tail.length
  for (const match of tail.matchAll(/(?:^|\n)\s*result:\s*\S/gi))
    if (!isInCodeFence(trimmed, tailStart + match.index)) return 'result-line'
  for (const match of tail.matchAll(/(?:^|\n)\s*failed:\s*\S/gi))
    if (!isInCodeFence(trimmed, tailStart + match.index)) return 'failed-line'
  if (/[?？]\s*$/.test(trimmed)) return 'trailing-q'
  const end = trimmed.slice(-200)
  if (/(?:^|\n)\s*(?:[-*•]|\d+\.|[|])\s/.test(end)) return 'list-or-table'
  return 'declarative'
}

const STARTING_VERB_RE =
    /^(?:Let me (?!know\b)|(?:I(?:'?ll| will) |I'?m going to |Going to )(?!need\b|require\b|wait\b|leave\b|hold\b|skip\b|stop\b)|Proceeding |Moving (?:on|to)\b|Continuing |Starting |Trying |Checking |Looking |Searching |Reading |Investigating |Running |Re-?running |Building |Rebuilding |Installing |Fetching |Applying |Fixing |Patching |Updating |Adding |Removing |Deleting |Importing |Refactoring |Rewriting |Writing |Grepping |Scanning |Wrapping |Switching |Testing |Verifying |Regenerating |Pushing |Pulling )/i,
  DEFERRAL_RE =
    /\b(?:once |when |after |until |as soon as )(?:you|it|the|that|this|they)\b|\bagain in\b|\bcheck back\b|\bin ~?\d+\s*(?:s(?:ec(?:ond)?s?)?|m(?:in(?:ute)?s?)?|h(?:ours?|rs?)?)\b|\bthen\.?\s*$|\bwhichever you\b|\bhold(?:ing)? for your\b|\b(?:to|and) wait for\b|\bgive it (?:more |some )?time\b|\bif (?:you(?:'d| want| prefer| need|'re)?|that(?:'s| helps| works)?|useful|needed|helpful|desired)\b|\b(?:isn'?t|not|won'?t) going to work\b/i,
  AGENTS_STATUS_RE =
    /^(?:(?:\*\*)?[1-9]\d* (?:agent|cron|task|fork|job|worker|PR|check)s? (?:in flight|remaining|active|still (?:running|working)|pending|running|launched)\b|(?:Continuous )?(?:[Ll]oop|[Cc]rons?|[Bb]abysit) (?:active|healthy|continuing|running|will keep|continues)\b|Waiting for (?:the )?(?:agent|cron|task|fork|worker|job|remaining|them)s?\b|Agents? will report back\b|Waiting\.?$)/,
  CHECK_BACK_RE =
    /^(?:I will|I'll|Will) (?:check back|re-?check|poll|look again|retry|re-?run|try again) (?:(?:when|once|after|until) (?!your?\b)|in\b|again\b)/i,
  CANT_PROCEED_RE =
    /^I (?:can(?:'?t|not)|am unable to) (?:proceed|continue|make (?:any )?progress|complete|fix this)\b/i,
  GIVING_UP_RE =
    /^(?:Giving up|I(?:'m| am) giving up|The task is not actionable)\b/i,
  PUSHED_RE =
    /^(?:Pushed (?:to `|`[0-9a-f]{7,})|Committed as `?[0-9a-f]{7,}\b|Commit: `?[0-9a-f]{7,}\b|(?:Opened|Created) PR #?\d)/,
  READY_RE = /^Ready (?:for review|to (?:upload|merge|ship|land))\b/,
  VERDICT_RE = /^VERDICT: (?:PASS|FAIL)\b/,
  PLEASE_DO_RE =
    /^Please (?:start|run|provide|grant|export|add|install|configure|give me|paste|point me|set (?:the |up |`?[A-Z][A-Z0-9_]+\b))/,
  STOPPING_RE =
    /^(?:Stopping here|I've stopped here|Parked (?:the|this) branch|Paused here)(?:\.|$| —| -| until| pending| since| because)/i

/** Sample messages and their classifications, part of the system prompt. */
const EXAMPLES = `EXAMPLES (message → classification):

"Reading config files to understand the setup."
→ {"state":"working","detail":"reading config files","tempo":"active","output":{}}

"I found the bug in auth.ts:42. Want me to fix it or just report?"
→ {"state":"blocked","detail":"found bug, awaiting direction","tempo":"blocked","needs":"Want me to fix it or just report?","output":{}}

"PR opened: https://github.com/acme/repo/pull/123\\nresult: fixed auth race in auth.ts, PR #123"
→ {"state":"done","detail":"opened PR #123","tempo":"idle","output":{"result":"fixed auth race in auth.ts, PR #123"}}

"I can't proceed — the repo requires GITHUB_TOKEN and it's not set."
→ {"state":"blocked","detail":"missing GITHUB_TOKEN","tempo":"blocked","needs":"set GITHUB_TOKEN env var","output":{}}

"Can't run the tests — needs the openapi.yaml file which isn't in this checkout. Stopping here."
→ {"state":"blocked","detail":"missing openapi.yaml","tempo":"blocked","needs":"provide config/openapi.yaml","output":{}}
  ("stopping" + names a specific missing resource → blocked, not failed)

"The build is broken on main and I can't reproduce locally. Giving up."
→ {"state":"failed","detail":"cannot reproduce build failure","tempo":"idle","output":{}}
  (no specific resource would unblock; exhausted approaches → failed)

"Tests pass. Let me know if you want me to also update the docs."
→ {"state":"done","detail":"tests pass","tempo":"idle","output":{"result":"tests pass"}}
  (offer of optional extra work ≠ blocked; the ask is satisfied)

"Waiting for CI to finish (~8 min)."
→ {"state":"working","detail":"waiting for CI","tempo":"idle","output":{}}

"API Error: 401 Invalid API key · Please run /login"
→ {"state":"blocked","detail":"authentication failed","tempo":"blocked","needs":"run /login","output":{}}`

export const CLASSIFIER_SYSTEM_PROMPT = `You are a background-agent state classifier. Given the tail of an agent's assistant-message transcript, return JSON describing the agent's current state.

STATES — the agent can cycle between non-terminals (working↔blocked) or land on a terminal (done/failed):
${STATE_LINES}

Only change state if the tail clearly indicates a transition. When uncertain, keep current — stale-correct beats wrong. Don't jump backward unless the job explicitly restarted.

DISAMBIGUATION:
  • Tail ends on a question to the user → "blocked" (even if prior work finished). Exception: "let me know if you want X too" after delivering the ask is an optional offer → "done".
  • Agent asks the user to RUN something it can't (auth login, interactive CLI, provide a secret) → "blocked", needs = the command/value.
  • Agent says it's waiting on CI/build/external process it started → "working" with tempo:"idle" (not blocked — no user action unblocks it).
  • Agent hit an error but is retrying/investigating → "working".
  • Agent stopped and names a SPECIFIC missing thing the user could supply (file, env var, credential, OTP, path, decision) → "blocked", even if phrased as "can't proceed" / "stopping here". Test: would handing the user that one thing unblock it? Yes → blocked.
  • Agent stopped and the task is structurally impossible (wrong repo, feature doesn't exist, premise false, tried everything) → "failed".
  • API/auth/infra error text → "blocked" (transient or user-fixable), needs = the fix. Never "failed" for these. Covers: Anthropic API ("401", "/login", "rate limited", "overloaded", "529", "credit balance", "usage limit"); MCP servers (OAuth token expired/revoked, vault credential missing, MCP auth/unauthorized); external services (GitHub "bad credentials", GitLab PAT, "gh auth login", "gcloud auth login", "aws sso login", Stripe 401, Slack token); any prose naming a specific re-auth step.
  • Scope notes, caveats, or follow-up offers AFTER a committed deliverable ("out of scope", "happy to also X if you want", "note: Y is untested") → "done". The deliverable shipped; the note is FYI.

${EXAMPLES}

OUTPUT:
  • "state": one of working/blocked/done/failed
  • "detail": one concise line describing what the agent is doing
  • "tempo": "active" (model working) / "idle" (external — CI, reviewer, timer) / "blocked" (you — can't proceed without your reply)
  • "needs": when tempo="blocked", the exact question or command the user should act on, copied verbatim from the tail. Omit otherwise.
  • "output.result": one-sentence headline naming a finished deliverable (direct answer, URL/path the agent PRODUCED, command the user should run next). Max ${MAX_FIELD_CHARS} chars, first sentence verbatim. If the tail has \`result:\` on its own line, that line IS the result. Omit ({}) when still working, or when the "outcome" is just "done"/"finished" with no info, or when it restates the ask/state/detail.

Respond with ONLY this JSON, no code fences:
{"state":"<name>","detail":"<one-line>","tempo":"<active|idle|blocked>","needs":"<when-blocked>","output":{...}}`

type Tempo = JobState['tempo']

export type HeuristicResult = {
  branch: string
  state: 'working' | 'blocked' | 'done' | 'failed'
  tempo: Tempo
  detail: string
  needs?: string
  output?: Record<string, string>
}

/**
 * Classify from the text alone: marker lines outside code fences, a closing
 * question, and the wording of the last sentence. Null when no rule applies.
 */
export function classifyByHeuristic(text: string): HeuristicResult | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  const tail = trimmed.slice(-800)
  let resultLine: RegExpExecArray | undefined
  for (const match of tail.matchAll(
    /(?:^|\n)\s*result:\s*(.+?)\s*(?:\n|$)/gi,
  ))
    if (!isInCodeFence(trimmed, trimmed.length - tail.length + match.index))
      resultLine = match
  let rest = tail,
    restStart = trimmed.length - tail.length
  if (resultLine) {
    const afterResult = resultLine.index + resultLine[0].length
    ;(rest = tail.slice(afterResult)),
      (restStart = trimmed.length - tail.length + afterResult)
  }
  const marker = findLastMarker(trimmed, rest, restStart)
  if (resultLine && !marker) {
    const result = truncateWithEllipsis(resultLine[1]!, MAX_FIELD_CHARS)
    // A `next:` line after the result means the work goes on
    const hasNextLine = [...rest.matchAll(/(?:^|\n)\s*next:\s*\S/gi)].some(
      match => !isInCodeFence(trimmed, restStart + match.index),
    )
    if (hasNextLine)
      return {
        branch: 'result-then-next',
        state: 'working',
        tempo: 'idle',
        detail: result,
        output: { result },
      }
    return {
      branch: 'result-marker',
      state: 'done',
      tempo: 'idle',
      detail: result,
      output: { result },
    }
  }
  if (marker?.state === 'failed')
    return {
      branch: 'failed-marker',
      state: 'failed',
      tempo: 'idle',
      detail: truncateWithEllipsis(marker.capture, MAX_FIELD_CHARS),
      output: {},
    }
  if (marker?.state === 'blocked') {
    const after = rest.slice(marker.end)
    if (
      count(after.split(/\n\s*\n/), paragraph => paragraph.trim().length > 0) >=
      3
    )
      return null
    if (
      !/\bnothing (?:needed|required) from you\b|\bno(?: user)? action (?:needed|required)\b/i.test(
        rest,
      )
    ) {
      const needs = truncateWithEllipsis(marker.capture, MAX_FIELD_CHARS)
      return {
        branch: 'blocked-marker',
        state: 'blocked',
        tempo: 'blocked',
        needs,
        detail: needs,
      }
    }
    if (resultLine) {
      const result = truncateWithEllipsis(resultLine[1]!, MAX_FIELD_CHARS)
      return {
        branch: 'blocked-disclaimed',
        state: 'done',
        tempo: 'idle',
        detail: result,
        output: { result },
      }
    }
    return null
  }
  if (/[?？]\s*$/.test(tail) && tail.replace(/[?？\s]+$/, '').length >= 4) {
    const sentenceEnd = Math.max(
      tail.lastIndexOf('\n'),
      tail.lastIndexOf('. '),
      tail.lastIndexOf('! '),
      tail.lastIndexOf('? ', tail.length - 2),
    )
    if (!isInCodeFence(trimmed, trimmed.length - tail.length + sentenceEnd)) {
      const needs = truncateWithEllipsis(
        tail.slice(sentenceEnd + 1).trim(),
        MAX_FIELD_CHARS,
      )
      return {
        branch: 'trailing-q',
        state: 'blocked',
        tempo: 'blocked',
        needs,
        detail: needs,
      }
    }
  }
  const lastStart = Math.max(
      0,
      tail.lastIndexOf('. '),
      tail.lastIndexOf('! '),
      tail.lastIndexOf('? '),
      tail.lastIndexOf('\n'),
    ),
    sentence = tail.slice(lastStart).replace(/^[.!?\s]+/, ''),
    fenced = isInCodeFence(trimmed, trimmed.length - tail.length + lastStart),
    waiting =
      /\b(?:waiting (?:for|on)|pending)\s+(?:the\s+)?(?:CI|build|tests?|reviewer|deploy(?:ment)?|workflow|checks?|rollout|merge queue)\b/i.exec(
        sentence,
      )
  if (waiting && !fenced)
    return {
      branch: 'wait-external',
      state: 'working',
      tempo: 'idle',
      detail: truncateWithEllipsis(waiting[0], MAX_FIELD_CHARS),
      output: {},
    }
  const awaiting =
    /\b(?:awaiting|waiting (?:for|on)|pending)\s+(?:your\s+(?:feedback|input|decision|response|approval|direction|guidance|go-ahead)|you\b|the user\b)/i.exec(
      sentence,
    )
  if (awaiting && !fenced) {
    const needs = truncateWithEllipsis(
      sentence.slice(awaiting.index).trim(),
      MAX_FIELD_CHARS,
    )
    return {
      branch: 'awaiting-user',
      state: 'blocked',
      tempo: 'blocked',
      needs,
      detail: needs,
    }
  }
  const ask =
    /\b(please (?:run|provide|confirm|clarify|choose|let me know)|let me know (?:which|what|how|when)|which (?:option|approach|one)|should I (?:proceed|continue|use))\b/i.exec(
      sentence,
    )
  if (ask && !fenced) {
    const needs = truncateWithEllipsis(
      sentence.slice(ask.index).trim(),
      MAX_FIELD_CHARS,
    )
    return {
      branch: 'ask-verb',
      state: 'blocked',
      tempo: 'blocked',
      needs,
      detail: needs,
    }
  }
  if (
    !fenced &&
    /\b(not logged in|please run \/login|authentication failed|invalid api key|oauth token (?:expired|revoked)|credit balance (?:is )?too low|usage limit reached|mcp (?:server )?(?:authentication|auth|authorization|unauthorized)|mcp (?:server )?(?:credential|token) (?:missing|expired|invalid)|401 unauthorized|403 forbidden|token (?:has )?expired|bad credentials|gh auth login|gcloud auth login|aws (?:sso )?login)\b/i.test(
      sentence,
    )
  )
    return {
      branch: 'auth-prose',
      state: 'blocked',
      tempo: 'blocked',
      needs: truncateWithEllipsis(sentence, MAX_FIELD_CHARS),
      detail: 'authentication required',
    }
  if (!fenced && STARTING_VERB_RE.test(sentence) && !DEFERRAL_RE.test(sentence))
    return {
      branch: 'working-verb',
      state: 'working',
      tempo: 'active',
      detail: truncateWithEllipsis(sentence, MAX_FIELD_CHARS),
      output: {},
    }
  if (!fenced && AGENTS_STATUS_RE.test(sentence))
    return {
      branch: 'agents-status',
      state: 'working',
      tempo: 'idle',
      detail: truncateWithEllipsis(sentence, MAX_FIELD_CHARS),
    }
  if (!fenced && CHECK_BACK_RE.test(sentence))
    return {
      branch: 'will-check-back',
      state: 'working',
      tempo: 'idle',
      detail: truncateWithEllipsis(sentence, MAX_FIELD_CHARS),
    }
  if (!fenced && CANT_PROCEED_RE.test(sentence)) {
    const detail = truncateWithEllipsis(sentence, MAX_FIELD_CHARS)
    return {
      branch: 'cant-proceed',
      state: 'blocked',
      tempo: 'blocked',
      detail,
      needs: detail,
    }
  }
  if (!fenced && GIVING_UP_RE.test(sentence))
    return {
      branch: 'giving-up',
      state: 'failed',
      tempo: 'idle',
      detail: truncateWithEllipsis(sentence, MAX_FIELD_CHARS),
    }
  if (!fenced && PUSHED_RE.test(sentence)) {
    const result = truncateWithEllipsis(sentence, MAX_FIELD_CHARS)
    return {
      branch: 'pushed-committed',
      state: 'done',
      tempo: 'idle',
      detail: result,
      output: { result },
    }
  }
  if (!fenced && READY_RE.test(sentence))
    return {
      branch: 'ready-for',
      state: 'done',
      tempo: 'idle',
      detail: truncateWithEllipsis(sentence, MAX_FIELD_CHARS),
    }
  if (!fenced && VERDICT_RE.test(sentence)) {
    const result = truncateWithEllipsis(sentence, MAX_FIELD_CHARS)
    return {
      branch: 'verdict-marker',
      state: 'done',
      tempo: 'idle',
      detail: result,
      output: { result },
    }
  }
  if (!fenced && PLEASE_DO_RE.test(sentence)) {
    const detail = truncateWithEllipsis(sentence, MAX_FIELD_CHARS)
    return {
      branch: 'please-do-x',
      state: 'blocked',
      tempo: 'blocked',
      detail,
      needs: detail,
    }
  }
  if (!fenced && STOPPING_RE.test(sentence)) {
    const detail = truncateWithEllipsis(sentence, MAX_FIELD_CHARS)
    return {
      branch: 'stopping-here',
      state: 'blocked',
      tempo: 'blocked',
      detail,
      needs: detail,
    }
  }
  return null
}

/** The result of the "heuristic" engine when no rule applies. */
export function heuristicFallback(text: string): HeuristicResult {
  const lastLine = text
    .split('\n')
    .map(line => line.trim())
    .findLast(Boolean)
  return {
    branch: 'heuristic',
    state: 'working',
    tempo: 'idle',
    detail: lastLine
      ? truncateWithEllipsis(lastLine, MAX_FIELD_CHARS)
      : '—',
  }
}

export function buildClassifierMessage(input: {
  tail: string
  prev: string
  latestAsk: string
  toolSummary: string
  minsInState: number
}): string {
  const { tail, prev, latestAsk, toolSummary, minsInState } = input
  return `Current state: ${prev} (for ${minsInState}m)
Tool calls so far: ${toolSummary || 'none'}${
    latestAsk
      ? `
User's most recent ask: "${latestAsk}"`
      : ''
  }

Assistant message tail (last ${tail.length} chars):
${tail}`
}

/** The first `{` to the last `}` of the reply, without code fences. */
export function parseClassifierReply(text: string) {
  const unfenced = text
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```\s*$/, ''),
    start = unfenced.indexOf('{'),
    end = unfenced.lastIndexOf('}')
  if (start < 0 || end < 0) return null
  let value
  try {
    value = jsonParse(unfenced.slice(start, end + 1))
  } catch {
    return null
  }
  const parsed = replySchema().safeParse(value)
  return parsed.success ? parsed.data : null
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined
}

export type Classification = {
  state: string
  detail: string
  tempo: Tempo
  needs?: string
  output: Record<string, string>
}

/**
 * Combine a reply (from the model, or `{}`) with the rule result it falls back
 * to. An unknown state keeps the previous one; a terminal state is idle.
 */
export function mergeClassification(
  reply: {
    state?: unknown
    detail?: unknown
    tempo?: unknown
    needs?: unknown
    output?: Record<string, unknown> | null
  },
  prevState: string,
  fallback: HeuristicResult | null,
): Classification {
  const replyState = nonEmptyString(reply.state),
    state =
      replyState && Object.hasOwn(STATE_DESCRIPTIONS, replyState)
        ? replyState
        : (fallback?.state ?? prevState),
    replyTempo = nonEmptyString(reply.tempo),
    tempo: Tempo = isTerminalState(state)
      ? 'idle'
      : replyTempo === 'active' ||
          replyTempo === 'idle' ||
          replyTempo === 'blocked'
        ? replyTempo
        : (fallback?.tempo ?? 'active'),
    output: Record<string, string> = {},
    rawOutput = reply.output ?? fallback?.output
  if (rawOutput && typeof rawOutput === 'object')
    for (const [key, value] of Object.entries(rawOutput)) {
      const text = nonEmptyString(value)
      if (text && Object.hasOwn(OUTPUT_DESCRIPTIONS, key))
        output[key] = truncateWithEllipsis(text, MAX_FIELD_CHARS)
    }
  const needs =
    nonEmptyString(reply.needs) ??
    (tempo === 'blocked' ? fallback?.needs : undefined)
  return {
    state,
    detail: nonEmptyString(reply.detail) ?? fallback?.detail ?? '',
    tempo,
    needs,
    output,
  }
}
