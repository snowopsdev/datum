import type { AdminViewServerProps } from 'payload'
import { DefaultTemplate } from '@payloadcms/next/templates'
import { Gutter } from '@payloadcms/ui'
import { editorId } from './editorId'
import { notFound, redirect } from 'next/navigation'

import { TemplateConfigEditor } from './TemplateConfigEditor'
import { toTemplateDTO } from './templateTypes'

export async function TemplateConfigView(props: AdminViewServerProps) {
  const { initPageResult, params, searchParams } = props
  const { req, visibleEntities, permissions, locale } = initPageResult

  if (!req.user) {
    redirect('/admin/login')
  }

  const { docs } = await req.payload.find({
    collection: 'templates',
    depth: 0,
    select: { name: true, requiredSections: true },
    limit: 0,
    pagination: false,
    sort: 'name',
    user: req.user,
    overrideAccess: false,
  })

  const initialId = editorId(searchParams?.id) ?? docs[0]?.id ?? null
  const selected =
    initialId === null
      ? null
      : await req.payload.findByID({
          collection: 'templates',
          id: initialId,
          depth: 0,
          user: req.user,
          overrideAccess: false,
          disableErrors: true,
        })
  if (initialId != null && !selected) notFound()
  const templates = docs.map(({ id, name, requiredSections }) => ({
    id,
    name,
    requiredCount: requiredSections?.length ?? 0,
  }))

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
        <TemplateConfigEditor
          key={initialId}
          templates={templates}
          selected={selected ? toTemplateDTO(selected) : null}
        />
      </Gutter>
    </DefaultTemplate>
  )
}
