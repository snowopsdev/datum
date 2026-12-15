import * as migration_20260826_015027_existing_schema_baseline from './20260826_015027_existing_schema_baseline';
import * as migration_20260826_015044_onboarding_pipeline_runs from './20260826_015044_onboarding_pipeline_runs';
import * as migration_20260826_225347_information_gain_schema from './20260826_225347_information_gain_schema';
import * as migration_20260827_155913_topic_discovery from './20260827_155913_topic_discovery';
import * as migration_20260827_183330_board_selected_runs from './20260827_183330_board_selected_runs';
import * as migration_20260827_184000_article_archived from './20260827_184000_article_archived';
import * as migration_20260827_214532_brief_checkpoint from './20260827_214532_brief_checkpoint';
import * as migration_20260831_190025_webhook_settings_and_delivery_task from './20260831_190025_webhook_settings_and_delivery_task';
import * as migration_20260831_191144_scheduled_publishing from './20260831_191144_scheduled_publishing';
import * as migration_20260902_210000_codex_model_options from './20260902_210000_codex_model_options';
import * as migration_20260903_020919_workspace_profile_global from './20260903_020919_workspace_profile_global';
import * as migration_20260903_022301_icps_collection_and_article_icp from './20260903_022301_icps_collection_and_article_icp';
import * as migration_20260903_024506_positioning_global_and_llm_stage_schema from './20260903_024506_positioning_global_and_llm_stage_schema';
import * as migration_20260903_030748_evidence_bank_global_and_qa from './20260903_030748_evidence_bank_global_and_qa';
import * as migration_20260905_232800_graphql_policy_options from './20260905_232800_graphql_policy_options';
import * as migration_20260911_145800_drop_codex_model_options from './20260911_145800_drop_codex_model_options';
import * as migration_20260911_152559_pipeline_runs_drop_onboarding_source from './20260911_152559_pipeline_runs_drop_onboarding_source';
import * as migration_20261006_205858_articles_lookup_indexes from './20261006_205858_articles_lookup_indexes';
import * as migration_20261007_121854_template_company_mentions from './20261007_121854_template_company_mentions';
import * as migration_20261007_133223_brief_angles from './20261007_133223_brief_angles';
import * as migration_20261007_133736_topic_relevance from './20261007_133736_topic_relevance';
import * as migration_20261007_134746_setup_suggestions from './20261007_134746_setup_suggestions';
import * as migration_20261021_145609_article_content_updated_at from './20261021_145609_article_content_updated_at';
import * as migration_20261109_221312_payload_3_91_auth_fields from './20261109_221312_payload_3_91_auth_fields';
import * as migration_20261110_054316_pipeline_run_lease from './20261110_054316_pipeline_run_lease';
import * as migration_20261110_055225_article_slug_unique from './20261110_055225_article_slug_unique';
import * as migration_20261110_055928_clear_published_publish_at from './20261110_055928_clear_published_publish_at';
import * as migration_20261215_021010_execution_integrity from './20261215_021010_execution_integrity';

export const migrations = [
  {
    up: migration_20260826_015027_existing_schema_baseline.up,
    down: migration_20260826_015027_existing_schema_baseline.down,
    name: '20260826_015027_existing_schema_baseline',
  },
  {
    up: migration_20260826_015044_onboarding_pipeline_runs.up,
    down: migration_20260826_015044_onboarding_pipeline_runs.down,
    name: '20260826_015044_onboarding_pipeline_runs',
  },
  {
    up: migration_20260826_225347_information_gain_schema.up,
    down: migration_20260826_225347_information_gain_schema.down,
    name: '20260826_225347_information_gain_schema',
  },
  {
    up: migration_20260827_155913_topic_discovery.up,
    down: migration_20260827_155913_topic_discovery.down,
    name: '20260827_155913_topic_discovery',
  },
  {
    up: migration_20260827_183330_board_selected_runs.up,
    down: migration_20260827_183330_board_selected_runs.down,
    name: '20260827_183330_board_selected_runs',
  },
  {
    up: migration_20260827_184000_article_archived.up,
    down: migration_20260827_184000_article_archived.down,
    name: '20260827_184000_article_archived',
  },
  {
    up: migration_20260827_214532_brief_checkpoint.up,
    down: migration_20260827_214532_brief_checkpoint.down,
    name: '20260827_214532_brief_checkpoint',
  },
  {
    up: migration_20260831_190025_webhook_settings_and_delivery_task.up,
    down: migration_20260831_190025_webhook_settings_and_delivery_task.down,
    name: '20260831_190025_webhook_settings_and_delivery_task',
  },
  {
    up: migration_20260831_191144_scheduled_publishing.up,
    down: migration_20260831_191144_scheduled_publishing.down,
    name: '20260831_191144_scheduled_publishing',
  },
  {
    up: migration_20260902_210000_codex_model_options.up,
    down: migration_20260902_210000_codex_model_options.down,
    name: '20260902_210000_codex_model_options',
  },
  {
    up: migration_20260903_020919_workspace_profile_global.up,
    down: migration_20260903_020919_workspace_profile_global.down,
    name: '20260903_020919_workspace_profile_global',
  },
  {
    up: migration_20260903_022301_icps_collection_and_article_icp.up,
    down: migration_20260903_022301_icps_collection_and_article_icp.down,
    name: '20260903_022301_icps_collection_and_article_icp',
  },
  {
    up: migration_20260903_024506_positioning_global_and_llm_stage_schema.up,
    down: migration_20260903_024506_positioning_global_and_llm_stage_schema.down,
    name: '20260903_024506_positioning_global_and_llm_stage_schema',
  },
  {
    up: migration_20260903_030748_evidence_bank_global_and_qa.up,
    down: migration_20260903_030748_evidence_bank_global_and_qa.down,
    name: '20260903_030748_evidence_bank_global_and_qa',
  },
  {
    up: migration_20260905_232800_graphql_policy_options.up,
    down: migration_20260905_232800_graphql_policy_options.down,
    name: '20260905_232800_graphql_policy_options',
  },
  {
    up: migration_20260911_145800_drop_codex_model_options.up,
    down: migration_20260911_145800_drop_codex_model_options.down,
    name: '20260911_145800_drop_codex_model_options',
  },
  {
    up: migration_20260911_152559_pipeline_runs_drop_onboarding_source.up,
    down: migration_20260911_152559_pipeline_runs_drop_onboarding_source.down,
    name: '20260911_152559_pipeline_runs_drop_onboarding_source',
  },
  {
    up: migration_20261006_205858_articles_lookup_indexes.up,
    down: migration_20261006_205858_articles_lookup_indexes.down,
    name: '20261006_205858_articles_lookup_indexes',
  },
  {
    up: migration_20261007_121854_template_company_mentions.up,
    down: migration_20261007_121854_template_company_mentions.down,
    name: '20261007_121854_template_company_mentions',
  },
  {
    up: migration_20261007_133223_brief_angles.up,
    down: migration_20261007_133223_brief_angles.down,
    name: '20261007_133223_brief_angles',
  },
  {
    up: migration_20261007_133736_topic_relevance.up,
    down: migration_20261007_133736_topic_relevance.down,
    name: '20261007_133736_topic_relevance',
  },
  {
    up: migration_20261007_134746_setup_suggestions.up,
    down: migration_20261007_134746_setup_suggestions.down,
    name: '20261007_134746_setup_suggestions',
  },
  {
    up: migration_20261021_145609_article_content_updated_at.up,
    down: migration_20261021_145609_article_content_updated_at.down,
    name: '20261021_145609_article_content_updated_at',
  },
  {
    up: migration_20261109_221312_payload_3_91_auth_fields.up,
    down: migration_20261109_221312_payload_3_91_auth_fields.down,
    name: '20261109_221312_payload_3_91_auth_fields',
  },
  {
    up: migration_20261110_054316_pipeline_run_lease.up,
    down: migration_20261110_054316_pipeline_run_lease.down,
    name: '20261110_054316_pipeline_run_lease',
  },
  {
    up: migration_20261110_055225_article_slug_unique.up,
    down: migration_20261110_055225_article_slug_unique.down,
    name: '20261110_055225_article_slug_unique',
  },
  {
    up: migration_20261110_055928_clear_published_publish_at.up,
    down: migration_20261110_055928_clear_published_publish_at.down,
    name: '20261110_055928_clear_published_publish_at',
  },
  {
    up: migration_20261215_021010_execution_integrity.up,
    down: migration_20261215_021010_execution_integrity.down,
    name: '20261215_021010_execution_integrity'
  },
];
