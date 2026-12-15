import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-postgres'

export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql`
   CREATE TYPE "public"."enum_articles_pipeline_mode" AS ENUM('mock', 'live');
  CREATE TYPE "public"."enum_corpus_snapshots_mode" AS ENUM('mock', 'live');
  CREATE TYPE "public"."enum_topic_searches_mode" AS ENUM('mock', 'live');
  CREATE TABLE "queue_activity" (
    "id" serial PRIMARY KEY NOT NULL,
    "task" varchar NOT NULL,
    "queue" varchar NOT NULL,
    "last_success_at" timestamp(3) with time zone,
    "last_failure_at" timestamp(3) with time zone
  );


  ALTER TABLE "articles" ADD COLUMN "keyword_key" varchar;
  ALTER TABLE "articles" ADD COLUMN "pipeline_mode" "enum_articles_pipeline_mode";
  ALTER TABLE "corpus_snapshots" ADD COLUMN "mode" "enum_corpus_snapshots_mode";
  ALTER TABLE "topic_searches" ADD COLUMN "mode" "enum_topic_searches_mode";
  ALTER TABLE "pipeline_runs" ADD COLUMN "execution_snapshot" jsonb;
  ALTER TABLE "payload_locked_documents_rels" ADD COLUMN "queue_activity_id" integer;
  CREATE UNIQUE INDEX "queue_activity_task_idx" ON "queue_activity" USING btree ("task");
  ALTER TABLE "payload_locked_documents_rels" ADD CONSTRAINT "payload_locked_documents_rels_queue_activity_fk" FOREIGN KEY ("queue_activity_id") REFERENCES "public"."queue_activity"("id") ON DELETE cascade ON UPDATE no action;
  UPDATE articles SET pipeline_mode = 'mock'
    WHERE id IN (SELECT article_id FROM cost_log WHERE provider = 'mock'
      UNION SELECT article_id FROM article_audit WHERE details->>'mode' = 'mock'
        OR (actor_type = 'pipeline' AND summary LIKE '% in mock mode'));
  UPDATE articles SET pipeline_mode = 'live'
    WHERE pipeline_mode IS NULL AND id IN (SELECT article_id FROM cost_log WHERE provider IN ('anthropic','openai'));
  `)

  // Freeze the JS normalization used for new writes, including non-ASCII whitespace.
  // Keep ambiguous records intact and report their IDs before installing the constraint.
  let after = 0
  for (;;) {
    const { rows } = await db.execute<{ id: number; keyword: string }>(sql`
      SELECT id,keyword FROM articles WHERE id > ${after} ORDER BY id LIMIT 1000`)
    if (!rows.length) break
    const values = rows.map(
      ({ id, keyword }) =>
        sql`(${id}::int, ${keyword.trim().toLowerCase().replace(/\s+/g, ' ')}::text)`,
    )
    await db.execute(
      sql`UPDATE articles a SET keyword_key=v.key FROM (VALUES ${sql.join(values, sql`,`)}) AS v(id,key) WHERE a.id=v.id`,
    )
    after = rows[rows.length - 1].id
  }
  const duplicates = await db.execute<{ ids: string }>(sql`
    SELECT string_agg(id::text, ', ' ORDER BY id) AS ids FROM articles
    GROUP BY keyword_key HAVING count(*)>1 OR keyword_key='' LIMIT 10`)
  if (duplicates.rows.length)
    throw new Error(
      `Resolve blank or duplicate primary keywords before retrying migration. Article IDs (first ten groups): ${duplicates.rows.map((row) => row.ids).join(' / ')}. Archived articles also reserve keywords.`,
    )
  await db.execute(sql`
  CREATE UNIQUE INDEX "articles_keyword_key_idx" ON "articles" USING btree ("keyword_key");
  CREATE INDEX "payload_locked_documents_rels_queue_activity_id_idx" ON "payload_locked_documents_rels" USING btree ("queue_activity_id");`)
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql`

  ALTER TABLE "payload_locked_documents_rels" DROP CONSTRAINT "payload_locked_documents_rels_queue_activity_fk";

  DROP TABLE "queue_activity";
  DROP INDEX "articles_keyword_key_idx";
  DROP INDEX "payload_locked_documents_rels_queue_activity_id_idx";
  ALTER TABLE "articles" DROP COLUMN "keyword_key";
  ALTER TABLE "articles" DROP COLUMN "pipeline_mode";
  ALTER TABLE "corpus_snapshots" DROP COLUMN "mode";
  ALTER TABLE "topic_searches" DROP COLUMN "mode";
  ALTER TABLE "pipeline_runs" DROP COLUMN "execution_snapshot";
  ALTER TABLE "payload_locked_documents_rels" DROP COLUMN "queue_activity_id";
  DROP TYPE "public"."enum_articles_pipeline_mode";
  DROP TYPE "public"."enum_corpus_snapshots_mode";
  DROP TYPE "public"."enum_topic_searches_mode";`)
}
