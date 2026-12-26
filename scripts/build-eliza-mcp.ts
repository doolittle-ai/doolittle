// Keep the pinned plugin, including all server policy and validation, intact.
// Only the constructors used to open a connection or validate a schema move
// off the plugin registration path.
import { createHash } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import {
  serviceCommit,
  serviceEntry,
} from "../packages/agent/src/runtime/application/eliza-services";

const entry = new URL(import.meta.resolve("@elizaos/plugin-mcp"));
const expected = new URL(
  "../node_modules/@elizaos/plugin-mcp/dist/index.js",
  import.meta.url,
);
const pkg = JSON.parse(readFileSync(new URL("../package.json", entry), "utf8"));
const source = readFileSync(entry, "utf8");
if (
  entry.href !== expected.href ||
  pkg.name !== "@elizaos/plugin-mcp" ||
  pkg.gitHead !== serviceCommit ||
  createHash("sha256").update(source).digest("hex") !==
    "56c6d56dec343584a6e33bb60359e98fa61767767d858a80ac48cc6b50975571"
)
  throw new Error("Expected the pinned local ElizaOS MCP plugin");

let output = source
  .replace('import Ajv from "ajv";', "")
  .replace(
    "const isolated = new Ajv(",
    'const Ajv = moduleRequire("ajv"); const isolated = new Ajv(',
  );
for (const [name, file] of [
  ["Client", "index"],
  ["SSEClientTransport", "sse"],
  ["StdioClientTransport", "stdio"],
  ["StreamableHTTPClientTransport", "streamableHttp"],
]) {
  const specifier = JSON.stringify(
    `@modelcontextprotocol/sdk/client/${file}.js`,
  );
  output = output
    .replace(`import { ${name} } from ${specifier};`, "")
    .replace(`new ${name}(`, `new (await import(${specifier})).${name}(`);
}
const temp = new URL(`.${serviceEntry}.${process.pid}`, entry);
writeFileSync(temp, output, { flag: "wx" });
renameSync(temp, new URL(serviceEntry, entry));
