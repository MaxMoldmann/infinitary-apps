// Vendors the Jcode runtime binary each build carries, from the SDK's own
// pinned optional platform packages (`@1jehuang/jcode-<platform>-<arch>`,
// exact versions in `@1jehuang/jcode-sdk`'s optionalDependencies). A
// packaged app ships the trees outside app.asar (`electron-builder.yml`
// `extraResources`: Contents/Resources/jcode/<platform>-<arch>/jcode, or
// `jcode.exe` on Windows) and resolves them by platform and chip
// (src/core/jcode/jcodeInstance.ts). An unpackaged checkout resolves the
// same vendor tree first.
//
// A Mac universal build carries both chips' binaries side by side, the same
// shape as the app's own git; every other platform carries only the host
// chip, which is what its per-arch package builds.

import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

export type JcodeArch = "arm64" | "x64";
export type JcodePlatform = "darwin" | "linux" | "win32";
export type JcodeTarget = { platform: JcodePlatform; arch: JcodeArch };

const STAMP = ".infinitary-source";

/** The npm package that carries one platform's Jcode binary (the SDK's own map). */
export function jcodePackageName(platform: JcodePlatform, arch: JcodeArch): string {
  return `@1jehuang/jcode-${platform}-${arch}`;
}

/** The binary file name inside the platform package and the vendor folder. */
export function jcodeBinaryName(platform: JcodePlatform): string {
  return platform === "win32" ? "jcode.exe" : "jcode";
}

/**
 * The trees one build on this host carries: both Mac chips, because the app
 * ships universal, and the host chip alone on Linux and Windows.
 */
export function jcodeTargets(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): JcodeTarget[] {
  if (platform === "darwin") {
    return [
      { platform: "darwin", arch: "arm64" },
      { platform: "darwin", arch: "x64" },
    ];
  }
  if (platform !== "linux" && platform !== "win32") return [];
  return [{ platform, arch: arch === "arm64" ? "arm64" : "x64" }];
}

/** The installed SDK's folder, from its resolved entry (`dist/index.js` under pnpm or npm). */
function sdkPackageDir(cwd: string): string {
  const entry = createRequire(join(cwd, "package.json")).resolve("@1jehuang/jcode-sdk");
  return dirname(dirname(entry));
}

/** The exact version the SDK pins its platform packages to. */
export function pinnedJcodeVersion(cwd: string = root, platform: JcodePlatform = "darwin", arch: JcodeArch = "arm64"): string {
  const sdkDir = sdkPackageDir(cwd);
  const sdk = JSON.parse(readFileSync(join(sdkDir, "package.json"), "utf8")) as {
    optionalDependencies?: Record<string, string>;
  };
  const version = sdk.optionalDependencies?.[jcodePackageName(platform, arch)];
  if (!version) {
    throw new Error(`@1jehuang/jcode-sdk names no optional dependency for ${platform}-${arch}`);
  }
  return version;
}

export type BundledJcodeOptions = {
  vendorDir?: string;
  cwd?: string;
  targets?: JcodeTarget[];
  /** The installed optional package's folder; tests point at a stand-in. */
  packageDirFor?: (platform: JcodePlatform, arch: JcodeArch) => string | undefined;
};

export function ensureBundledJcode({
  vendorDir = join(root, "vendor", "jcode"),
  cwd = root,
  targets = jcodeTargets(),
  packageDirFor,
}: BundledJcodeOptions = {}): void {
  for (const { platform, arch } of targets) {
    const name = jcodePackageName(platform, arch);
    const pinned = pinnedJcodeVersion(cwd, platform, arch);
    const packageDir =
      packageDirFor?.(platform, arch) ??
      join(dirname(dirname(sdkPackageDir(cwd))), name);
    const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")) as {
      version?: string;
    };
    if (manifest.version !== pinned) {
      throw new Error(
        `${name} is ${String(manifest.version)} where @1jehuang/jcode-sdk pins ${pinned}`,
      );
    }
    const binaryName = jcodeBinaryName(platform);
    const source = join(packageDir, "bin", binaryName);
    if (!existsSync(source)) {
      throw new Error(`${name} carries no bin/${binaryName}`);
    }
    const dir = join(vendorDir, `${platform}-${arch}`);
    const target = join(dir, binaryName);
    const stamp = `${name} ${manifest.version} ${statSync(source).size}\n`;
    const stampFile = join(dir, STAMP);
    if (
      existsSync(target) &&
      existsSync(stampFile) &&
      readFileSync(stampFile, "utf8") === stamp &&
      (statSync(target).mode & 0o111) === 0o111
    ) {
      continue;
    }
    mkdirSync(dir, { recursive: true });
    const partial = `${target}.${process.pid}.partial`;
    rmSync(partial, { force: true });
    copyFileSync(source, partial);
    if (platform !== "win32") chmodSync(partial, 0o755);
    renameSync(partial, target);
    writeFileSync(stampFile, stamp);
    console.log(`[infinitary] the app's Jcode runtime for ${platform}-${arch} is in ${target}`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    ensureBundledJcode();
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(
      `[infinitary] the app's Jcode runtime could not be prepared (${reason}). ` +
        "A packaged build cannot ship without it - check the installed packages and re-run `pnpm install`.",
    );
    process.exit(1);
  }
}
