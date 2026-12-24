import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * The command process's entry (src/core/axi/axiProcess.ts) built the way
 * the app builds it - one file, its imports inlined - so a test forks the
 * real thing with plain Node, as `sqlProcessBundle` does for the query
 * process. SQLite's native module stays where it is installed, named by its
 * full path, as the app's build keeps it outside the bundle: inlined into an
 * ES module, its `require.main` check throws before the command answers.
 *
 * Each language's catalog module stays outside too. The command process never
 * loads one, so the built file is the same byte for byte, but Rollup parses
 * every module a dynamic import names before it drops the unused ones, and the
 * language modules alone raise the build's peak heap by about 1 GB.
 *
 * Plain Node runs this file (`node tests/helpers/axiProcessBuild.ts <folder>`),
 * so it imports nothing of the project's own, and Vite loads only when a build
 * starts.
 */
export async function buildAxiProcess(outDir: string): Promise<string> {
  const { build, runnerImport } = await import("vite");
  // Read from this file's own address so Node, Vitest and Playwright's ESM loader all find the repo root.
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const sqlite = pathToFileURL(
    createRequire(join(root, "package.json")).resolve("better-sqlite3"),
  ).href;
  // Vite reads these two: they import as the app's sources do, which plain Node cannot.
  const load = async <T>(path: string) => (await runnerImport<T>(join(root, path))).module;
  const { contractChangeFiles } = await load<
    typeof import("../../src/core/connection/contractChanges")
  >("src/core/connection/contractChanges.ts");
  const { contractRevisionFiles } = await load<
    typeof import("../../src/core/prompts/contractVersion")
  >("src/core/prompts/contractVersion.ts");
  await build({
    configFile: false,
    logLevel: "silent",
    root,
    // The app build bakes these folder lists in (electron.vite.config.ts); a bundle
    // importing either contract module has no source folder beside it to read.
    define: {
      __FM_CONTRACT_REVISIONS__: JSON.stringify(
        contractRevisionFiles(resolve(root, "src/core/prompts/contract-revisions")),
      ),
      __INF_CONTRACT_CHANGES__: JSON.stringify(
        contractChangeFiles(resolve(root, "src/shared/contract-changes")),
      ),
    },
    resolve: {
      alias: {
        "@core": resolve(root, "src/core"),
        "@shared": resolve(root, "src/shared"),
      },
    },
    ssr: { noExternal: true, target: "node" },
    build: {
      ssr: resolve(root, "src/core/axi/axiProcess.ts"),
      outDir,
      emptyOutDir: false,
      minify: false,
      target: "node24",
      rollupOptions: {
        external: ["better-sqlite3", /\/i18n\/translations\/[^/]+\.generated\.ts$/],
        output: {
          format: "es",
          entryFileNames: "axiProcess.mjs",
          paths: { "better-sqlite3": sqlite },
        },
      },
    },
  });
  return join(outDir, "axiProcess.mjs");
}

// Vitest's own process runs it once per run (tests/helpers/axiProcessRunBundle.ts).
if (import.meta.main) {
  const [outDir] = process.argv.slice(2);
  if (!outDir) throw new Error("usage: node tests/helpers/axiProcessBuild.ts <folder>");
  await buildAxiProcess(outDir);
}
