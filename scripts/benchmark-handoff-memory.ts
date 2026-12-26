import {
  desktopSqlEntries,
  registerDesktopActivationHooks,
  vectorEntry,
} from "../packages/agent/src/runtime/application/eliza-services";

// The scope-index helper also imports the adapter. Load both only after
// installing the desktop hooks so the benchmark uses the intended SDK.
const desktop = process.argv.includes("--desktop");
if (
  desktop &&
  !desktopSqlEntries().some(({ split }) => split.pathname.endsWith(vectorEntry))
)
  throw new Error("Run nub scripts/build-eliza-database.ts first");
const activation = desktop ? registerDesktopActivationHooks(true) : undefined;
const { PGliteClientManager, PgliteDatabaseAdapter, plugin } = await import(
  "@elizaos/plugin-sql"
).finally(() => activation?.deregister());
const { ensureHandoffScopeIndex } = await import(
  "../packages/agent/src/runtime/handoff-scope-index"
);

const agentId = "00000000-0000-0000-0000-000000000000";
const manager = new PGliteClientManager({ dataDir: "memory://" });
const adapter = new PgliteDatabaseAdapter(agentId, manager);
// Re-evaluate the unmodified module after hook removal. Both adapters
// query the same cluster, with identical rows, page cache and indexes.
const published: typeof import("@elizaos/plugin-sql") | undefined = desktop
  ? await import(`${import.meta.resolve("@elizaos/plugin-sql")}?published`)
  : undefined;
const reference =
  published && new published.PgliteDatabaseAdapter(agentId, manager);
try {
  await adapter.initialize();
  if (!plugin.schema) throw Error("Missing SQL schema");
  await adapter.runPluginMigrations([
    { name: plugin.name, schema: plugin.schema },
  ]);
  const db = manager.getConnection();
  await adapter.ensureEmbeddingDimension(768);
  await reference?.ensureEmbeddingDimension(768);
  const entityId = "00000000-0000-0000-0000-000000000001";
  const tableName = "long_term_memories";
  const embedding = Array.from({ length: 768 }, (_, i) => (i % 13) / 13);
  // This disposable, in-memory fixture has no users or gateways. Bulk seed
  // just the two SDK relations without provisioning 100 projects.
  // One known exact match per scope competes with dense distractors.
  const seedStart = performance.now();
  await db.exec(`SET session_replication_role=replica;
INSERT INTO memories(id,type,content,agent_id,entity_id)
SELECT md5(i::text)::uuid,'long_term_memories',jsonb_build_object('text',repeat('test ',50)), '${agentId}',case when i%100=0 then '${entityId}'::uuid else md5((i%100)::text)::uuid end FROM generate_series(1,10000) i;
SELECT setseed(0.25);
INSERT INTO embeddings(memory_id,dim_768)
SELECT md5(i::text)::uuid, CASE WHEN i<=100 THEN ARRAY[${embedding.join(",")}]::real[]
  ELSE ARRAY(SELECT (random()+i*0)::real FROM generate_series(1,768)) END::vector
FROM generate_series(1,10000) i;
SET session_replication_role=origin;ANALYZE memories;ANALYZE embeddings;`);
  console.log({
    seedMs: performance.now() - seedStart,
    relations: (
      await db.query(
        "SELECT relname,pg_total_relation_size(oid) AS bytes,pg_indexes_size(oid) AS index_bytes FROM pg_class WHERE relname IN ('memories','embeddings')",
      )
    ).rows,
  });
  const best = (await db.query<{ id: string }>("SELECT md5('100')::uuid AS id"))
    .rows[0]?.id;
  for (const indexed of [false, true]) {
    if (indexed) {
      const start = performance.now();
      await ensureHandoffScopeIndex(adapter);
      console.log({
        buildMs: performance.now() - start,
        index: (
          await db.query(
            "SELECT pg_relation_size('doolittle_handoff_scope') AS bytes",
          )
        ).rows[0],
      });
    }

    for (const kind of ["recent", "vector"]) {
      const variants = [
        {
          name: desktop ? "desktop" : "published",
          client: adapter,
          samples: [] as number[],
        },
      ];
      if (reference && kind === "vector")
        variants.push({ name: "published", client: reference, samples: [] });
      for (let i = 0; i < (desktop ? 104 : 24); i++) {
        for (const { name, client, samples } of variants.reverse()) {
          const start = performance.now();
          const rows =
            kind === "recent"
              ? await client.getMemories({
                  tableName,
                  agentId,
                  entityId,
                  authorEntityIds: [entityId],
                  includeEmbedding: false,
                  limit: 12,
                })
              : await client.searchMemories({
                  tableName,
                  entityId,
                  embedding,
                  match_threshold: 0.33,
                  limit: 3,
                  includeEmbedding: false,
                });
          if (
            (kind === "vector" && rows[0]?.id !== best) ||
            rows.length !== (kind === "recent" ? 12 : 3) ||
            rows.some((r) => r.entityId !== entityId)
          )
            throw new Error(
              `Invalid scoped ${name} ${kind} results (${rows.length})`,
            );
          if (i >= 3) samples.push(performance.now() - start);
        }
      }
      for (const { name, samples } of variants) {
        samples.sort((x, y) => x - y);
        console.log({
          indexed,
          kind,
          adapter: name,
          p50: samples[Math.floor(samples.length * 0.5)],
          p95: samples[Math.floor(samples.length * 0.95)],
        });
      }
    }
  }
  // Compare the same scoped corpus without changing the SDK-owned schema.
  // A temporary copy is discarded with this in-memory connection.
  if (process.argv.includes("--precision")) {
    for (const type of ["vector", "halfvec"]) {
      const started = performance.now();
      await db.exec(`CREATE TEMP TABLE test_${type} (id uuid, scope uuid, v ${type}(768));
      INSERT INTO test_${type} SELECT memory_id, entity_id, dim_768::${type}(768) FROM embeddings JOIN memories ON memories.id=memory_id;
      CREATE INDEX ON test_${type} (scope);`);
      const loadMs = performance.now() - started;
      const build = performance.now();
      await db.exec(
        `CREATE INDEX ON test_${type} USING hnsw (v ${type}_cosine_ops); ANALYZE test_${type};`,
      );
      const buildMs = performance.now() - build;
      const sizes = async () =>
        (
          await db.query(
            `SELECT pg_total_relation_size('test_${type}') AS bytes,pg_indexes_size('test_${type}') AS indexes`,
          )
        ).rows[0];
      const full = await sizes();
      // Rank the other 99 reports for each query, excluding its own row.
      await db.exec(`CREATE TEMP TABLE ranks_${type} AS
        SELECT q.id, ARRAY(SELECT c.id FROM test_${type} c WHERE c.scope=q.scope AND c.id<>q.id ORDER BY c.v <=> q.v, c.id LIMIT 3) hits
        FROM (SELECT * FROM test_${type} WHERE id IN (SELECT md5(i::text)::uuid FROM generate_series(101,200)i)) q`);
      const recall = (
        await db.query(
          `SELECT count(*) AS hits FROM ranks_vector a JOIN ranks_${type} b USING(id),unnest(a.hits) hit WHERE hit=ANY(b.hits)`,
        )
      ).rows;
      await db.exec(
        `DELETE FROM test_${type} WHERE id IN (SELECT md5(i::text)::uuid FROM generate_series(1,5000)i)`,
      );
      const deleted = await sizes();
      const maintenance = performance.now();
      await db.exec(`VACUUM FULL test_${type}`);
      console.log({
        type,
        loadMs,
        buildMs,
        full,
        recall,
        deleted,
        compactMs: performance.now() - maintenance,
        compacted: await sizes(),
      });
    }
  }
} finally {
  await manager.close();
}
