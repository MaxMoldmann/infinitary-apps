// Vendors the Jcode runtime files each build carries from Jcode's own
// GitHub release assets. A packaged app ships the trees outside app.asar
// (`electron-builder.yml` `extraResources`: Contents/Resources/jcode/
// <platform>-<arch>/jcode, or `jcode.exe` on Windows, with any sibling
// payload) and resolves them by platform and chip
// (src/core/jcode/jcodeInstance.ts). An unpackaged checkout resolves the
// same vendor tree first.
//
// The npm SDK stays pinned to @1jehuang/jcode-sdk 1.2.0 for the JavaScript
// client; its platform packages stop at Jcode v0.94.0, so the runtime comes
// from the pinned Jcode GitHub release instead. Each asset is checked against
// the SHA-256 published in that release's SHA256SUMS before anything is
// unpacked, cached under ~/Library/Caches so a reinstall costs no download
// (or in the folder INFINITARY_BUNDLED_JCODE_CACHE names), and the vendor
// tree carries a stamp naming the release asset, checksum and unpacked files.
//
// A Mac universal build carries both chips' binaries side by side, the same
// shape as the app's own git; every other platform carries only the host
// chip, which is what its per-arch package builds.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

export type JcodeArch = "arm64" | "x64";
export type JcodePlatform = "darwin" | "linux" | "win32";
export type JcodeTarget = { platform: JcodePlatform; arch: JcodeArch };

const STAMP = ".infinitary-source";

/** The Jcode release whose runtime the packaged app carries, as package.json pins it. */
export const JCODE_RELEASE_TAG = (
  JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    config?: { jcodeRelease?: string };
  }
).config?.jcodeRelease as string;
if (!JCODE_RELEASE_TAG) throw new Error("package.json config.jcodeRelease is missing");

export type JcodeReleaseAsset = {
  /** The file name in the GitHub release. */
  name: string;
  /** Its published SHA-256 from the release's SHA256SUMS. */
  sha256: string;
  /** A tarball holding a launcher and any sibling payload, or the executable itself on Windows. */
  archive: "tar.gz" | "binary";
  /** The address to download from; the pinned release asset unless a test names one. */
  url?: string;
};

const RELEASE_ASSETS: Record<string, JcodeReleaseAsset> = {
  "darwin-arm64": {
    name: "jcode-macos-aarch64.tar.gz",
    sha256: "ccd1989411952423f0e69190c02caa2456d5ce24c56cf5fa650b773834e43387",
    archive: "tar.gz",
  },
  "darwin-x64": {
    name: "jcode-macos-x86_64.tar.gz",
    sha256: "0bddc3b4771ba9924f13e0696ac6fd2644afa2264ee143477ce884bfc66a4310",
    archive: "tar.gz",
  },
  "linux-arm64": {
    name: "jcode-linux-aarch64.tar.gz",
    sha256: "e2a90ddfa1136bcaf4d81c05dea31907e50c457f29f9a4b2dbde45e4ecb452d2",
    archive: "tar.gz",
  },
  "linux-x64": {
    name: "jcode-linux-x86_64.tar.gz",
    sha256: "f0bc5309c43a7c62f8c238de6f7ca1ebfe786062ee76c04a7f1b52fdabdd7b00",
    archive: "tar.gz",
  },
  "win32-arm64": {
    name: "jcode-windows-aarch64.exe",
    sha256: "3b080262b2a0a8d7335819836777be1a4ae8b361f74a774afe7802b4ae8e2e3f",
    archive: "binary",
  },
  "win32-x64": {
    name: "jcode-windows-x86_64.exe",
    sha256: "141718a79b8229841828d700e94dc0549a6914e537f9d39b60ce8c0506423ccc",
    archive: "binary",
  },
};

/** The binary file name inside the release archive and the vendor folder. */
export function jcodeBinaryName(platform: JcodePlatform): string {
  return platform === "win32" ? "jcode.exe" : "jcode";
}

/** The pinned release asset for one target. */
export function jcodeReleaseAsset(
  platform: JcodePlatform,
  arch: JcodeArch,
): JcodeReleaseAsset {
  const asset = RELEASE_ASSETS[`${platform}-${arch}`];
  if (!asset) throw new Error(`Jcode has no release asset for ${platform}-${arch}`);
  return asset;
}

function releaseAssetUrl(asset: JcodeReleaseAsset): string {
  return (
    asset.url ??
    `https://github.com/1jehuang/jcode/releases/download/${JCODE_RELEASE_TAG}/${asset.name}`
  );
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

function defaultCacheDir(): string {
  const base =
    process.platform === "darwin"
      ? join(homedir(), "Library", "Caches")
      : process.env.XDG_CACHE_HOME || process.env.LOCALAPPDATA || join(homedir(), ".cache");
  return join(base, "infinitary", "bundled-jcode");
}

function sha256(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(file)
      .on("error", reject)
      .on("data", (chunk) => hash.update(chunk))
      .on("end", () => resolve(hash.digest("hex")));
  });
}

async function cachedAsset(asset: JcodeReleaseAsset, cacheDir: string): Promise<string> {
  mkdirSync(cacheDir, { recursive: true });
  const file = join(cacheDir, asset.name);
  if (existsSync(file) && (await sha256(file)) === asset.sha256) return file;
  rmSync(file, { force: true });
  console.log(`[infinitary] downloading Jcode ${JCODE_RELEASE_TAG}: ${asset.name}`);
  const response = await fetch(releaseAssetUrl(asset), {
    headers: { Accept: "application/octet-stream" },
  });
  if (!response.ok || !response.body) {
    throw new Error(`${releaseAssetUrl(asset)} answered ${response.status}`);
  }
  const partial = `${file}.${process.pid}.partial`;
  await pipeline(
    Readable.fromWeb(response.body as import("node:stream/web").ReadableStream),
    createWriteStream(partial),
  );
  const actual = await sha256(partial);
  if (actual !== asset.sha256) {
    rmSync(partial, { force: true });
    throw new Error(`${asset.name} checksum ${actual}, expected ${asset.sha256}`);
  }
  renameSync(partial, file);
  return file;
}

function archiveFiles(dir: string, prefix = ""): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const relative = prefix ? join(prefix, entry.name) : entry.name;
    if (entry.isFile()) files.push(relative);
    else if (entry.isDirectory()) files.push(...archiveFiles(join(dir, entry.name), relative));
  }
  return files;
}

function unpackArchive(archive: string, asset: JcodeReleaseAsset, scratch: string): string[] {
  rmSync(scratch, { recursive: true, force: true });
  mkdirSync(scratch, { recursive: true });
  const tar = process.platform === "darwin" ? "/usr/bin/tar" : "tar";
  const untar = spawnSync(tar, ["-xzf", archive, "-C", scratch], { encoding: "utf8" });
  if (untar.status !== 0) {
    throw new Error(
      `could not unpack ${asset.name}: ${untar.stderr?.trim() || untar.error?.message || "tar failed"}`,
    );
  }
  const files = archiveFiles(scratch);
  if (files.length === 0) throw new Error(`${asset.name} carries no files`);
  return files;
}

/**
 * Whether the vendor folder holds every file the last unpack wrote, executable,
 * under the current release's stamp. The stamp's first line names the release
 * asset; each later line is one vendor-relative file name, so a tree left by
 * an older unpacker (its stamp has no file list) or with a deleted payload is
 * unpacked again instead of skipped.
 */
function completeVendorTree(
  dir: string,
  stampFile: string,
  header: string,
  launcher: string,
  platform: JcodePlatform,
): boolean {
  if (!existsSync(stampFile)) return false;
  const [recorded, ...entries] = readFileSync(stampFile, "utf8").split("\n");
  if (recorded !== header) return false;
  const files = entries.filter((line) => line.length > 0);
  if (files.length === 0 || !files.includes(launcher)) return false;
  return files.every((file) => {
    if (file.startsWith("/") || file.split(/[\\/]/u).includes("..")) return false;
    const filePath = join(dir, file);
    if (!existsSync(filePath)) return false;
    const stats = statSync(filePath);
    if (!stats.isFile()) return false;
    return platform === "win32" || (stats.mode & 0o111) === 0o111;
  });
}

export type BundledJcodeOptions = {
  vendorDir?: string;
  cacheDir?: string;
  targets?: JcodeTarget[];
  /** The release asset for a target; the pinned release unless a test names one. */
  assetFor?: (platform: JcodePlatform, arch: JcodeArch) => JcodeReleaseAsset;
};

export async function ensureBundledJcode({
  vendorDir = join(root, "vendor", "jcode"),
  cacheDir = process.env.INFINITARY_BUNDLED_JCODE_CACHE || defaultCacheDir(),
  targets = jcodeTargets(),
  assetFor = jcodeReleaseAsset,
}: BundledJcodeOptions = {}): Promise<void> {
  for (const { platform, arch } of targets) {
    const asset = assetFor(platform, arch);
    const binaryName = jcodeBinaryName(platform);
    const dir = join(vendorDir, `${platform}-${arch}`);
    const target = join(dir, binaryName);
    const stampFile = join(dir, STAMP);
    const stampHeader = `${JCODE_RELEASE_TAG} ${asset.name} ${asset.sha256}`;
    if (completeVendorTree(dir, stampFile, stampHeader, binaryName, platform)) continue;
    const archive = await cachedAsset(asset, cacheDir);
    const scratch = join(cacheDir, "unpack", `${asset.name}.${process.pid}.partial`);
    try {
      const copies: { source: string; destination: string }[] = [];
      let vendorFiles: string[];
      if (asset.archive === "binary") {
        copies.push({ source: archive, destination: target });
        vendorFiles = [binaryName];
      } else {
        const files = unpackArchive(archive, asset, scratch);
        const launcherName = asset.name.replace(/\.tar\.gz$/, "");
        const launcher =
          files.find((file) => file === launcherName) ??
          (files.length === 1 ? files[0] : undefined);
        if (!launcher) throw new Error(`${asset.name} carries no launcher ${launcherName}`);
        vendorFiles = files.map((file) => (file === launcher ? binaryName : file)).sort();
        for (const file of files) {
          copies.push({
            source: join(scratch, file),
            destination: file === launcher ? target : join(dir, file),
          });
        }
      }
      mkdirSync(dir, { recursive: true });
      for (const { source, destination } of copies) {
        mkdirSync(dirname(destination), { recursive: true });
        const partial = `${destination}.${process.pid}.partial`;
        rmSync(partial, { force: true });
        copyFileSync(source, partial);
        if (platform !== "win32") chmodSync(partial, 0o755);
        renameSync(partial, destination);
      }
      writeFileSync(stampFile, `${stampHeader}\n${vendorFiles.join("\n")}\n`);
      console.log(
        `[infinitary] the app's Jcode runtime for ${platform}-${arch} (${JCODE_RELEASE_TAG}) is in ${target}`,
      );
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    await ensureBundledJcode();
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(
      `[infinitary] the app's Jcode runtime could not be prepared (${reason}). ` +
        "A packaged build cannot ship without it - check network access and re-run `pnpm install`.",
    );
    process.exit(1);
  }
}
