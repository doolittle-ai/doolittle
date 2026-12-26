// Run explicitly after nub run sdk:core with a fresh Node ESM cache.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  desktopDrizzleArchive,
  desktopPgliteEntry,
  desktopSqlEntries,
  migrationChunk,
  registerDesktopActivationHooks,
} from "../../packages/agent/src/runtime/application/eliza-services.ts";

const archive = desktopDrizzleArchive();
assert.ok(archive, "Run nub run sdk:core first");
const entries = desktopSqlEntries();
const migration = entries.find(({ url }) =>
  url.pathname.endsWith(migrationChunk),
);
assert.ok(migration, "Missing the optimized SQL migration module");
const adapter = entries.find(
  ({ url }) => url.href === import.meta.resolve("@elizaos/plugin-sql"),
);
assert.ok(adapter, "Missing the optimized SQL adapter");
const engine = desktopPgliteEntry();
assert.ok(engine, "Missing the optimized PGlite artifact loader");
let warmed = false;
const reads = [];
const disk = registerHooks({
  load(url, context, next) {
    if (url === engine.split.href) warmed = true;
    if (url.includes("/node_modules/drizzle-orm/")) reads.push(url);
    return next(url, context);
  },
});
const activation = registerDesktopActivationHooks(true);
const modules = new Set();
const observer = registerHooks({
  load(url, context, next) {
    const result = next(url, context);
    if (url.includes("/node_modules/drizzle-orm/")) {
      modules.add(url);
      assert.ok(
        readFileSync(new URL(url)).equals(Buffer.from(result.source)),
        url,
      );
    }
    return result;
  },
});
const sql = await import("@elizaos/plugin-sql").finally(() => {
  observer.deregister();
  activation.deregister();
  disk.deregister();
});
assert.ok(modules.size > 0);
assert.deepEqual(reads, [], "Drizzle graph escaped the archive");
const pg = await import(new URL("pg-core/index.js", archive));
assert.equal(
  pg.PgText,
  (await import(new URL("pg-core/columns/text.js", archive))).PgText,
);
assert.equal(
  sql.PgliteDatabaseAdapter,
  (await import("@elizaos/plugin-sql")).PgliteDatabaseAdapter,
);
const table = pg.pgTable("notes", { body: pg.text("body") });
for (const driver of ["pglite", "node-postgres"]) {
  const { drizzle } = await import(new URL(`${driver}/index.js`, archive));
  assert.equal(
    drizzle.mock().select().from(table).toSQL().sql,
    'select "body" from "notes"',
  );
}

// Re-evaluate the published module after hook removal. A changed fingerprint
// would make an unchanged database appear to require a migration on every wake.
const published = await import(`${migration.url.href}?published`);
const stock = await import(`${adapter.url.href}?published`);
assert.notEqual(sql.PgliteDatabaseAdapter, stock.PgliteDatabaseAdapter);
const snapshot = await sql.generateSnapshot(sql.schema);
assert.ok(Object.keys(snapshot.tables).length);
assert.notEqual(sql.hashSnapshot, published.hashSnapshot);
for (const value of [
  snapshot,
  {},
  { tables: { "é🐦": { name: "世界", value: "x".repeat(200000) } } },
]) {
  assert.equal(sql.hashSnapshot(value), published.hashSnapshot(value));
}
console.log(
  modules.size,
  "Drizzle sources matched,",
  Object.keys(snapshot.tables).length,
  "tables verified",
);

// Use an isolated disk cluster. Verify that the SDK can reopen it with the
// same extension functions and persisted data after the hooks are gone.
assert.ok(warmed, "Expected the local PGlite activation path");

async function checkVectorSearch(manager, client) {
  const agentId = "00000000-0000-0000-0000-000000000001";
  const entityId = "00000000-0000-0000-0000-000000000002";
  const optimized = new sql.PgliteDatabaseAdapter(agentId, manager);
  const original = new stock.PgliteDatabaseAdapter(agentId, manager);
  await optimized.initialize();
  await optimized.runPluginMigrations([
    { name: sql.plugin.name, schema: sql.plugin.schema },
  ]);
  // Equal distances in the same scope, a weaker hit and two out-of-scope
  // exact matches. Keep timestamps equal to exercise the final ID tie break.
  await client.exec(`
    BEGIN;
    SET LOCAL session_replication_role=replica;
    INSERT INTO memories(id,type,content,agent_id,entity_id,created_at)
      SELECT md5(i::text)::uuid, 'long_term_memories', jsonb_build_object('text',i::text),
        CASE WHEN i=4 THEN md5('other')::uuid ELSE '${agentId}'::uuid END,
        CASE WHEN i=5 THEN md5('other')::uuid ELSE '${entityId}'::uuid END, now()
      FROM generate_series(1,5) i;
    INSERT INTO embeddings(memory_id,dim_384)
      SELECT md5(i::text)::uuid, (ARRAY[1, CASE WHEN i=3 THEN 2 ELSE 0 END]::real[] ||
        array_fill(0::real, ARRAY[382]))::vector FROM generate_series(1,5) i;
    COMMIT;
  `);
  const query = {
    tableName: "long_term_memories",
    entityId,
    embedding: [1, ...Array(383).fill(0)],
    limit: 5,
    includeEmbedding: false,
  };
  const expected = await original.searchMemories(query);
  assert.equal(expected.length, 3);
  const execute = client.query;
  const bindings = [];
  client.query = (statement, params, ...rest) => {
    if (statement.includes("<=>"))
      bindings.push(
        params.filter((p) => typeof p === "string" && p.startsWith("[")).length,
      );
    return execute.call(client, statement, params, ...rest);
  };
  try {
    assert.deepEqual(await optimized.searchMemories(query), expected);
    assert.deepEqual(bindings, [1], "The query vector must be bound only once");
  } finally {
    client.query = execute;
  }
  for (const options of [
    { limit: 1, offset: 1, includeEmbedding: true },
    { match_threshold: 0.8 },
    { embedding: [0, 1, ...Array(382).fill(0)] },
  ]) {
    const params = { ...query, ...options };
    assert.deepEqual(
      await optimized.searchMemories(params),
      await original.searchMemories(params),
    );
  }
}

const directory = mkdtempSync(join(tmpdir(), "doolittle-pglite-"));
try {
  for (const fresh of [true, false]) {
    const manager = new sql.PGliteClientManager({ dataDir: directory });
    try {
      await manager.initialize();
      const client = manager.getConnection();
      if (fresh)
        await client.exec(`
        CREATE EXTENSION IF NOT EXISTS vector;
        CREATE EXTENSION IF NOT EXISTS fuzzystrmatch;
        CREATE EXTENSION IF NOT EXISTS pg_trgm;
        CREATE TABLE notes (body text, embedding vector(2));
        INSERT INTO notes VALUES ('hello', '[3,4]');
      `);
      const { rows } = await client.query(`
        SELECT embedding <-> '[0,0]' AS distance,
          levenshtein(body,'hell') AS edits,
          similarity(body,'hello') AS score FROM notes
      `);
      assert.deepEqual(rows, [{ distance: 5, edits: 1, score: 1 }]);
      if (!fresh) await checkVectorSearch(manager, client);
    } finally {
      await manager.close();
    }
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
