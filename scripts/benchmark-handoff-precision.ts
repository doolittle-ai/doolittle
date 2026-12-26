// Evaluate real paraphrases without sending any user data to an embedding provider.
import {
  PGliteClientManager,
  PgliteDatabaseAdapter,
} from "@elizaos/plugin-sql";

const cases = [
  ["The bakery sells rye bread.", "Where can I buy a loaf?"],
  [
    "The car mechanic works at Juniper Garage.",
    "Where should I take my automobile for repairs?",
  ],
  ["The library opens every Tuesday.", "When can I borrow books?"],
  [
    "The veterinary clinic for pets is Saffron.",
    "Which animal hospital treats my dog?",
  ],
  [
    "The train leaves platform twelve.",
    "Where do I board the railway service?",
  ],
  [
    "The project uses SQLite for local persistence.",
    "What database stores our data offline?",
  ],
  [
    "The release pipeline requires a signed build.",
    "What signing requirement applies before we ship?",
  ],
  [
    "The client reads messages through a loopback API.",
    "How does the app fetch chats locally?",
  ],
  [
    "The login session expires in five minutes.",
    "How long does authentication last?",
  ],
  [
    "Uploaded photos are resized to 1024 pixels.",
    "What dimensions do images get scaled to?",
  ],
  [
    "The weekend ferry docks at North Pier.",
    "Where does the passenger boat arrive?",
  ],
  [
    "Use the staging cluster for integration tests.",
    "Which environment should I use to check integrations?",
  ],
];
const port = Number(process.env.DOOLITTLE_HANDOFF_OLLAMA_PORT ?? 11434);
if (!Number.isInteger(port) || port < 1 || port > 65535)
  throw Error("Invalid Ollama port");
const response = await fetch(`http://127.0.0.1:${port}/api/embed`, {
  method: "POST",
  redirect: "error",
  signal: AbortSignal.timeout(60000),
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    model: process.env.DOOLITTLE_HANDOFF_EMBEDDING ?? "nomic-embed-text:latest",
    input: cases.flat(),
  }),
});
if (!response.ok) throw Error("Embedding request failed");
const { embeddings } = (await response.json()) as { embeddings: number[][] };
if (
  embeddings.length !== cases.length * 2 ||
  embeddings.some((v) => v.length !== 768 || !v.every(Number.isFinite))
)
  throw Error("Expected one 768-dimensional vector per input");
const manager = new PGliteClientManager({ dataDir: "memory://" });
const adapter = new PgliteDatabaseAdapter(
  "00000000-0000-0000-0000-000000000000",
  manager,
);
try {
  await adapter.initialize();
  const db = manager.getConnection();
  await db.exec(
    "CREATE EXTENSION IF NOT EXISTS vector; CREATE TEMP TABLE corpus(id int, report vector(768), query vector(768))",
  );
  for (let i = 0; i < cases.length; i++)
    await db.query("INSERT INTO corpus VALUES ($1,$2,$3)", [
      i,
      JSON.stringify(embeddings[2 * i]),
      JSON.stringify(embeddings[2 * i + 1]),
    ]);
  for (const type of ["vector", "halfvec"]) {
    const { rows } = await db.query<{ id: number; hits: number[] }>(
      `SELECT q.id, ARRAY(SELECT c.id FROM corpus c WHERE (c.report::${type} <=> q.query::${type}) <= 0.67 ORDER BY c.report::${type} <=> q.query::${type},c.id LIMIT 3) hits FROM corpus q ORDER BY q.id`,
    );
    console.log({
      type,
      questions: rows.length,
      top1: rows.filter((r) => r.id === r.hits[0]).length,
      top3: rows.filter((r) => r.hits.includes(r.id)).length,
      misses: rows.filter((r) => !r.hits.includes(r.id)).map((r) => r.id),
    });
  }
} finally {
  await manager.close();
}
