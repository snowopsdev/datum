import { suggestionDTO } from '../../lib/setupSuggestions/presentation'
import { sql } from '@payloadcms/db-postgres'
import type { Payload } from 'payload'

import { loadWorkspaceSetup, type WorkspaceSetupData } from '../../lib/loadWorkspaceReadiness'
import { formatAuditTimestamp } from './articleStatus'
import type { SetupChecklistData } from './SetupChecklist'

/**
 * How many pages the last site fetch stored. The pages are crawled text and can
 * be large, so the length is taken in SQL instead of loading the JSON to count it.
 */
async function countSitePages(payload: Payload): Promise<number> {
  const result = await payload.db.drizzle.execute<{ count: number | null }>(sql`
    SELECT CASE WHEN jsonb_typeof(site_pages) = 'array'
                THEN jsonb_array_length(site_pages) ELSE 0 END AS count
    FROM ${payload.db.tables.workspace_profile}
    LIMIT 1
  `)
  return Number(result.rows[0]?.count ?? 0)
}

async function activeVoiceNameById(
  payload: Payload,
  id: number | string | null,
): Promise<string | null> {
  if (id === null) return null
  try {
    const voice = await payload.findByID({
      collection: 'brand-voices',
      select: { name: true },
      id,
      depth: 0,
      overrideAccess: true,
    })
    return voice.name ?? null
  } catch {
    // An id that no longer resolves is not worth failing the page for: the
    // row still says a voice is active, which is what readiness decided.
    return null
  }
}

/**
 * Everything the setup hub renders, gathered once.
 *
 * `/admin` and `/admin/ops/setup` show the same rows, so they load them
 * the same way rather than each deciding what a row says. Readiness supplies
 * the states; the workspace setup also carries the names a person recognises —
 * the active voice and the primary audience — which readiness only tracks by
 * id, and when the site pages were fetched. The page count is read in SQL so
 * the crawled text never loads.
 *
 * The fetched-at stamp is formatted here, on the server, in UTC. A relative
 * "2 h ago" computed in the browser would disagree with the server's own
 * render and hydrate badly, and this page is opened, read, and left.
 */
export async function loadSetupChecklistData(
  payload: Payload,
  loadedSetup?: WorkspaceSetupData,
): Promise<SetupChecklistData> {
  const [setup, sitePages, suggestions] = await Promise.all([
    loadedSetup ?? loadWorkspaceSetup(payload),
    countSitePages(payload),
    payload.find({
      collection: 'setup-suggestions',
      where: { status: { equals: 'open' } },
      pagination: false,
      depth: 0,
      overrideAccess: true,
    }),
  ])
  const { content, governance, mode, ready, tenant } = setup.readiness

  // `loadWorkspaceSetup` already read the active voice and the profile; the
  // separate reads below are only for a caller's setup that predates both.
  const [voiceName, fetchedAt] = await Promise.all([
    setup.activeVoiceName !== undefined
      ? setup.activeVoiceName
      : activeVoiceNameById(payload, governance.activeVoiceId),
    setup.sitePagesFetchedAt !== undefined
      ? setup.sitePagesFetchedAt
      : payload
          .findGlobal({
            slug: 'workspace-profile',
            select: { sitePagesFetchedAt: true },
            depth: 0,
            overrideAccess: true,
          })
          .then(
            (doc) => (doc as { sitePagesFetchedAt?: string | null }).sitePagesFetchedAt ?? null,
          ),
  ])

  return {
    suggestions: suggestions.docs.map(suggestionDTO),
    recommendations: tenant.recommendations,
    mode,
    // `readiness.ready`, not `governance.ready`: the hub's "Ready" headline
    // and its "Make your first piece" button have to mean a piece can be
    // made, and a workspace with no template cannot make one.
    ready,
    voice: { name: voiceName, active: governance.activeVoiceId !== null },
    workspace: {
      ready: tenant.profile.ready,
      targetDomain: tenant.profile.targetDomain,
      source: tenant.profile.source.targetDomain,
      competitorCount: tenant.profile.competitorCount,
      sitePages,
      sitePagesFetchedLabel: fetchedAt ? formatAuditTimestamp(fetchedAt) : null,
    },
    audiences: {
      ready: tenant.icps.ready,
      count: tenant.icps.count,
      // The same fallback readiness makes: when no active audience carries the
      // flag — one was made primary and then archived — the first is what a
      // new piece is written for, so that is the name to show.
      primaryName: setup.icps.find((icp) => icp.primary)?.name ?? setup.icps[0]?.name ?? null,
    },
    templateCount: content.templateCount,
    modelsConfigured: setup.modelsConfigured,
    // A PIPELINE_MODEL_* override is a choice somebody made; the row must not
    // call it "platform defaults" just because the global is blank.
    modelsFromEnv: content.models.some((model) => model.source === 'env'),
    positioning: tenant.positioning,
    evidence: {
      status: tenant.evidenceBank.status,
      usable: tenant.evidenceBank.usable,
      expired: tenant.evidenceBank.expired,
      incomplete: tenant.evidenceBank.incomplete,
      rejected: tenant.evidenceBank.rejected,
      facts: tenant.evidenceBank.facts,
    },
  }
}
