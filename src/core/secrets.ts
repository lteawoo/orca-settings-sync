import { formatPath, isObject, type JsonPath } from './json.ts'

/**
 * Last line of defence before anything is written to the sync storage. The default rules already
 * leave out credential settings; this catches tokens that slip in through free-form values such as
 * environment variable lists or custom command arguments.
 */

const SECRET_KEY = /(token|secret|passw(or)?d|cookie|credential|api[-_]?key|private[-_]?key|session[-_]?id)/i
const SECRET_VALUE = [
  /\bgh[pousr]_[A-Za-z0-9]{20,}/, // GitHub
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bglpat-[A-Za-z0-9_-]{20,}/, // GitLab
  /\bsk-(ant-)?[A-Za-z0-9_-]{20,}/, // OpenAI / Anthropic
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/, // Slack
  /\bAKIA[0-9A-Z]{16}\b/, // AWS access key id
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, // JWT
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
]

export type SecretFinding = { path: string; reason: 'secret-key-name' | 'token-like-value' }

export function scanForSecrets(value: unknown, path: JsonPath = []): SecretFinding[] {
  if (typeof value === 'string') {
    return SECRET_VALUE.some((re) => re.test(value)) ? [{ path: formatPath(path), reason: 'token-like-value' }] : []
  }
  if (Array.isArray(value)) return value.flatMap((item, index) => scanForSecrets(item, [...path, String(index)]))
  if (!isObject(value)) return []
  return Object.entries(value).flatMap(([key, child]) => {
    // Booleans, numbers, null and empty values are feature flags such as `apiKeyConfigured: false`.
    if (SECRET_KEY.test(key) && hasContent(child)) {
      return [{ path: formatPath([...path, key]), reason: 'secret-key-name' as const }]
    }
    return scanForSecrets(child, [...path, key])
  })
}

function hasContent(value: unknown): boolean {
  if (typeof value === 'string') return value.length > 0
  if (Array.isArray(value)) return value.length > 0
  if (isObject(value)) return Object.keys(value).length > 0
  return false
}
