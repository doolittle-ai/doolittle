import { createRequire } from "node:module";

type SkillTools = typeof import("@elizaos/skills/index");
let tools: SkillTools | undefined;

// Path discovery is used at boot. Parsing and serializing skill files is
// synchronous, but only needed when reading or writing the actual catalog.
export function skillTools(): SkillTools {
  tools ??= createRequire(import.meta.url)(
    "@elizaos/skills/index",
  ) as SkillTools;
  return tools;
}
