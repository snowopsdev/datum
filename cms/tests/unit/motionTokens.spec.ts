import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * F3: the motion tokens in ops.css. Reduced motion zeroes every duration
 * token, and no stylesheet literal bypasses them — the 1.4s run pulse is the
 * single exception and has its own guard. The token values themselves are
 * design choices, so they are not pinned here.
 */
const css = readFileSync(path.resolve(process.cwd(), 'src/components/ops/ops.css'), 'utf8')

const rootBlock = css.slice(css.indexOf('\n:root {'), css.indexOf('\n}', css.indexOf('\n:root {')))
const reducedBlock = css.slice(
  css.indexOf('@media (prefers-reduced-motion: reduce) {\n  :root {'),
  css.indexOf('\n}\n', css.indexOf('@media (prefers-reduced-motion: reduce) {\n  :root {')),
)
const decl = (block: string, name: string) =>
  new RegExp(`${name}:\\s*([^;]+);`).exec(block)?.[1].trim()

describe('motion tokens', () => {
  const durations = [...rootBlock.matchAll(/--ds-dur-([\w-]+):/g)].map((m) => m[1])

  it('zeroes every duration under prefers-reduced-motion', () => {
    expect(durations.length).toBeGreaterThan(0)
    for (const name of durations) {
      expect(decl(reducedBlock, `--ds-dur-${name}`), name).toBe('0ms')
    }
  })

  it('leaves no literal transition or animation duration except the run pulse', () => {
    const literals = [...css.matchAll(/^\s*(?:transition|animation):[^;]*?\b\d+(?:\.\d+)?m?s\b/gm)]
    expect(literals.map((m) => m[0].trim())).toEqual(['animation: datum-runbar-pulse 1.4s'])
  })
})
