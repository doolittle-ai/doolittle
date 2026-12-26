import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import desktopPackage from "./package.json" with { type: "json" };
import { desktopBuildInventoryPlugin } from "./scripts/desktop-build-inventory.ts";

const desktopRoot = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  define: {
    "import.meta.env.VITE_DOOLITTLE_DESKTOP_VERSION": JSON.stringify(
      desktopPackage.version,
    ),
    "import.meta.env.VITE_DOOLITTLE_DESKTOP_HOMEPAGE": JSON.stringify(
      desktopPackage.homepage,
    ),
  },
  plugins: [
    process.env.DOOLITTLE_DESKTOP_EDITOR === "plain" && {
      name: "doolittle-plain-editor",
      enforce: "pre",
      resolveId(source, importer) {
        if (
          importer?.startsWith(desktopRoot) &&
          /^(?:\.\.\/components|\.)\/CodeEditor$/.test(source)
        )
          return fileURLToPath(
            new URL(
              "./src/renderer/components/PlainEditor.tsx",
              import.meta.url,
            ),
          );
      },
    },
    desktopBuildInventoryPlugin({ surface: "renderer", desktopRoot }),
    react(),
    tailwindcss(),
  ],
  base: "./",
  build: {
    outDir: "dist/renderer",
    emptyOutDir: true,
  },
});
