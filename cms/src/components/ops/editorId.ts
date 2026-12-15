import { notFound } from 'next/navigation'

/** Only an absent ID may select the default. */
export function editorId(raw: string | string[] | undefined) {
  if (raw === undefined) return null
  if (typeof raw !== 'string' || !/^[1-9][0-9]*$/.test(raw) || Number(raw) > 2147483647) notFound()
  return Number(raw)
}
