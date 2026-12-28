import { constants } from "node:fs";
import { mkdir, open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";

/** Where a crewmate's `--out` may write: its working copy and its temporary folder. */
export type SqlOutFolders = { cwd: string; roots: readonly string[] };

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" ? false : !rel.startsWith("..") && !isAbsolute(rel);
}

async function realFolder(path: string): Promise<string | undefined> {
  try {
    return await realpath(path);
  } catch {
    return undefined;
  }
}

async function nearestFolder(path: string): Promise<string> {
  let folder = path;
  while ((await realFolder(folder)) === undefined && dirname(folder) !== folder)
    folder = dirname(folder);
  return folder;
}

// i18n-exempt: served to agents in English
const OUT_PLACES = "--out names a file inside your working copy or your temporary folder";

/**
 * `text` at `out`, resolved from the working copy, as UTF-8. The path is
 * checked twice: as written, and once its folder exists, at the folder's real
 * place, so a link inside the working copy cannot lead out of it. An existing
 * link or folder at the path itself is refused, never followed.
 */
export async function writeOutText(
  text: string,
  out: string,
  folders: SqlOutFolders,
): Promise<string> {
  const path = resolve(folders.cwd, out);
  const roots = (
    await Promise.all(folders.roots.map(async (root) => [resolve(root), await realFolder(root)]))
  ).flatMap(([lexical, real]) => [lexical, real].filter((p): p is string => p !== undefined));
  if (!roots.some((root) => inside(root, path))) {
    throw new Error(`${OUT_PLACES}; ${out} is not.`);
  }
  const realRoots = (await Promise.all(folders.roots.map(realFolder))).filter(
    (root): root is string => root !== undefined,
  );
  const withinReal = async (folder: string) => {
    const real = await realpath(folder);
    if (!realRoots.some((root) => real === root || inside(root, real))) {
      throw new Error(`${OUT_PLACES}; ${out} leads outside them.`);
    }
  };
  // The nearest folder that exists is checked before any is made, so a link
  // inside the working copy never gets a folder made at its far end.
  await withinReal(await nearestFolder(dirname(path)));
  await mkdir(dirname(path), { recursive: true });
  await withinReal(dirname(path));
  // O_NOFOLLOW: a link put at the path after the checks is refused, never written through.
  const handle = await open(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0),
    0o644,
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ELOOP" || error.code === "EISDIR" || error.code === "EMLINK") {
      throw new Error(`${OUT_PLACES}, never a folder or a link; ${out} is one.`);
    }
    throw error;
  });
  try {
    await handle.writeFile(text, "utf8");
  } finally {
    await handle.close();
  }
  return path;
}
