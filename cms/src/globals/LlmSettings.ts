import type { GlobalConfig } from 'payload'

import { LLM_MODEL_OPTIONS } from '../lib/llmCatalog'
import { EXTRACTION_ENV_VAR, TOPIC_RELEVANCE_ENV_VAR, SETUP_ASSIST_ENV_VAR, STAGE_ENV_VAR } from '../lib/llmSettings'

const PLATFORM_DEFAULT = 'the platform default (Claude Opus 5)'
const SMALL_DEFAULT =
  "the small model of the generate model's provider (Claude Haiku 4.5, or GPT-5.4 mini for a GPT writer)"

const modelField = (
  name: string,
  label: string,
  envVar: string,
  purpose: string,
  fallback = PLATFORM_DEFAULT,
) => ({
  name,
  type: 'select' as const,
  label,
  options: [...LLM_MODEL_OPTIONS],
  admin: {
    description: `${purpose} Leave blank to use ${envVar} from the environment, or ${fallback}.`,
    isClearable: true,components:{Field:'/components/ops/SettingsSelect#SettingsSelect'},
  },
})

/**
 * Admin-configurable model choice per LLM call. Read once per pipeline run
 * (`pipeline/src/models.ts`) and per brand-guide extraction. An admin choice
 * beats the env override, which beats the default. `MOCK_MODE=true` still
 * mocks everything regardless of the choice.
 */
export const LlmSettings: GlobalConfig = {
  slug: 'llm-settings',
  label: 'Models',
  admin: {
    group: false,
    description:
      'Which model handles each step. Live runs require the selected API provider key (ANTHROPIC_API_KEY or OPENAI_API_KEY).',
  },
  access: {
    read: ({ req }) => Boolean(req.user),
    update: ({ req }) => Boolean(req.user),
  },
  fields: [
    modelField(
      'generateModel',
      'Generate',
      STAGE_ENV_VAR.generate,
      'Writes the article draft from the template, research, and brand voice.',
    ),
    modelField(
      'factCheckModel',
      'Fact check',
      STAGE_ENV_VAR.factCheck,
      'Verifies claims with web search during QA.',
    ),
    modelField(
      'qualitativeReviewModel',
      'Qualitative review',
      STAGE_ENV_VAR.qualitativeReview,
      'Judges style guide, template rules, and brand voice fit during QA.',
    ),
    modelField(
      'claimExtractionModel',
      'Claim extraction',
      STAGE_ENV_VAR.claimExtraction,
      'Decomposes ranking pages, published articles, and drafts into atomic claims and clusters consensus facets.',
    ),
    modelField(
      'informationGainJudgeModel',
      'Information-gain judge',
      STAGE_ENV_VAR.informationGainJudge,
      'Scores draft claims for novelty, relevance, utility, and duplication against the baseline corpus.',
    ),
    modelField(
      'evidenceVerificationModel',
      'Evidence verification',
      STAGE_ENV_VAR.evidenceVerification,
      'Web-searches evidence for materially novel claims during information-gain review.',
    ),
    modelField(
      'evidenceCheckModel',
      'Evidence check',
      STAGE_ENV_VAR.evidenceCheck,
      'Checks first-party claims against the evidence bank during QA.',
    ),
    modelField(
      'briefAngleModel',
      'Brief angles',
      STAGE_ENV_VAR.briefAngle,
      'Proposes audience-grounded directions during research. A small model is enough.',
      SMALL_DEFAULT,
    ),
    modelField(
      'topicRelevanceModel',
      'Topic relevance',
      TOPIC_RELEVANCE_ENV_VAR,
      'Labels audience fit in admin topic discovery. A small model is enough.',
      SMALL_DEFAULT,
    ),
    modelField(
      'brandVoiceExtractModel',
      'Brand voice extraction',
      EXTRACTION_ENV_VAR,
      'Turns an uploaded brand guide into a brand voice draft.',
      'the generate model (Claude Opus 5 unless you changed it)',
    ),
    modelField(
      'setupAssistModel',
      'Setup assistant',
      SETUP_ASSIST_ENV_VAR,
      'Drafts and refines onboarding steps (audiences, positioning, evidence bank) from your notes and site.',
      'the brand voice extraction model above',
    ),
  ],
}
