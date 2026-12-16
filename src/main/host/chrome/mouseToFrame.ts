import type { PageFrames } from "../taskBrowserFrames";

/** A send to one of the page's sessions; the page's own session id names its top document. */
export type FrameRouteSend = <T = Record<string, unknown>>(
  method: string,
  params: Record<string, unknown>,
  sessionId: string,
) => Promise<T>;

/** A mouse event and the cross-site frame's session that takes it, at that frame's own viewport point. */
export type RoutedMouse = { params: Record<string, unknown>; sessionId: string };

/** Chromium can leave a lookup on a frame that detaches mid-navigation unanswered. */
const ROUTE_DEADLINE_MS = 1_000;

const withinDeadline = async <T>(work: Promise<T>, ms: number): Promise<T | undefined> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

/**
 * Carry a page point into the cross-site frame under it, at the point's
 * place in that frame's own viewport.
 *
 * Chromium picks the frame of a mouse event by hit-testing what its window
 * composites. A window put away, as every task browser's is, has no nested
 * surface to hit, so the event lands on the outer iframe's element and the
 * frame never sees it. Each frame below the point is found by its owner in
 * the document above, its content box's origin subtracted, until the frame
 * under the point is reached; a frame from the page's same site has no
 * session of its own and stays with its parent's.
 */
export async function routeMouseToFrame(input: {
  send: FrameRouteSend;
  pageSession: string;
  frames: PageFrames;
  params: Record<string, unknown>;
}): Promise<RoutedMouse | null> {
  const { send, pageSession, frames, params } = input;
  if (params.type === "mouseWheel" || frames.sessions().length === 0) return null;
  const route = await withinDeadline(locate(), ROUTE_DEADLINE_MS);
  return route ?? null;

  async function locate(): Promise<RoutedMouse | null> {
    let { x, y } = params;
    if (typeof x !== "number" || typeof y !== "number") return null;
    let sessionId = pageSession;
    const seen = new Set([pageSession]);
    for (;;) {
      try {
        const answered = await send<{
          cssLayoutViewport?: { pageX?: number; pageY?: number };
        }>("Page.getLayoutMetrics", {}, sessionId);
        const scroll = answered.cssLayoutViewport ?? {};
        const { backendNodeId } = await send<{ backendNodeId?: number }>(
          "DOM.getNodeForLocation",
          {
            x: Math.round(x + (scroll.pageX ?? 0)),
            y: Math.round(y + (scroll.pageY ?? 0)),
            includeUserAgentShadowDOM: true,
          },
          sessionId,
        );
        if (backendNodeId === undefined) break;
        const { node } = await send<{ node?: { frameId?: string } }>(
          "DOM.describeNode",
          { backendNodeId },
          sessionId,
        );
        const next = node?.frameId === undefined ? undefined : frames.sessionFor(node.frameId);
        // The document root names the frame it is already in; a same-site
        // frame has no session, so the point stays in this document.
        if (next === undefined || next === sessionId || seen.has(next)) break;
        const { model } = await send<{ model?: { content?: number[] } }>(
          "DOM.getBoxModel",
          { backendNodeId },
          sessionId,
        );
        const content = model?.content;
        if (!content || content.length < 8) break;
        const xs = content.filter((_, at) => at % 2 === 0);
        const ys = content.filter((_, at) => at % 2 === 1);
        const left = Math.min(...xs);
        const right = Math.max(...xs);
        const top = Math.min(...ys);
        const bottom = Math.max(...ys);
        // An owner's border and padding belong to its parent document.
        if (x < left || x >= right || y < top || y >= bottom) break;
        x -= left;
        y -= top;
        sessionId = next;
        seen.add(next);
      } catch {
        break;
      }
    }
    return sessionId === pageSession ? null : { params: { ...params, x, y }, sessionId };
  }
}
