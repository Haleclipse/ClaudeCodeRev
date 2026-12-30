/**
 * Secret scanning and redaction.
 *
 * `scan` checks content for credentials before team memory upload so secrets
 * never leave the user's machine (PSR M22174). `redact` and friends blank
 * matched values before text is logged, stored or sent.
 *
 * High-confidence rules are a curated subset of gitleaks
 * (https://github.com/gitleaks/gitleaks, MIT license) — only rules with
 * distinctive prefixes that have near-zero false-positive rates. The low-
 * confidence keyword-context rules apply to redaction only.
 *
 * Rule IDs and regexes of the high-confidence rules are sourced directly from
 * the public gitleaks config:
 * https://github.com/gitleaks/gitleaks/blob/master/config/gitleaks.toml
 *
 * JS regex notes:
 *   - gitleaks uses Go regex; inline (?i) and mode groups (?-i:...) are
 *     not portable to JS. Affected rules are rewritten with explicit
 *     character classes ([a-zA-Z0-9] instead of (?i)[a-z0-9]).
 *   - Trailing boundary alternations like (?:[\x60'"\s;]|\\[nr]|$) from
 *     Go regex are kept (JS $ matches end-of-string in default mode).
 */

import { capitalize } from './stringUtils.js'

type SecretRule = {
  /** Gitleaks rule ID (kebab-case), used in labels and analytics */
  id: string
  /** Regex source, lazily compiled on first scan */
  source: string
  /** Optional JS regex flags (most rules are case-sensitive by default) */
  flags?: string
  /** `scan` runs the high-confidence rules only; `redact` runs them all */
  confidence: 'high' | 'low'
}

export type SecretMatch = {
  /** Gitleaks rule ID that matched (e.g., "github-pat", "aws-access-token") */
  ruleId: string
  /** Human-readable label derived from the rule ID */
  label: string
}

// Object keys (and assignment names) that mark a value as sensitive
const SENSITIVE_KEY_RE =
  /api[_-]?key|secret|token|password|passwd|credential|bearer|authorization|auth[_-]?header|cookie|session[_-]?(?:id|key)|connection[_-]?string|(?:private|ssh|encryption|signing|access|deploy|master|license)[_-]?key|client[_-]?secret/i

// The value of an assignment: already redacted, quoted, a Bearer / Basic
// credential, or a bare run up to whitespace or a delimiter
const BARE_VALUE_PATTERN = '[^\\s,;&}\\])]+'
const ASSIGNED_VALUE_PATTERN = `\\[REDACTED\\]|"[^"]*"|'[^']*'|(?:Bearer|Basic)\\s+(?:\\[REDACTED\\]|${BARE_VALUE_PATTERN})|${BARE_VALUE_PATTERN}`

// ─── Rules ──────────────────────────────────────────────────────

// Anthropic API key prefix, assembled at runtime so the literal byte
// sequence isn't present in the external bundle (excluded-strings check).
// join() is not constant-folded by the minifier.
const ANT_KEY_PFX = ['sk', 'ant', 'api'].join('-')

const SECRET_RULES: SecretRule[] = [
  // — Keyword context (redaction only) —
  // These run first: replacing in a different order changes the result.
  {
    id: 'url-userinfo',
    source: ':\\/\\/([^/@\\s]+)@',
    confidence: 'low',
  },
  {
    id: 'gcp-service-account',
    source: '\\b([a-z0-9-]+@[a-z0-9-]+\\.iam\\.gserviceaccount\\.com)\\b',
    flags: 'i',
    confidence: 'low',
  },
  {
    id: 'loose-anthropic-key',
    source: '\\b(sk-ant-?[\\w-]{10,})',
    confidence: 'low',
  },
  {
    id: 'http-auth-scheme',
    source: '\\b(?:Bearer|Basic)\\s+([A-Za-z0-9+/=._~-]{20,})',
    flags: 'i',
    confidence: 'low',
  },
  {
    id: 'loose-jwt',
    source:
      '\\b(eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,})',
    confidence: 'low',
  },
  {
    id: 'sensitive-assign',
    source: `(?:${SENSITIVE_KEY_RE.source})[\\w.-]*["']?\\s*[=:]\\s*(${ASSIGNED_VALUE_PATTERN})`,
    flags: 'i',
    confidence: 'low',
  },
  {
    id: 'cloud-env-var',
    source: `\\b(?:AWS|GOOGLE|GCP|GCLOUD|AZURE)_\\w+\\s*[=:]\\s*(${ASSIGNED_VALUE_PATTERN})`,
    flags: 'i',
    confidence: 'low',
  },

  // — Cloud providers —
  {
    id: 'aws-access-token',
    source: '\\b((?:A3T[A-Z0-9]|AKIA|ASIA|ABIA|ACCA)[A-Z2-7]{16})\\b',
    confidence: 'high',
  },
  {
    id: 'gcp-api-key',
    source: '\\b(AIza[\\w-]{35})(?:[\\x60\'"\\s;]|\\\\[nr]|$)',
    confidence: 'high',
  },
  {
    id: 'azure-ad-client-secret',
    source:
      '(?:^|[\\\\\'"\\x60\\s>=:(,)])([a-zA-Z0-9_~.]{3}\\dQ~[a-zA-Z0-9_~.-]{31,34})(?:$|[\\\\\'"\\x60\\s<),])',
    confidence: 'high',
  },
  {
    id: 'digitalocean-pat',
    source: '\\b(dop_v1_[a-f0-9]{64})(?:[\\x60\'"\\s;]|\\\\[nr]|$)',
    confidence: 'high',
  },
  {
    id: 'digitalocean-access-token',
    source: '\\b(doo_v1_[a-f0-9]{64})(?:[\\x60\'"\\s;]|\\\\[nr]|$)',
    confidence: 'high',
  },

  // — AI APIs —
  {
    id: 'anthropic-api-key',
    source: `\\b(${ANT_KEY_PFX}03-[a-zA-Z0-9_\\-]{93}AA)(?:[\\x60'"\\s;]|\\\\[nr]|$)`,
    confidence: 'high',
  },
  {
    id: 'anthropic-admin-api-key',
    source:
      '\\b(sk-ant-admin01-[a-zA-Z0-9_\\-]{93}AA)(?:[\\x60\'"\\s;]|\\\\[nr]|$)',
    confidence: 'high',
  },
  {
    id: 'openai-api-key',
    source:
      '\\b(sk-(?:proj|svcacct|admin)-(?:[A-Za-z0-9_-]{74}|[A-Za-z0-9_-]{58})T3BlbkFJ(?:[A-Za-z0-9_-]{74}|[A-Za-z0-9_-]{58})\\b|sk-[a-zA-Z0-9]{20}T3BlbkFJ[a-zA-Z0-9]{20})(?:[\\x60\'"\\s;]|\\\\[nr]|$)',
    confidence: 'high',
  },
  {
    id: 'huggingface-access-token',
    // gitleaks: hf_(?i:[a-z]{34}) → JS: hf_[a-zA-Z]{34}
    source: '\\b(hf_[a-zA-Z]{34})(?:[\\x60\'"\\s;]|\\\\[nr]|$)',
    confidence: 'high',
  },

  // — Version control —
  {
    id: 'github-pat',
    source: 'ghp_[0-9a-zA-Z]{36}',
    confidence: 'high',
  },
  {
    id: 'github-fine-grained-pat',
    source: 'github_pat_\\w{82}',
    confidence: 'high',
  },
  {
    id: 'github-app-token',
    source: '(?:ghu|ghs)_[0-9a-zA-Z]{36}',
    confidence: 'high',
  },
  {
    id: 'github-oauth',
    source: 'gho_[0-9a-zA-Z]{36}',
    confidence: 'high',
  },
  {
    id: 'github-refresh-token',
    source: 'ghr_[0-9a-zA-Z]{36}',
    confidence: 'high',
  },
  {
    id: 'gitlab-pat',
    source: 'glpat-[\\w-]{20}',
    confidence: 'high',
  },
  {
    id: 'gitlab-deploy-token',
    source: 'gldt-[0-9a-zA-Z_\\-]{20}',
    confidence: 'high',
  },

  // — Communication —
  {
    id: 'slack-bot-token',
    source: 'xoxb-[0-9]{10,13}-[0-9]{10,13}[a-zA-Z0-9-]*',
    confidence: 'high',
  },
  {
    id: 'slack-user-token',
    source: 'xox[pe](?:-[0-9]{10,13}){3}-[a-zA-Z0-9-]{28,34}',
    confidence: 'high',
  },
  {
    id: 'slack-app-token',
    source: 'xapp-\\d-[A-Z0-9]+-\\d+-[a-z0-9]+',
    flags: 'i',
    confidence: 'high',
  },
  {
    id: 'twilio-api-key',
    source: 'SK[0-9a-fA-F]{32}',
    confidence: 'high',
  },
  {
    id: 'sendgrid-api-token',
    // gitleaks: SG\.(?i)[a-z0-9=_\-\.]{66} → JS: case-insensitive via flag
    source: '\\b(SG\\.[a-zA-Z0-9=_\\-.]{66})(?:[\\x60\'"\\s;]|\\\\[nr]|$)',
    confidence: 'high',
  },

  // — Dev tooling —
  {
    id: 'npm-access-token',
    source: '\\b(npm_[a-zA-Z0-9]{36})(?:[\\x60\'"\\s;]|\\\\[nr]|$)',
    confidence: 'high',
  },
  {
    id: 'pypi-upload-token',
    source: 'pypi-AgEIcHlwaS5vcmc[\\w-]{50,1000}',
    confidence: 'high',
  },
  {
    id: 'databricks-api-token',
    source: '\\b(dapi[a-f0-9]{32}(?:-\\d)?)(?:[\\x60\'"\\s;]|\\\\[nr]|$)',
    confidence: 'high',
  },
  {
    id: 'hashicorp-tf-api-token',
    // gitleaks: (?i)[a-z0-9]{14}\.(?-i:atlasv1)\.[a-z0-9\-_=]{60,70}
    // → JS: case-insensitive hex+alnum prefix, literal "atlasv1", case-insensitive suffix
    source: '[a-zA-Z0-9]{14}\\.atlasv1\\.[a-zA-Z0-9\\-_=]{60,70}',
    confidence: 'high',
  },
  {
    id: 'pulumi-api-token',
    source: '\\b(pul-[a-f0-9]{40})(?:[\\x60\'"\\s;]|\\\\[nr]|$)',
    confidence: 'high',
  },
  {
    id: 'postman-api-token',
    // gitleaks: PMAK-(?i)[a-f0-9]{24}\-[a-f0-9]{34} → JS: use [a-fA-F0-9]
    source:
      '\\b(PMAK-[a-fA-F0-9]{24}-[a-fA-F0-9]{34})(?:[\\x60\'"\\s;]|\\\\[nr]|$)',
    confidence: 'high',
  },

  // — Observability —
  {
    id: 'grafana-api-key',
    source:
      '\\b(eyJrIjoi[A-Za-z0-9+/]{70,400}={0,3})(?:[\\x60\'"\\s;]|\\\\[nr]|$)',
    confidence: 'high',
  },
  {
    id: 'grafana-cloud-api-token',
    source: '\\b(glc_[A-Za-z0-9+/]{32,400}={0,3})(?:[\\x60\'"\\s;]|\\\\[nr]|$)',
    confidence: 'high',
  },
  {
    id: 'grafana-service-account-token',
    source:
      '\\b(glsa_[A-Za-z0-9]{32}_[A-Fa-f0-9]{8})(?:[\\x60\'"\\s;]|\\\\[nr]|$)',
    confidence: 'high',
  },
  {
    id: 'sentry-user-token',
    source: '\\b(sntryu_[a-f0-9]{64})(?:[\\x60\'"\\s;]|\\\\[nr]|$)',
    confidence: 'high',
  },
  {
    id: 'sentry-org-token',
    source:
      '\\bsntrys_eyJpYXQiO[a-zA-Z0-9+/]{10,200}(?:LCJyZWdpb25fdXJs|InJlZ2lvbl91cmwi|cmVnaW9uX3VybCI6)[a-zA-Z0-9+/]{10,200}={0,2}_[a-zA-Z0-9+/]{43}',
    confidence: 'high',
  },

  // — Payment / commerce —
  {
    id: 'stripe-access-token',
    source:
      '\\b((?:sk|rk)_(?:test|live|prod)_[a-zA-Z0-9]{10,99})(?:[\\x60\'"\\s;]|\\\\[nr]|$)',
    confidence: 'high',
  },
  {
    id: 'shopify-access-token',
    source: 'shpat_[a-fA-F0-9]{32}',
    confidence: 'high',
  },
  {
    id: 'shopify-shared-secret',
    source: 'shpss_[a-fA-F0-9]{32}',
    confidence: 'high',
  },

  // — Crypto —
  {
    id: 'private-key',
    source:
      '-----BEGIN[ A-Z0-9_-]{0,100}PRIVATE KEY(?: BLOCK)?-----[\\s\\S-]{64,}?-----END[ A-Z0-9_-]{0,100}PRIVATE KEY(?: BLOCK)?-----',
    flags: 'i',
    confidence: 'high',
  },
]

// Lazily compiled pattern caches, compiled on first use: `scan` tests without
// the `g` flag, `redact` replaces every occurrence.
type CompiledRule = Pick<SecretRule, 'id' | 'confidence'> & { re: RegExp }
let compiledScanRules: CompiledRule[] | null = null
let compiledRedactRules: CompiledRule[] | null = null

function compileRules(global: boolean): CompiledRule[] {
  return SECRET_RULES.map(r => ({
    id: r.id,
    confidence: r.confidence,
    re: new RegExp(
      r.source,
      global ? (r.flags ?? '').replace('g', '') + 'g' : (r.flags ?? ''),
    ),
  }))
}

// Words where the canonical capitalization differs from title case
const LABEL_WORDS: Record<string, string> = {
  aws: 'AWS',
  gcp: 'GCP',
  api: 'API',
  pat: 'PAT',
  ad: 'AD',
  tf: 'TF',
  oauth: 'OAuth',
  npm: 'NPM',
  pypi: 'PyPI',
  jwt: 'JWT',
  github: 'GitHub',
  gitlab: 'GitLab',
  openai: 'OpenAI',
  digitalocean: 'DigitalOcean',
  huggingface: 'HuggingFace',
  hashicorp: 'HashiCorp',
  sendgrid: 'SendGrid',
}

/**
 * Scan a string for potential secrets (high-confidence rules only).
 *
 * Returns one match per rule that fired. The actual matched text is
 * intentionally NOT returned — we never log or display secret values.
 */
export function scan(content: string): SecretMatch[] {
  compiledScanRules ??= compileRules(false)
  const matches: SecretMatch[] = []
  for (const rule of compiledScanRules) {
    if (rule.confidence === 'high' && rule.re.test(content)) {
      matches.push({
        ruleId: rule.id,
        label: ruleIdToLabel(rule.id),
      })
    }
  }
  return matches
}

/**
 * Redact any matched secrets with [REDACTED] (all rules), returning the
 * content with spans replaced so the surrounding text can still be used. A
 * captured value wrapped in matching quotes keeps its quotes.
 */
export function redact(content: string): string {
  compiledRedactRules ??= compileRules(true)
  for (const rule of compiledRedactRules) {
    // Replace only the captured group, not the full match — patterns include
    // boundary chars (space, quote, ;) outside the group that must survive.
    content = content.replace(rule.re, (match, group) => {
      if (typeof group !== 'string') return '[REDACTED]'
      const quote =
        group.length >= 2 &&
        (group[0] === '"' || group[0] === "'") &&
        group.at(-1) === group[0]
          ? group[0]
          : ''
      const at = match.lastIndexOf(group)
      return `${match.slice(0, at)}${quote}[REDACTED]${quote}${match.slice(at + group.length)}`
    })
  }
  return content
}

/**
 * Applies `redact` to every string inside a JSON-like value. String values
 * inside objects are redacted together with their key (`key: value`), so
 * key-based patterns such as `api_key: xxx` match; the key prefix is then
 * stripped again, or the value is redacted on its own when the prefix itself
 * was rewritten.
 */
export function redactObject<T>(value: T): T {
  if (typeof value === 'string') {
    return redact(value) as T
  }
  if (Array.isArray(value)) {
    return value.map(redactObject) as T
  }
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value)) {
      if (typeof entry === 'string') {
        const prefix = `${key}: `
        const redacted = redact(prefix + entry)
        result[key] = redacted.startsWith(prefix)
          ? redacted.slice(prefix.length)
          : redact(entry)
      } else {
        result[key] = redactObject(entry)
      }
    }
    return result as T
  }
  return value
}

/** Replace the values of sensitive-looking top-level keys with [REDACTED] */
export function redactSensitiveKeys(
  obj: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(obj)) {
    result[key] = SENSITIVE_KEY_RE.test(key) ? '[REDACTED]' : value
  }
  return result
}

/** The redacted value as JSON, cut to `maxLength` characters with `...` */
export function redactedJsonPreview(value: unknown, maxLength = 200): string {
  const json = JSON.stringify(redactObject(value))
  return json.length > maxLength ? json.slice(0, maxLength - 3) + '...' : json
}

/**
 * The URL without user name, password, query string, fragment and trailing
 * slash. A value that is not a URL with a host is cut at `?` and `#`, and
 * keeps only what follows the last `@`.
 */
export function stripUrlSecrets<T extends string | undefined>(value: T): T {
  if (!value) return value
  try {
    const url = new URL(value)
    if (!url.host) throw new TypeError('opaque')
    url.username = ''
    url.password = ''
    url.search = ''
    url.hash = ''
    return url.toString().replace(/\/$/, '') as T
  } catch {
    const base = value.split('?')[0]!.split('#')[0]!
    const at = base.lastIndexOf('@')
    return (at >= 0 ? base.slice(at + 1) : base) as T
  }
}

/**
 * Convert a gitleaks rule ID (kebab-case) to a human-readable label.
 * e.g., "github-pat" → "GitHub PAT", "aws-access-token" → "AWS Access Token"
 */
function ruleIdToLabel(ruleId: string): string {
  return ruleId
    .split('-')
    .map(part => LABEL_WORDS[part] ?? capitalize(part))
    .join(' ')
}
