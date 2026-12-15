'use server'

import { lockEditorRevision } from '../../lib/editorRevision'
import { withPayloadTransaction } from '../../lib/payloadTransaction'
import { revalidatePath } from 'next/cache'
import { completeSuggestionAfterEdit } from '../../lib/setupSuggestions/decisions'
import { governanceAuditContext } from '../../lib/governanceAudit'
import { errorMessage } from '../../lib/errorMessage'
import { requireUser } from '../../lib/requireUser'

import { randomUUID } from 'node:crypto'

import {
  type BrandVoiceContent,
  brandVoiceContentOf,
  parseBrandVoiceContent,
} from '../../lib/brandVoice'
import {
  BrandVoiceExtractionError,
  extractBrandVoiceFromText,
  extractionModel,
  logExtractionCost,
} from '../../lib/brandVoiceExtract'
import { detectKind, extractText, UnsupportedUploadError } from '../../lib/extractText'
import type { LlmSettingsDoc } from '../../lib/llmSettings'
import { attempt, type ActionResult } from './actionResult'
import type { BrandVoiceInput } from './brandVoiceTypes'

const VIEW_PATH = '/admin/ops/setup/brand-voice'

function toData(input: BrandVoiceInput) {
  const { content } = parseBrandVoiceContent(input)
  return {
    ...content,
    name: content.name || 'Untitled brand voice',
    ...(typeof input.onboardingStep === 'number'
      ? { onboardingStep: Math.max(0, Math.min(9, Math.round(input.onboardingStep))) }
      : {}),
  }
}

/**
 * Create, save, archive and delete answer `{ ok: true, ... } | { ok: false,
 * error }` (see `actionResult.ts`): a thrown server-action error is redacted
 * in a production build, and the editor has to show why a write was refused.
 */
export async function createBrandVoiceDraftAction(
  input: BrandVoiceInput,
): Promise<ActionResult<{ id: number; updatedAt: string; saved: BrandVoiceContent }>> {
  return attempt('Could not start the brand voice.', async () => {
    const { payload, user } = await requireUser('Unauthorized')
    const doc = await payload.create({
      collection: 'brand-voices',
      data: { ...toData(input), status: 'draft', source: 'onboarding' },
      context: governanceAuditContext(user, 'brand_voice_created', 'Onboarding started', {
        step: input.onboardingStep ?? 0,
      }),
      user,
      overrideAccess: false,
    })
    revalidatePath(VIEW_PATH)
    return { id: doc.id, updatedAt: doc.updatedAt, saved: brandVoiceContentOf(doc) }
  })
}

export async function saveBrandVoiceDraftAction(
  id: number,
  input: BrandVoiceInput,
  openedAt: string | null,
  suggestionId?: number,
): Promise<ActionResult<{ updatedAt: string; saved: BrandVoiceContent }>> {
  return attempt('Could not save the brand voice.', async () => {
    const { payload, user } = await requireUser('Unauthorized')
    const doc = await withPayloadTransaction(payload, user, async (tx) => {
      await lockEditorRevision(tx, 'brand-voices', id, openedAt)
      return payload.update({
        req: tx.req,
        collection: 'brand-voices',
        id,
        data: toData(input),
        context: governanceAuditContext(user, 'brand_voice_updated', 'Brand voice saved', {
          step: input.onboardingStep ?? null,
        }),
        user,
        overrideAccess: false,
      })
    })
    await completeSuggestionAfterEdit(payload, user, suggestionId, 'brand-voice')
    revalidatePath(VIEW_PATH)
    revalidatePath('/admin/ops/setup')
    // The editor tags its local copy with this, so an edit made after this
    // save is not mistaken for one made before someone else's. `saved` is the
    // content as stored (a blank name is "Untitled brand voice"), the same
    // reading the page takes of it.
    return { updatedAt: doc.updatedAt, saved: brandVoiceContentOf(doc) }
  })
}

/**
 * Which voice is active is a workspace readiness gate, so the setup hub, the
 * dashboard and New content all change with it, not only this screen.
 */
function revalidateVoiceReadiness() {
  revalidatePath(VIEW_PATH)
  revalidatePath('/admin/ops/setup')
  revalidatePath('/admin')
  revalidatePath('/admin/ops/new')
}

export async function activateBrandVoiceAction(
  id: number,
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const { payload, user } = await requireUser('Unauthorized')
    await payload.update({
      collection: 'brand-voices',
      id,
      data: { status: 'active' },
      context: governanceAuditContext(user, 'brand_voice_activated', 'Brand voice activated'),
      user,
      overrideAccess: false,
    })
  } catch (e) {
    return { ok: false, error: errorMessage(e, 'Activation failed') }
  }
  revalidateVoiceReadiness()
  return { ok: true }
}

export async function archiveBrandVoiceAction(id: number): Promise<ActionResult> {
  return attempt('Could not archive the brand voice.', async () => {
    const { payload, user } = await requireUser('Unauthorized')
    await payload.update({
      collection: 'brand-voices',
      id,
      data: { status: 'archived' },
      context: governanceAuditContext(user, 'brand_voice_archived', 'Brand voice archived'),
      user,
      overrideAccess: false,
    })
    revalidateVoiceReadiness()
    return {}
  })
}

/** Canonical mimetypes accepted by the `brand-voice-files` upload collection. */
const UPLOAD_MIMETYPES = {
  md: 'text/markdown',
  txt: 'text/plain',
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
} as const

export type UploadExtractResult =
  { ok: true; id: number; warnings: string[] } | { ok: false; error: string }

/**
 * The "upload an existing asset" path: store the file, pull its text, run one
 * extraction call, and save the result as a draft for review. Never activates.
 */
export async function extractBrandVoiceFromUploadAction(
  formData: FormData,
): Promise<UploadExtractResult> {
  try {
    return await extractFromUpload(formData)
  } catch (e) {
    return { ok: false, error: errorMessage(e, 'Brand voice extraction failed') }
  }
}

async function extractFromUpload(formData: FormData): Promise<UploadExtractResult> {
  const { payload, user } = await requireUser('Unauthorized')
  const file = formData.get('file')
  if (!(file instanceof File) || file.size === 0) {
    return { ok: false, error: 'Choose a .md, .txt, .pdf, or .docx file to upload.' }
  }

  const buffer = Buffer.from(await file.arrayBuffer())
  let extracted
  try {
    extracted = await extractText(buffer, file.type, file.name)
  } catch (e) {
    if (e instanceof UnsupportedUploadError) return { ok: false, error: e.message }
    return { ok: false, error: errorMessage(e, `Could not read "${file.name}"`) }
  }
  if (!extracted.text) {
    return { ok: false, error: `"${file.name}" contains no readable text.` }
  }

  const kind = detectKind(file.name, file.type) ?? extracted.kind
  const stored = await payload.create({
    collection: 'brand-voice-files',
    data: { description: `Brand guide uploaded by ${user.email ?? user.id}` },
    file: { data: buffer, mimetype: UPLOAD_MIMETYPES[kind], name: file.name, size: buffer.length },
    user,
    overrideAccess: false,
  })

  const runId = `brand-voice-extract:${randomUUID()}`
  const request = { filename: file.name, sourceChars: extracted.sourceChars }
  const settings = (await payload.findGlobal({ slug: 'llm-settings', depth: 0 })) as LlmSettingsDoc
  const model = extractionModel(process.env, settings)
  let result
  try {
    result = await extractBrandVoiceFromText({ text: extracted.text, filename: file.name, model })
  } catch (e) {
    if (e instanceof BrandVoiceExtractionError) {
      // The call was billed even though the reply was unusable — record it.
      await logExtractionCost(payload, runId, e.billed, request)
      return { ok: false, error: e.message }
    }
    return { ok: false, error: errorMessage(e, 'Brand voice extraction failed') }
  }
  await logExtractionCost(payload, runId, result, request)

  const warnings = extracted.truncated
    ? [
        `Only the first ${extracted.text.length.toLocaleString()} characters were read`,
        ...result.warnings,
      ]
    : result.warnings
  const { content } = parseBrandVoiceContent(result.content)
  const doc = await payload.create({
    collection: 'brand-voices',
    data: {
      ...content,
      name: content.name || file.name.replace(/\.[a-z0-9]+$/i, ''),
      status: 'draft',
      source: 'upload',
      sourceFile: stored.id,
      onboardingStep: 9,
      extraction: {
        model: result.model,
        provider: result.provider,
        extractedAt: new Date().toISOString(),
        sourceChars: extracted.sourceChars,
        warnings,
      },
    },
    context: governanceAuditContext(
      user,
      'brand_voice_extracted',
      'Draft extracted from uploaded guide',
      {
        fileId: stored.id,
        filename: file.name,
        kind,
        model: result.model,
        provider: result.provider,
        warnings,
      },
    ),
    user,
    overrideAccess: false,
  })
  revalidatePath(VIEW_PATH)
  return { ok: true, id: doc.id, warnings }
}

export async function deleteDraftAction(id: number): Promise<ActionResult> {
  return attempt('Could not delete the draft.', async () => {
    const { payload, user } = await requireUser('Unauthorized')
    const doc = await payload.findByID({
      collection: 'brand-voices',
      id,
      depth: 0,
      select: { status: true },
      user,
      overrideAccess: false,
    })
    if (doc.status !== 'draft') {
      throw new Error('Only drafts can be deleted. Archive an active brand voice instead.')
    }
    await payload.delete({ collection: 'brand-voices', id, user, overrideAccess: false })
    revalidatePath(VIEW_PATH)
    return {}
  })
}
