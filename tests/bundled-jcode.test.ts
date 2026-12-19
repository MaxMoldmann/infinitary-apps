import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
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
  it("verifies release assets' checksums, unpacks launchers beside their payloads, and serves the next runner from its cache", async () => {
    // Linux x86_64 ships a launcher script and its .bin payload in one archive;
    // Linux arm64 ships one executable; Windows ships a bare executable.
    const x64Dir = scratchDir("jcode-archive-");
    const launcherName = "jcode-linux-x86_64";
    const payloadName = `${launcherName}.bin`;
    const launcherBody = Buffer.from(
      `#!/usr/bin/env sh\nexec "$(dirname "$0")/${payloadName}" "$@"\n`,
    );
    const payloadBody = randomBytes(2048);
    writeFileSync(join(x64Dir, launcherName), launcherBody);
    writeFileSync(join(x64Dir, payloadName), payloadBody);
    const archive = join(x64Dir, `${launcherName}.tar.gz`);
    const packed = spawnSync("tar", ["-czf", archive, "-C", x64Dir, launcherName, payloadName], {
      env: hostEnv(),
    });
    expect(packed.status, String(packed.stderr)).toBe(0);
    const archiveBody = readFileSync(archive);
    const archiveSha = createHash("sha256").update(archiveBody).digest("hex");

    const armDir = scratchDir("jcode-archive-");
    const armName = "jcode-linux-aarch64";
    const armBody = randomBytes(1024);
    writeFileSync(join(armDir, armName), armBody);
    const armArchive = join(armDir, `${armName}.tar.gz`);
    const armPacked = spawnSync("tar", ["-czf", armArchive, "-C", armDir, armName], {
      env: hostEnv(),
    });
    expect(armPacked.status, String(armPacked.stderr)).toBe(0);
    const armArchiveBody = readFileSync(armArchive);
    const armSha = createHash("sha256").update(armArchiveBody).digest("hex");

    const exeBody = randomBytes(1024);
    const exeSha = createHash("sha256").update(exeBody).digest("hex");

    const asked: string[] = [];
    const server = createServer((request, response) => {
      asked.push(request.url ?? "");
      if (request.url === "/jcode-linux-x86_64.tar.gz") response.writeHead(200).end(archiveBody);
      else if (request.url === "/jcode-linux-aarch64.tar.gz") {
        response.writeHead(200).end(armArchiveBody);
      } else if (request.url === "/jcode-windows-x86_64.exe") response.writeHead(200).end(exeBody);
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
        "linux-arm64",
        {
          name: "jcode-linux-aarch64.tar.gz",
          sha256: armSha,
          archive: "tar.gz",
          url: `${base}/jcode-linux-aarch64.tar.gz`,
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
      { platform: "linux" as const, arch: "arm64" as const },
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
      const payload = join(vendorDir, "linux-x64", payloadName);
      const linuxStamp = join(vendorDir, "linux-x64", ".infinitary-source");
      const arm = join(vendorDir, "linux-arm64", "jcode");
      const windows = join(vendorDir, "win32-x64", "jcode.exe");
      expect(readFileSync(linux).equals(launcherBody)).toBe(true);
      expect(readFileSync(payload).equals(payloadBody)).toBe(true);
      expect(readFileSync(arm).equals(armBody)).toBe(true);
      expect(readFileSync(windows).equals(exeBody)).toBe(true);
      expect(statSync(linux).mode & 0o111).not.toBe(0);
      expect(statSync(payload).mode & 0o111).not.toBe(0);
      expect(statSync(arm).mode & 0o111).not.toBe(0);
      expect(readFileSync(linuxStamp, "utf8")).toBe(
        `${JCODE_RELEASE_TAG} ${assets.get("linux-x64")?.name} ${archiveSha}\njcode\n${payloadName}\n`,
      );
      expect(readFileSync(join(vendorDir, "linux-arm64", ".infinitary-source"), "utf8")).toBe(
        `${JCODE_RELEASE_TAG} ${assets.get("linux-arm64")?.name} ${armSha}\njcode\n`,
      );
      expect(readFileSync(join(vendorDir, "win32-x64", ".infinitary-source"), "utf8")).toBe(
        `${JCODE_RELEASE_TAG} ${assets.get("win32-x64")?.name} ${exeSha}\njcode.exe\n`,
      );

      // A second checkout with the cached archives downloads nothing.
      asked.length = 0;
      const secondVendor = join(scratchDir("jcode-vendor-"), "jcode");
      await ensureBundledJcode({ vendorDir: secondVendor, cacheDir, targets, assetFor });
      expect(asked).toEqual([]);
      expect(existsSync(join(secondVendor, "linux-x64", "jcode"))).toBe(true);
      expect(existsSync(join(secondVendor, "linux-x64", payloadName))).toBe(true);
      expect(existsSync(join(secondVendor, "linux-arm64", "jcode"))).toBe(true);
      expect(existsSync(join(secondVendor, "win32-x64", "jcode.exe"))).toBe(true);

      // A vendor tree whose payload was deleted is repaired from the cache,
      // even when its stamp still names the release.
      rmSync(payload, { force: true });
      asked.length = 0;
      await ensureBundledJcode({ vendorDir, cacheDir, targets, assetFor });
      expect(asked).toEqual([]);
      expect(readFileSync(payload).equals(payloadBody)).toBe(true);
      expect(statSync(payload).mode & 0o111).not.toBe(0);

      // A tree from the old single-file unpacker (a one-line stamp and no
      // payload) is unpacked again rather than skipped.
      writeFileSync(
        linuxStamp,
        `${JCODE_RELEASE_TAG} ${assets.get("linux-x64")?.name} ${archiveSha}\n`,
      );
      rmSync(payload, { force: true });
      asked.length = 0;
      await ensureBundledJcode({ vendorDir, cacheDir, targets, assetFor });
      expect(asked).toEqual([]);
      expect(readFileSync(payload).equals(payloadBody)).toBe(true);
      expect(readFileSync(linuxStamp, "utf8")).toBe(
        `${JCODE_RELEASE_TAG} ${assets.get("linux-x64")?.name} ${archiveSha}\njcode\n${payloadName}\n`,
      );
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
      expect(existsSync(join(vendorDir, "linux-x64", "jcode-linux-x86_64.bin"))).toBe(false);
      expect(existsSync(join(vendorDir, "linux-x64", ".infinitary-source"))).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
