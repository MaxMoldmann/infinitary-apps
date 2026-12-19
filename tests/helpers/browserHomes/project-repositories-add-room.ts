import { join } from "node:path";
import { openDatabase } from "../../../src/core/storage/db";
import { ProjectStore } from "../../../src/core/storage/projectStore";
import { seedProject } from "../../../src/core/workspace/seedProject";
import type { HomeRead } from "../browserFreshHome";

type Input = { project: { name: string; key: string }; second: string };

/** The window sends no read with arguments for this home. */
export const asked: HomeRead[] = [];

/**
 * A project kept on this computer with two repositories: its first,
 * started with the project's task key, then `second` joined to the same
 * project, as Settings -> Projects' Add a repository row saves it.
 */
export default function seed(userDataDir: string, { project, second }: Input): void {
  const db = openDatabase(userDataDir);
  try {
    const addedAt = Date.now();
    seedProject(db, {
      id: `repo-${project.name}`,
      name: project.name,
      path: join(userDataDir, project.name),
      setupKind: "init",
      runsOn: null,
      addedAt,
      key: project.key,
    });
    const joined = new ProjectStore(db).byKey(project.key);
    if (!joined) throw new Error(`The seed made no project with the key ${project.key}`);
    seedProject(db, {
      id: `repo-${second}`,
      name: second,
      path: join(userDataDir, second),
      setupKind: "init",
      runsOn: null,
      addedAt: addedAt + 1,
      project: joined.id,
    });
  } finally {
    db.close();
  }
}
