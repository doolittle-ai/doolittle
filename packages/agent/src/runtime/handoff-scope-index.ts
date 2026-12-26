import { PgliteDatabaseAdapter } from "@elizaos/plugin-sql";

// ElizaOS indexes vector distance and memory IDs. The other side of the join
// needs the same agent/entity filter as the recent-report fallback. Keep
// index maintenance off shared Postgres and out of foreground activation.
export async function ensureHandoffScopeIndex(adapter: unknown) {
  if (!(adapter instanceof PgliteDatabaseAdapter)) return;
  await adapter
    .getRawConnection()
    .exec(
      "CREATE INDEX IF NOT EXISTS doolittle_handoff_scope ON memories(agent_id, entity_id) WHERE type = 'long_term_memories'",
    );
}
