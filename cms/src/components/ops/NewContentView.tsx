import type { AdminViewServerProps } from 'payload'
import { DefaultTemplate } from '@payloadcms/next/templates'
import { Gutter } from '@payloadcms/ui'
import { redirect } from 'next/navigation'

import { loadNewContentData } from '../../lib/loadWorkspaceReadiness'
import { NewContentFlow } from './NewContentFlow'

export async function NewContentView(props: AdminViewServerProps) {
  const { initPageResult, params, searchParams } = props
  const { req, visibleEntities, permissions, locale } = initPageResult

  if (!req.user) {
    redirect('/admin/login')
  }

  const { templates, readiness: r, runActive } = await loadNewContentData(req.payload, req.user)

  return (
    <DefaultTemplate
      i18n={req.i18n}
      locale={locale}
      params={params}
      payload={req.payload}
      permissions={permissions}
      searchParams={searchParams as Record<string, string | string[] | undefined>}
      user={req.user}
      visibleEntities={visibleEntities}
    >
      <Gutter>
        <NewContentFlow
          blockers={[
            ...r.governance.blockers,
            // Templates are content readiness, not governance, but from this
            // screen they are the same kind of blocker: without one there is
            // nothing to press Create on.
            ...(r.content.ready
              ? []
              : [{ asset: 'templates' as const, message: 'Add a content template' }]),
            // Runtime blockers — an unset provider key, most often — are the
            // commonest reason a live workspace cannot research anything, and
            // without them the notice fell back to a bare "Finish workspace
            // setup" link that named nothing. No setup step fixes an
            // environment variable, so they carry no link.
            ...r.runtime.blockers.map((message) => ({ asset: null, message })),
          ]}
          mode={r.mode}
          pipelineReady={r.runtime.ready && r.ready}
          runActive={runActive}
          templates={templates}
        />
      </Gutter>
    </DefaultTemplate>
  )
}
