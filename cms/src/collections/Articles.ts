import type { CollectionConfig } from 'payload'

import { enforceArticleOrigin } from '../lib/articleOrigin'
import { trackArticleContentUpdate } from '../lib/articleContentUpdate'
import { auditArticleChange } from '../lib/articleAudit'
import { emitArticleStatusEvent } from '../lib/articleEvents'
import { ARTICLE_STATUSES } from '../lib/articleStatusMeta'
import {
  gateArchivedStatus,
  gateReadOnlyStatus,
  gateReviewOverride,
  gatePublicationPath,
  gateVerifiedStatus,
  invalidateStaleInformationGain,
} from '../lib/articleReviewGate'
import { stampPublication } from '../lib/articlePublication'
import { uniqueArticleSlug } from '../lib/articleSlug'

/**
 * Shown on every field in `SCORED_CONTENT_FIELDS` that an editor can reach in
 * the admin panel, because `invalidateStaleInformationGain` acts on a save with
 * no warning of its own: the article silently loses its verdict and drops out
 * of the review queue. Saying so up front is the difference between a rule and
 * a surprise.
 */
const SCORED_FIELD_DESCRIPTION =
  'Editing this while the piece is verified clears its score and sends it back to Writing.'

export const Articles: CollectionConfig = {
  slug: 'articles',
  hooks: {
    // Before validation, so the unique index only ever sees a normalised slug
    // that is already free.
    beforeValidate: [uniqueArticleSlug],
    // `gateArchivedStatus` runs first: an archived piece refuses every move,
    // so nothing below needs to reason about one. Then
    // `invalidateStaleInformationGain`, because it is a *dependency*:
    // it clears the decision an edited draft no longer deserves, and
    // `gateVerifiedStatus` has to see that clearance rather than the PASS it
    // replaced. `gateReadOnlyStatus` sits after it (readOnly statuses never
    // carry a decision, so order is documentation) and before the review gates
    // it has nothing in common with. The two after that are ordered as
    // documentation only — `gateVerifiedStatus` re-derives the
    // fresh-justification test rather than trusting the hook before it.
    // `gatePublicationPath` closes the remaining door: a person reaching
    // `approved` or `published` from a status review never led through.
    beforeChange: [
      gateArchivedStatus,
      invalidateStaleInformationGain,
      gateReadOnlyStatus,
      gateReviewOverride,
      gateVerifiedStatus,
      gatePublicationPath,
      enforceArticleOrigin,
      stampPublication,
      trackArticleContentUpdate,
    ],
    afterChange: [auditArticleChange, emitArticleStatusEvent],
  },
  access: {
    // Read, create and update keep Payload's default (any signed-in user).
    // Delete is refused outright: the database already refuses it (see
    // `archived` below), and without this the admin offered a Delete button
    // that could only answer with a 500.
    delete: () => false,
  },
  admin: {
    group: false,
    useAsTitle: 'title',
  },
  fields: [
    { name: 'keywordKey', type: 'text', unique: true, admin: { hidden: true } },
    {
      name: 'pipelineMode',
      type: 'select',
      options: ['mock', 'live'],
      admin: { readOnly: true, position: 'sidebar' },
    },

    {
      // Taking a topic off the board without destroying it. A hard delete is
      // impossible by design — `article-audit` rows are append-only and their
      // NOT NULL FK back to the article refuses to be nulled — and it would be
      // the wrong trade anyway: the trail of what was chosen and dropped is
      // exactly the sort of thing an audit log exists to keep.
      name: 'archived',
      type: 'checkbox',
      defaultValue: false,
      index: true,
      admin: {
        position: 'sidebar',
        description: 'Hidden from the article board and skipped by every pipeline run.',
      },
    },
    {
      name: 'title',
      type: 'text',
      admin: { description: SCORED_FIELD_DESCRIPTION },
    },
    {
      // Normalised and de-duplicated by `uniqueArticleSlug`; the index makes a
      // duplicate that slips past it (two concurrent writes) an error.
      name: 'slug',
      unique: true,
      type: 'text',
    },
    {
      name: 'keyword',
      index: true,
      type: 'text',
      required: true,
      admin: {
        description: `The primary keyword this article targets. ${SCORED_FIELD_DESCRIPTION}`,
      },
    },
    {
      // Chosen by the operator in topic discovery, before research runs, so it
      // cannot live on `research.queryCluster` (which is derived afterwards).
      // These feed the query cluster and the generate prompt, which is how one
      // article ends up covering a group of related searches instead of the
      // group becoming a board item each.
      name: 'secondaryKeywords',
      type: 'array',
      labels: { singular: 'Secondary keyword', plural: 'Secondary keywords' },
      admin: {
        description:
          'Related searches grouped with the primary keyword. The article is written and scored to cover all of them.',
      },
      fields: [{ name: 'keyword', type: 'text', required: true }],
    },
    {
      name: 'template',
      type: 'relationship',
      relationTo: 'templates',
    },
    {
      // Which audience this piece is written for. Set at creation from the
      // primary audience, backfilled by the research stage when it is null,
      // and changeable in the brief — where the person deciding the angle is
      // also the person who knows who it is for.
      name: 'icp',
      type: 'relationship',
      relationTo: 'icps',
      index: true,
      admin: {
        position: 'sidebar',
        description:
          'The audience this piece is written for. Defaults to the primary ICP; change it in the brief.',
      },
    },
    {
      name: 'research',
      type: 'group',
      fields: [
        {
          name: 'rankingPagesSummary',
          type: 'textarea',
        },
        {
          name: 'commonSubtopics',
          type: 'array',
          fields: [
            {
              name: 'text',
              type: 'text',
              required: true,
            },
          ],
        },
        {
          name: 'relatedQuestions',
          type: 'array',
          fields: [
            {
              name: 'text',
              type: 'text',
              required: true,
            },
          ],
        },
        {
          name: 'snapshot',
          type: 'relationship',
          relationTo: 'corpus-snapshots',
          // Stays an id at any query depth: a snapshot carries every crawled
          // page's text, and the pipeline's per-stage `find` would otherwise
          // drag the whole corpus into memory for every article it loads.
          // Load it explicitly when the baseline is actually needed.
          maxDepth: 0,
          admin: {
            description: 'Written by the research stage; see docs/information-gain.md.',
          },
        },
        {
          name: 'queryCluster',
          type: 'json',
          admin: {
            description: 'Written by the research stage; see docs/information-gain.md.',
          },
        },
        {
          name: 'facets',
          type: 'json',
          admin: {
            description: 'Written by the research stage; see docs/information-gain.md.',
          },
        },
        {
          name: 'gaps',
          type: 'json',
          admin: {
            description: 'Written by the research stage; see docs/information-gain.md.',
          },
        },
      ],
    },
    {
      // The checkpoint between research and writing. Built by the research
      // stage from things that already exist (template sections, research
      // gaps, the brand voice's audience), edited and approved by a person,
      // and only then does the generate stage run. `brief_review` is the
      // status that waits here; no pipeline stage has it as an entry status.
      name: 'brief',
      type: 'group',
      admin: {
        description:
          'What the piece will argue and cover, agreed before writing starts. Approving it is what queues the draft.',
      },
      fields: [
        { name: 'angle', type: 'text' },
        { name: 'angleOptions', type: 'json', admin: { readOnly: true } },
        { name: 'audience', type: 'text' },
        {
          name: 'sections',
          type: 'array',
          fields: [
            { name: 'heading', type: 'text', required: true },
            { name: 'notes', type: 'textarea' },
            {
              // `template` rows are enforced by structural QA whatever the
              // brief says; `research` rows are suggestions from the gaps the
              // ranking pages leave; `editor` rows were added by a person.
              name: 'source',
              type: 'select',
              options: ['template', 'research', 'editor'],
            },
          ],
        },
        { name: 'mustCover', type: 'json' },
        { name: 'opportunities', type: 'json' },
        { name: 'notes', type: 'textarea' },
        { name: 'approvedAt', type: 'date' },
        { name: 'approvedBy', type: 'text' },
      ],
    },
    {
      name: 'body',
      type: 'richText',
      admin: { description: SCORED_FIELD_DESCRIPTION },
    },
    {
      name: 'titleTag',
      type: 'text',
    },
    {
      name: 'metaDescription',
      type: 'textarea',
    },
    {
      name: 'ogTitle',
      type: 'text',
    },
    {
      name: 'ogDescription',
      type: 'textarea',
    },
    {
      name: 'ogImage',
      type: 'text',
    },
    {
      name: 'faqItems',
      type: 'array',
      admin: { description: SCORED_FIELD_DESCRIPTION },
      fields: [
        {
          name: 'question',
          type: 'text',
          required: true,
        },
        {
          name: 'answer',
          type: 'textarea',
          required: true,
        },
      ],
    },
    {
      name: 'status',
      index: true,
      type: 'select',
      required: true,
      defaultValue: 'topic_selected',
      // The shared table owns the list; a literal copy here is what the old
      // "keep these files aligned" convention existed to protect.
      options: [...ARTICLE_STATUSES],
      admin: {
        description:
          'verified = information-gain PASS (ready to approve). needs_review / blocked = a reviewer must override or send back.',
      },
    },
    {
      // Scheduled publishing: the publish-due job (jobs/publishDue.ts) moves
      // due approved articles to published through the normal update path.
      // Only `approved` is ever picked up, so the date is inert everywhere
      // else — but it is not left lying there: every ops action that moves an
      // article off `approved` nulls it (`CLEARED_SCHEDULE` in
      // `components/ops/actions.ts`), because a date kept through a send-back
      // fires the instant the piece is approved again.
      name: 'publishAt',
      type: 'date',
      index: true,
      admin: {
        position: 'sidebar',
        date: { pickerAppearance: 'dayAndTime' },
        condition: (data) => data?.status === 'approved',
        description: 'Publish automatically at this time. Leave blank to publish by hand.',
      },
    },
    {
      // Written by the generate stage after it strips the `[E3]` markers out of
      // the draft: the markers are an internal protocol and no reader may see
      // one, but which bank entries a piece leaned on has to survive, or QA and
      // the reviewer are left guessing which sentence claimed what.
      name: 'evidenceCitations',
      type: 'json',
      admin: {
        readOnly: true,
        description:
          'Evidence-bank entries this draft cited ({ref, excerpt}[]), recorded when the citation markers were stripped. Read-only: a citation is earned by the draft, not typed in.',
      },
    },
    {
      name: 'qaResults',
      type: 'group',
      fields: [
        {
          name: 'structural',
          type: 'group',
          fields: [
            {
              name: 'passed',
              type: 'checkbox',
            },
            {
              name: 'violations',
              type: 'json',
            },
          ],
        },
        {
          name: 'factCheck',
          type: 'group',
          fields: [
            {
              name: 'passed',
              type: 'checkbox',
            },
            {
              name: 'notes',
              type: 'textarea',
            },
            {
              name: 'sources',
              type: 'json',
            },
          ],
        },
        {
          name: 'qualitativeReview',
          type: 'group',
          fields: [
            {
              name: 'passed',
              type: 'checkbox',
            },
            {
              name: 'notes',
              type: 'textarea',
            },
            {
              name: 'voiceScore',
              type: 'number',
              min: 1,
              max: 5,
              admin: {
                description: 'Brand voice fit 1–5 from the qualitative review. Informational only.',
              },
            },
            {
              name: 'voiceNotes',
              type: 'textarea',
            },
            {
              name: 'notTraitViolations',
              type: 'json',
              admin: {
                description:
                  'Clear breaches of a "what we are NOT" trait ({trait, excerpt, explanation}[]). Any entry fails QA.',
              },
            },
          ],
        },
        {
          name: 'evidenceCheck',
          type: 'group',
          fields: [
            {
              name: 'passed',
              type: 'checkbox',
            },
            {
              name: 'notes',
              type: 'textarea',
            },
            {
              name: 'claims',
              type: 'json',
              admin: {
                description:
                  'Every first-party claim the check found ({excerpt, kind, status, ref, note}[]). A rejected, unusable, or overreaching claim fails QA; an unbacked one is flagged only.',
              },
            },
          ],
        },
      ],
    },
    {
      name: 'informationGain',
      type: 'group',
      access: {
        // The scoring stage writes this with the Local API's default
        // `overrideAccess: true`, which skips field access entirely; every
        // other caller — the admin panel, REST, the ops server actions, which
        // all pass `overrideAccess: false` — is refused. Without this an editor
        // could hand-set `decision: 'PASS'` and then `status: 'verified'` in
        // two ordinary edits and skip scoring; `gateVerifiedStatus` owns the
        // other half of that, the status transition itself. `create` is closed
        // for the same reason: with no stored document, that gate reads the
        // decision the request itself supplied.
        create: () => false,
        update: () => false,
      },
      admin: {
        readOnly: true,
        description:
          'Written by the informationGain stage; the linked run holds the full scorecard. Read-only: a decision can only be earned by scoring.',
      },
      fields: [
        {
          name: 'run',
          type: 'relationship',
          relationTo: 'information-gain-runs',
          // Stays an id at any query depth — see the same field on research.snapshot.
          maxDepth: 0,
        },
        {
          name: 'decision',
          type: 'select',
          options: ['PASS', 'REVISE', 'HUMAN_REVIEW', 'BLOCK'],
        },
        {
          name: 'policyVersion',
          type: 'text',
        },
        {
          name: 'consensusCoverage',
          type: 'number',
        },
        {
          name: 'verifiedGainUnits',
          type: 'number',
        },
        {
          name: 'verificationRatio',
          type: 'number',
        },
        {
          name: 'internalDuplicationRate',
          type: 'number',
        },
        {
          name: 'verifiedNovelClaims',
          type: 'number',
        },
        {
          name: 'scoredAt',
          type: 'date',
        },
      ],
    },
    {
      name: 'generationModel',
      type: 'text',
    },
    {
      name: 'qaModels',
      type: 'json',
    },
    {
      name: 'totalCostUsd',
      type: 'number',
    },
    {
      name: 'reviewedBy',
      type: 'text',
    },
    {
      name: 'reviewNotes',
      type: 'textarea',
    },
    {
      name: 'reviewJustification',
      type: 'textarea',
      admin: {
        description:
          'Required to move a needs_review or blocked article to verified. Recorded in the audit trail.',
      },
    },
    {
      name: 'revisionNotes',
      type: 'textarea',
      admin: {
        description:
          'Reasons from the last information-gain run or reviewer; injected into the next generate prompt.',
      },
    },
    {
      name: 'revisionCount',
      type: 'number',
      defaultValue: 0,
      min: 0,
      admin: {
        description: 'Times this article was sent back for regeneration. Informational.',
      },
    },
    {
      name: 'contentUpdatedAt',
      type: 'date',
      access: { create: () => false, update: () => false },
      admin: {
        readOnly: true,
        description:
          'Last public-content edit, maintained automatically. Operational saves do not change it.',
      },
    },
    {
      name: 'publishedAt',
      type: 'date',
    },
  ],
}
