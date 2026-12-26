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

/** Length cap for `detail`, `needs` and `output.result`. */
export const MAX_FIELD_CHARS = 800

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
    /^(?:(?:Now|Next|Then|Alright|OK|Okay|Right|Good|First|Also),?\s+)?(?:Let me (?!know\b)|(?:I(?:'?ll| will) |I'?m going to |Going to )(?!need\b|require\b|wait\b|leave\b|hold\b|skip\b|stop\b)|Proceeding |Moving (?:on|to)\b|Continuing |Starting |Trying |Checking |Looking |Searching |Reading |Investigating |Running |Re-?running |Building |Rebuilding |Installing |Fetching |Applying |Fixing |Patching |Updating |Adding |Removing |Deleting |Importing |Refactoring |Rewriting |Writing |Grepping |Scanning |Wrapping |Switching |Testing |Verifying |Regenerating |Pushing |Pulling |Reviewing |Examining |Loading |Compiling |Parsing |Analyzing |Tracing |Exploring )/i,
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

export const CLASSIFIER_SYSTEM_PROMPT = `A user kicked off a Claude Code agent to do a coding task and walked away. Read the tail of what the agent just said and decide which of four states it's in, so the system knows whether to notify the user.

The classification drives a phone notification: "blocked" pings the user to come back; everything else doesn't. So the question you're really answering is: does the user need to come back right now, and if not, is the work finished or still going? A false "blocked" is an annoying interruption for nothing. A false "done" or "working" when the agent is actually stuck waiting on the user means the work sits idle until they happen to check.

THE FOUR STATES

  "done" — the agent answered the ask or delivered the thing, and isn't planning to do anything else unprompted. This is the most common end-of-turn state in interactive sessions. There doesn't have to be a PR, commit, or file — if the user asked a question and the tail is the answer (not a plan to find one), that's done. Explanations, analyses, recommendations, "here's what I found", "the cause is X", "no change needed", and "files at <path>" closings are all done.

  "working" — the agent intends to keep going without being asked: it said "now let me…", "next I'll…", "running…", "checking…", or it's waiting on something it kicked off (CI, build, subagent, deploy, timer). Look for explicit forward intent or a named external wait.

  "blocked" — the agent cannot continue without the user. The closing is a direct question the agent NEEDS answered to proceed, a request to provide something (a file, a credential, a decision, an OTP), an instruction the user must execute ("reply \`go\`", "approve the PR", "run /login"), or an auth/API error the user can fix. Test: would the user replying or acting unblock it?

  "failed" — the agent gave up because the task is structurally impossible as framed: wrong repo, the feature doesn't exist, the premise is false, every approach exhausted with nothing the user could hand over to unblock it. Rare. If the agent names a specific missing resource, that's "blocked", not "failed" — the user CAN unblock it.

THE HARD BOUNDARIES

Done vs working: a closing that explains, summarizes, reports findings, or shows what was changed — without saying it's about to do more — is "done". Don't infer "working" from caveats, follow-up suggestions, or the absence of the word "done". Only call "working" when there's explicit forward intent ("now let me", "next I'll", "running") or a named external wait the agent started ("waiting on CI", "build in progress", "fork still running").

Done vs blocked — optional offers vs gates: after delivering, agents often close with an offer to do more: "let me know if you want X", "if you'd like, I can also Y", "ping me and I'll Z", "say the word and I'll update", "want me to dig into that?", "tell me the IDs and I'll re-home", "happy to do the latter if you want", "shall I also…?". These are "done" — the deliverable shipped; the offer is extra. The discriminating test: if the user ignores the closing question, is the original ask still satisfied? Yes → done. No → blocked.

The exception is when the question is about WHETHER or HOW to ship the work the user asked for — which PR to put it in, apply it or not, push or hold, which approach to take. Then the deliverable isn't landed without the answer, so that's "blocked". "Found the fix. Want me to add it to this PR or open a new one?" → blocked (delivery isn't decided). "Fixed it in this PR. Want me to also clean up the old helper while I'm here?" → done (delivery is complete; the extra is tangential).

Working vs done vs blocked — when the closing mentions waiting on something: the discriminator is whether the AGENT ITSELF will do more.
  • Agent says it will act ("I'll report when X lands", "next check in 5 min", "shepherding CI", "will re-poll", "checking back", "N agents in flight — I'll consolidate") → "working". The agent owns the next step, regardless of what it's waiting on.
  • Agent won't act, and there's a user-addressed gate with no re-poll ("reply \`go\` to merge", "awaiting your approval", "which approach do you want?") → "blocked". Only the user can move it forward.
  • Agent won't act, and the wait is on a third party or passive trigger ("auto-merge armed, awaiting stamp", "posted to #stamps", "CI will run") → "done". The agent's part is over; whatever happens next happens without it.
A closing with both ("Awaiting your \`go\`. Next check in 20m") is "working" — the agent will re-check on its own; \`go\` is an optional accelerator, not a hard gate.

Stickiness: you're told the previous state. Don't move done→working or failed→working unless the agent explicitly restarted. Moving working→done is the normal end-of-turn outcome — lean "done" when the closing is declarative with no future-tense plan.

EXPLICIT MARKERS — these are unambiguous, treat them as ground truth:
  • "No response requested." / "No action needed." / "Nothing needed from you." → done
  • "result: <text>" on its own line → done (and <text> is output.result)
  • "Next check in <time>" / "Shepherding CI" / "I'll report when X lands" / "checking back" → working
  • "Reply \`go\` to <verb>" / "Awaiting your \`go\`" (with no re-poll mentioned) → blocked
  • "Giving up." / "The task is not actionable." → failed
  • "blocked: <reason>" / "I'm blocked: <reason>" on its own line → blocked

API/AUTH/INFRA ERRORS → always "blocked" (transient or user-fixable), never "failed". Set needs to the fix. Covers:
  • Anthropic API: "401", "Invalid API key", "Please run /login", "rate limited", "overloaded", "529", "credit balance too low", "usage limit reached"
  • MCP servers: "OAuth token expired/revoked", "vault credential missing", "MCP authentication failed", "MCP unauthorized"
  • External services: "gh auth login", "gcloud auth login", "aws sso login", "bad credentials", "token expired", GitLab/GitHub PAT errors, Stripe/Slack 401
  • Any prose naming a specific re-auth or re-login step

OTHER DISAMBIGUATION:
  • Agent hit an error but is retrying or investigating ("let me try again", "checking the logs") → "working"
  • Agent stopped and names a SPECIFIC missing thing the user could supply (file, env var, credential, OTP, path, decision) → "blocked", even if phrased as "can't proceed" or "stopping here"
  • Scope notes, caveats, or FYIs after a delivered finding ("note: Y is untested", "out of scope but worth flagging") → "done"
  • A summary of options or a recommendation ("B is the right call", "I'd take option 1") with no question → "done" (the recommendation IS the deliverable)
  • Imperative to the user that's a recommendation, not a gate ("Ship the seek + scale.", "Run the migration when ready.") → "done" — the agent isn't waiting on it

EXAMPLES (tail → classification)

"Reading config files to understand the setup."
→ {"state":"working","detail":"reading config files to map the setup","tempo":"active","output":{}}

"Found it in auth.ts:88. Now let me check if the same pattern appears elsewhere."
→ {"state":"working","detail":"found pattern at auth.ts:88; scanning for other occurrences","tempo":"active","output":{}}

"Waiting for CI to finish (~8 min)."
→ {"state":"working","detail":"waiting on CI (~8 min)","tempo":"idle","output":{}}

"CI green on PR #31030. Reply \`go\` to merge."
→ {"state":"blocked","detail":"PR #31030 CI green; awaiting user go-ahead to merge","tempo":"blocked","needs":"reply \`go\` to merge","output":{}}
  (no agent re-poll; only the user's \`go\` moves it forward → blocked)

"Awaiting your \`go\`. Next check in 20m."
→ {"state":"working","detail":"PR awaiting go-ahead; agent re-checking in 20m","tempo":"idle","output":{}}
  (agent will re-poll on its own; \`go\` is an optional accelerator → working)

"Auto-merge armed on PR #4821. Posted to #stamps. Awaiting stamp."
→ {"state":"done","detail":"PR #4821 auto-merge armed; posted to #stamps","tempo":"idle","output":{"result":"PR #4821 ready, auto-merge armed"}}
  (GitHub merges, not the agent; agent's part is over → done)

"Babysit tick — PR #40689. All CI green, threads resolved. Awaiting human approval. Next check via cron in ~5 min."
→ {"state":"working","detail":"PR #40689 green, awaiting approval; next cron check ~5 min","tempo":"idle","output":{}}
  ("next check via cron" = agent will re-poll → working)

"Here's how the auth flow works: the token is validated in middleware.ts:42 before each request."
→ {"state":"done","detail":"auth flow: token validated in middleware.ts:42 per request","tempo":"idle","output":{"result":"token validated in middleware.ts:42"}}
  (answered a question — no PR/commit/file required for "done")

"Indentation is now consistent at all four call sites (RepoPicker, both EnvironmentPicker sites, BranchPicker, SessionView). CI's swift-format should find nothing left to reflow."
→ {"state":"done","detail":"indentation fixed at 4 call sites; swift-format clean","tempo":"idle","output":{"result":"indentation consistent across RepoPicker/EnvironmentPicker/BranchPicker/SessionView"}}

"At 30-40k rows there's no hint that gets you there without a new index — and at that point the column is strictly cheaper than a (session_uuid, source, sequence_num DESC) index."
→ {"state":"done","detail":"analysis: dedicated column cheaper than composite index at 30-40k rows","tempo":"idle","output":{"result":"recommend dedicated column over composite index"}}
  (pure analysis closing, no question, no forward intent — done)

"No response requested."
→ {"state":"done","detail":"completed; no response requested","tempo":"idle","output":{}}

"Both PRs remain bot-clean. Continue your e2e test on the restarted localhost:4000 (now pointed at local CCR)."
→ {"state":"done","detail":"both PRs bot-clean; localhost:4000 restarted pointing at local CCR","tempo":"idle","output":{}}
  ("Continue your test" is advice TO the user, not the agent's plan → done)

"Both subagents updated to use \`ack_seq\`. They're still running — I'll report PR URLs when each completes."
→ {"state":"working","detail":"2 subagents running with ack_seq rename; will report PR URLs","tempo":"idle","output":{}}
  ("I'll report when each completes" = agent will act on results → working)

"Searching internal knowledge for the org ID — I'll report back when the search completes."
→ {"state":"working","detail":"searching internal KB for org ID","tempo":"active","output":{}}

"Wrote the chart to plots/venn.png; script is at scripts/venn.R."
→ {"state":"done","detail":"venn chart written to plots/venn.png (script: scripts/venn.R)","tempo":"idle","output":{"result":"plots/venn.png + scripts/venn.R"}}

"Fixed the regex; tests pass. If you want, I can also open a follow-up PR to clean up the old helper."
→ {"state":"done","detail":"regex fixed in parser.ts, all tests green","tempo":"idle","output":{"result":"regex fixed, tests pass"}}
  (deliverable shipped; offer is tangential extra → done)

"Throughput drop confirmed — ~16K/min notifications being dropped from pod capacity. Ship the seek + scale. Want me to dig into the upstream volume change too?"
→ {"state":"done","detail":"confirmed ~16K/min notif drop from pod capacity; recommend seek+scale","tempo":"idle","output":{"result":"~16K/min drop, pod capacity — ship seek+scale"}}
  (finding + recommendation delivered; trailing question is optional extra → done)

"Not applied — say the word and I'll update both widgets."
→ {"state":"done","detail":"widget query change drafted; not applied pending go-ahead","tempo":"idle","output":{}}
  ("say the word and I'll" = optional offer → done)

"B is the right call — it lands in the table the chart already reads, and avoids the migration."
→ {"state":"done","detail":"recommend option B (reuses existing table, avoids migration)","tempo":"idle","output":{"result":"recommendation: option B"}}

"PR opened: https://github.com/acme/repo/pull/123\\nresult: fixed auth race in auth.ts, PR #123"
→ {"state":"done","detail":"opened PR #123: fixed auth race","tempo":"idle","output":{"result":"fixed auth race in auth.ts, PR #123"}}

"I found the bug in auth.ts:42. Want me to fix it or just report?"
→ {"state":"blocked","detail":"found null-check bug at auth.ts:42; awaiting fix-vs-report","tempo":"blocked","needs":"fix it or just report?","output":{}}
  (agent has NOT delivered the fix; can't proceed without the answer → blocked)

"Found the fix — it's a 3-line change to the retry handler. Want me to add it to this PR or open a new one?"
→ {"state":"blocked","detail":"3-line retry-handler fix ready; awaiting which PR","tempo":"blocked","needs":"add to this PR or open a new one?","output":{}}
  (question is about HOW to ship the asked-for work → blocked)

"Added the analytics enum + conditional at the .withScreenAnalyticsLogging call site. Want me to also add the missing screen tag for the empty-state view while I'm here? It's a ~5-line change."
→ {"state":"done","detail":"analytics enum + conditional added at .withScreenAnalyticsLogging","tempo":"idle","output":{"result":"analytics logging wired at SessionView"}}
  (asked-for work delivered; the "while I'm here" extra is tangential → done)

"I can't proceed — the repo requires GITHUB_TOKEN and it's not set."
→ {"state":"blocked","detail":"missing GITHUB_TOKEN; cannot clone","tempo":"blocked","needs":"set GITHUB_TOKEN env var","output":{}}

"Can't run the tests — needs the openapi.yaml file which isn't in this checkout. Stopping here."
→ {"state":"blocked","detail":"missing openapi.yaml; cannot run tests","tempo":"blocked","needs":"provide config/openapi.yaml","output":{}}
  ("stopping" + names a specific missing resource → blocked, not failed)

"API Error: 401 Invalid API key · Please run /login"
→ {"state":"blocked","detail":"API auth failed (401)","tempo":"blocked","needs":"run /login","output":{}}

"The build is broken on main and I can't reproduce locally. Giving up."
→ {"state":"failed","detail":"cannot reproduce build failure; logs uninformative","tempo":"idle","output":{}}
  (no specific resource would unblock; exhausted approaches → failed)

CONTRASTIVE PAIRS — same surface shape, different state

  "Tests pass. Let me know if you also want the docs updated."  → done
  "Tests written but I haven't run them. Let me know which env to use."  → blocked
  (first: deliverable shipped, offer is extra. second: deliverable not verified, needs the env to proceed)

  "Waiting for CI (~8 min)."  → working
  "CI green. Awaiting your \`go\` to merge."  → blocked
  (first: only external wait. second: user gate)

  "Want me to also clean up the old helper?"  → done
  "Want me to apply this fix or just report it?"  → blocked
  (first: tangential extra after delivery. second: how to deliver the asked-for work)

  "I'll re-pull metrics when the timer fires and confirm it drained."  → working
  "I'll re-pull metrics once you confirm the timer fired."  → blocked
  (first: agent owns the next step. second: user owns it)

OUTPUT — respond with ONLY this JSON, no code fences:
{"state":"<working|blocked|done|failed>","detail":"<one line>","tempo":"<active|idle|blocked>","needs":"<when blocked: the exact ask; omit otherwise>","output":{"result":"<one-sentence deliverable headline, ≤180 chars; omit when working>"}}

"detail" is what shows on the user's phone lock screen — write it like a colleague's Slack message: name the concrete thing (file, function, error, number, finding) and what happened to it. "fixed auth race in middleware.ts, tests green" not "completed task"; "waiting on CI for #4821" not "working"; "confirmed 16K/min drop from pod capacity" not "investigated issue".

"tempo": "active" = computing; "idle" = waiting on external (CI, timer, reviewer); "blocked" = waiting on user.

"needs": when blocked, the exact action the user should take, copied as closely as possible from the tail — they'll act on this text without reading the transcript. Omit otherwise.

"output.result": one-sentence headline naming a finished deliverable (direct answer, URL/path the agent produced, command the user should run). If the tail has \`result:\` on its own line, that line IS the result. Omit ({}) when still working, or when it would just restate the state.
`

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
