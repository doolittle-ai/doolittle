import { builtinModules } from "node:module";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { defineConfig } from "vite";
import { desktopBuildInventoryPlugin } from "./scripts/desktop-build-inventory.ts";

const desktopRoot = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  plugins: [
    desktopBuildInventoryPlugin({ surface: "main", desktopRoot }),
    {
      name: "doolittle-protocol-exports",
      transform: {
        filter: { id: /\/@elizaos\/core\/dist\/protocol\.js$/ },
        handler(code) {
          // Keep the SDK deadline helper. Its public barrel also re-exports
          // hundreds of unrelated contracts. Leave executable modules alone.
          const { body } = this.parse(code);
          if (
            body.every(
              (node) =>
                node.type === "ExportAllDeclaration" ||
                (node.type === "ExportNamedDeclaration" && node.source),
            )
          ) {
            return { code, moduleSideEffects: false };
          }
        },
      },
    },
    {
      name: "doolittle-tray-images",
      async buildStart() {
        // Keep the Dock artwork at full resolution. AppKit retains decoded
        // images for the menu bar even while the main window is hidden.
        const icon = fileURLToPath(
          new URL("./assets/icon.png", import.meta.url),
        );
        this.addWatchFile(icon);
        for (const scale of [1, 2]) {
          this.emitFile({
            type: "asset",
            fileName: scale === 1 ? "tray.png" : "tray@2x.png",
            source: await sharp(icon)
              .resize(18 * scale, 18 * scale)
              .png()
              .toBuffer(),
          });
        }
      },
    },
  ],
  resolve: {
    conditions: ["module", "node", "development|production"],
    mainFields: ["module", "jsnext:main", "jsnext"],
  },
  build: {
    emptyOutDir: true,
    lib: {
      entry: "src/main/index.ts",
      formats: ["es"],
      fileName: () => "main.mjs",
    },
    outDir: "dist/main",
    rolldownOptions: {
      external: [
        "electron",
        "electron-updater",
        ...builtinModules,
        ...builtinModules.map((name) => `node:${name}`),
      ],
      output: {
        banner:
          'import { createRequire as __doolittleCreateRequire } from "node:module";import { fileURLToPath as __doolittleFileURLToPath } from "node:url";import { dirname as __doolittleDirname } from "node:path";const require = __doolittleCreateRequire(import.meta.url);const __filename = __doolittleFileURLToPath(import.meta.url);const __dirname = __doolittleDirname(__filename);',
      },
    },
    sourcemap: process.env.DOOLITTLE_DESKTOP_SOURCEMAPS === "1",
    target: "node24",
  },
});
