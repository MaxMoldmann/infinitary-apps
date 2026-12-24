/**
 * The renderer dev server's port, pinned in `electron.vite.config.ts` so
 * firstmate-3000 doesn't collide with other electron-vite apps (5173, 5273,
 * 5373, 5473). `pnpm dev`'s starter checks it before it starts the app, so a
 * session already running is named instead of Vite's port-in-use error.
 */
export const DEV_SERVER_PORT = 5573;
