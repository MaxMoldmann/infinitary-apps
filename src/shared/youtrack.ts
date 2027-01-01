/**
 * YouTrack through a permanent token (docs/integrations.md, "YouTrack"):
 * JetBrains' YouTrack offers its own MCP server at `/mcp` under the
 * instance's address, and lets an app sign in to it with a permanent token
 * the person makes in their profile. The row is an MCP server at that
 * address whose token is kept in Secrets, never renewed and never typed
 * into a command line.
 */

/** What the row and its setup call YouTrack, in every language. */
// i18n-exempt: a product's name
export const YOUTRACK_NAME = "YouTrack";

/** The longest address the setup takes, as an MCP server's address is. */
export const YOUTRACK_ADDRESS_MAX = 2048;

/** The longest token the setup takes; YouTrack's own are far shorter. */
export const YOUTRACK_TOKEN_MAX = 512;

/** The label YouTrack's words reach every agent under: words anyone who can write to an issue wrote. */
export const YOUTRACK_DATA_FENCE = "mcp-data";

/**
 * The instance address the person typed, as its base: the address without a
 * trailing slash, query or fragment, at https (or http on this computer,
 * which the MCP form allows). Undefined when it is no such address.
 */
export function youTrackBase(typed: string): string | undefined {
  let url: URL;
  try {
    url = new URL(typed.trim());
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  if (url.username !== "" || url.password !== "" || url.hash !== "") return undefined;
  // A query belongs to a page, not to an instance.
  if (url.search !== "") return undefined;
  const path = url.pathname.replace(/\/+$/, "");
  // The instance's own MCP address and its API are written beneath it.
  const base = path.replace(/\/(mcp|api)$/i, "");
  return `${url.origin}${base}`;
}

/** The instance's own MCP server, which the row's link is saved under. */
export function youTrackMcpAddress(base: string): string {
  return `${base}/mcp`;
}

/** The instance's REST address that answers who a token is. */
export function youTrackWhoAddress(base: string): string {
  return `${base}/api/users/me?fields=login,name`;
}

/**
 * Whether an address reads as a YouTrack instance from its name alone: a
 * YouTrack Cloud or JetBrains-hosted address, or any host named for it. A
 * self-hosted address on another name is recognised by the setup's own
 * check, not here, so this only chooses which card the first mate offers.
 */
export function isYouTrackAddress(address: string): boolean {
  const base = youTrackBase(address);
  if (!base) return false;
  const host = new URL(base).hostname.toLowerCase();
  return (
    host.endsWith(".youtrack.cloud") ||
    host.endsWith(".myjetbrains.com") ||
    host.split(".").some((label) => label === "youtrack")
  );
}

/** The name a row takes from the setup unless the person gives one: the instance's host beside the product. */
export function youTrackDefaultName(base: string): string {
  return `${YOUTRACK_NAME} (${new URL(base).host})`;
}

/** Where the person makes a permanent token: their YouTrack profile's Account Security tab. */
export function youTrackTokenPage(base: string): string {
  return `${base}/users/me?tab=account-security`;
}
