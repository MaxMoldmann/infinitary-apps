import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ensureBundledJcode,
  JCODE_RELEASE_TAG,
  type JcodeReleaseAsset,
} from "../scripts/ensure-bundled-jcode";
import { hostEnv } from "../src/core/hostEnv";
import { claimedPort } from "./helpers/claimedPort";
import { scratchDir } from "./helpers/scratchDirs";

/**
 * `scripts/ensure-bundled-jcode.ts` fetches the packaged Jcode runtime from
 * Jcode's GitHub release rather than the npm SDK's older platform packages.
 * These run the script against a stand-in for that server, with real archives
 * and checksums, and carry to the next runner only the files the cache step
 * names, as actions/cache does.
 */

describe("ensure-bundled-jcode.ts", () => {
  it("verifies a release asset's checksum, unpacks it, and serves the next runner from its cache", async () => {
    const tarSource = join(scratchDir("jcode-archive-"), "jcode-linux-x86_64");
    mkdirSync(join(tarSource, ".."), { recursive: true });
    writeFileSync(tarSource, randomBytes(2048));
    const archive = `${tarSource}.tar.gz`;
    const packed = spawnSync(
      "tar",
      ["-czf", archive, "-C", join(tarSource, ".."), basename(tarSource)],
      { env: hostEnv() },
    );
    expect(packed.status, String(packed.stderr)).toBe(0);
    const archiveBody = readFileSync(archive);
    const archiveSha = createHash("sha256").update(archiveBody).digest("hex");
    const exeBody = randomBytes(1024);
    const exeSha = createHash("sha256").update(exeBody).digest("hex");

    const asked: string[] = [];
    const server = createServer((request, response) => {
      asked.push(request.url ?? "");
      if (request.url === "/jcode-linux-x86_64.tar.gz") response.writeHead(200).end(archiveBody);
      else if (request.url === "/jcode-windows-x86_64.exe") response.writeHead(200).end(exeBody);
      else response.writeHead(404).end();
    });
    const port = await claimedPort();
    await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${port}`;
    const assets = new Map<string, JcodeReleaseAsset>([
      [
        "linux-x64",
        {
          name: "jcode-linux-x86_64.tar.gz",
          sha256: archiveSha,
          archive: "tar.gz",
          url: `${base}/jcode-linux-x86_64.tar.gz`,
        },
      ],
      [
        "win32-x64",
        {
          name: "jcode-windows-x86_64.exe",
          sha256: exeSha,
          archive: "binary",
          url: `${base}/jcode-windows-x86_64.exe`,
        },
      ],
    ]);
    const targets = [
      { platform: "linux" as const, arch: "x64" as const },
      { platform: "win32" as const, arch: "x64" as const },
    ];
    const assetFor = (platform: string, arch: string) => {
      const asset = assets.get(`${platform}-${arch}`);
      if (!asset) throw new Error(`no stand-in for ${platform}-${arch}`);
      return asset;
    };
    try {
      const cacheDir = scratchDir("jcode-cache-");
      const vendorDir = join(scratchDir("jcode-vendor-"), "jcode");
      await ensureBundledJcode({ vendorDir, cacheDir, targets, assetFor });
      expect(asked.sort()).toEqual([...assets.values()].map((a) => `/${a.name}`).sort());
      const linux = join(vendorDir, "linux-x64", "jcode");
      const windows = join(vendorDir, "win32-x64", "jcode.exe");
      expect(readFileSync(linux).equals(readFileSync(tarSource))).toBe(true);
      expect(readFileSync(windows).equals(exeBody)).toBe(true);
      expect(statSync(linux).mode & 0o111).not.toBe(0);
      expect(readFileSync(join(vendorDir, "linux-x64", ".infinitary-source"), "utf8")).toBe(
        `${JCODE_RELEASE_TAG} ${assets.get("linux-x64")?.name} ${archiveSha}\n`,
      );
      expect(readFileSync(join(vendorDir, "win32-x64", ".infinitary-source"), "utf8")).toBe(
        `${JCODE_RELEASE_TAG} ${assets.get("win32-x64")?.name} ${exeSha}\n`,
      );

      // A second checkout with the cached archives downloads nothing.
      asked.length = 0;
      const secondVendor = join(scratchDir("jcode-vendor-"), "jcode");
      await ensureBundledJcode({ vendorDir: secondVendor, cacheDir, targets, assetFor });
      expect(asked).toEqual([]);
      expect(existsSync(join(secondVendor, "linux-x64", "jcode"))).toBe(true);
      expect(existsSync(join(secondVendor, "win32-x64", "jcode.exe"))).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("refuses an asset whose checksum differs and leaves no binary behind", async () => {
    const body = randomBytes(512);
    const server = createServer((_request, response) => response.writeHead(200).end(body));
    const port = await claimedPort();
    await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
    try {
      const vendorDir = join(scratchDir("jcode-vendor-"), "jcode");
      const asset: JcodeReleaseAsset = {
        name: "jcode-linux-x86_64.tar.gz",
        sha256: "0".repeat(64),
        archive: "tar.gz",
        url: `http://127.0.0.1:${port}/jcode-linux-x86_64.tar.gz`,
      };
      await expect(
        ensureBundledJcode({
          vendorDir,
          cacheDir: scratchDir("jcode-cache-"),
          targets: [{ platform: "linux", arch: "x64" }],
          assetFor: () => asset,
        }),
      ).rejects.toThrow(/checksum/);
      expect(existsSync(join(vendorDir, "linux-x64", "jcode"))).toBe(false);
      expect(existsSync(join(vendorDir, "linux-x64", ".infinitary-source"))).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
