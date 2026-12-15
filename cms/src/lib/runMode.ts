import type { Where } from 'payload'
/**
 * The one mock/live rule. Dependency-free on purpose: the pipeline config, the
 * CMS-side model calls and the readiness check all import it, and none of them
 * may throw at import because of a bad environment.
 *
 * - `MOCK_MODE` true/1/yes -> mock; false/0/no -> live.
 * - Unset or blank -> live only when a provider key is present, else mock. Only
 *   a key lifts mock: nothing else a dev machine carries may start paid runs.
 * - Anything else -> mock (the safe side), and `runModeProblem` says why.
 *
 * `MOCK_MODE=false` with no key is live: the per-stage key check in
 * `pipeline/src/models.ts` refuses the run and readiness lists the missing keys.
 */
export type RunMode = 'mock' | 'live'

type Env = Record<string, string | undefined>

const TRUE_VALUES = ['true', '1', 'yes']
const FALSE_VALUES = ['false', '0', 'no']

function set(value: string | undefined): value is string {
  return Boolean(value?.trim())
}

/** The raw `MOCK_MODE` when it is set but is not one of the accepted spellings. */
function unrecognisedValue(env: Env): string | undefined {
  const raw = env.MOCK_MODE?.trim()
  if (!raw) return undefined
  const value = raw.toLowerCase()
  return TRUE_VALUES.includes(value) || FALSE_VALUES.includes(value) ? undefined : raw
}

export function runModeFromEnv(env: Env): RunMode {
  const value = env.MOCK_MODE?.trim().toLowerCase()
  // Explicit and unrecognised values both resolve here: only a false spelling is live.
  if (value) return FALSE_VALUES.includes(value) ? 'live' : 'mock'
  return set(env.ANTHROPIC_API_KEY) || set(env.OPENAI_API_KEY) ? 'live' : 'mock'
}

/** An operator-facing sentence when `MOCK_MODE` is set to something unusable, else undefined. */
export function runModeProblem(env: Env): string | undefined {
  const raw = unrecognisedValue(env)
  return raw === undefined
    ? undefined
    : `MOCK_MODE has an unrecognised value: "${raw}". Treated as mock mode until it is set to true or false`
}

export function samplePublishingAllowed(env: Env = process.env) {
  return (
    runModeFromEnv(env) === 'mock' &&
    (env.NODE_ENV === 'development' ||
      env.NODE_ENV === 'test' ||
      (env.ALLOW_MOCK_PUBLICATION === 'true' &&
        TRUE_VALUES.includes(env.MOCK_MODE?.trim().toLowerCase() ?? '')))
  )
}

/** Manual articles have no pipeline origin. Samples never become live evidence. */
export function excludeSamples(): Where {
  return { or: [{ pipelineMode: { exists: false } }, { pipelineMode: { equals: 'live' } }] }
}

export function checkStageMode(origin: RunMode | null | undefined, mode: RunMode, stage: string) {
  if (origin && origin !== mode && !(stage === 'research' && mode === 'live')) {
    throw new Error(
      origin === 'live'
        ? 'Switch back to live providers to continue working on this article.'
        : 'This article belongs to a different provider mode. Restart the sample before continuing.',
    )
  }
}
