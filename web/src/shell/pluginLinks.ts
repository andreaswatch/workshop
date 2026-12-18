/**
 * Clickable chat links that open Workshop plugins.
 *
 * Agents write markdown links with a hash target, e.g.
 * `[bracket](#ws-open?plugin=text-to-cad&path=%2F<uuid>&title=bracket)`.
 * The Workshop shell intercepts clicks on those anchors inside the agent
 * sidebar iframe and opens or focuses the matching plugin panel instead of
 * navigating.
 */

const INTERCEPTOR_MARKER = "__workshopPluginLinkInterceptor";

export interface PluginLink {
  pluginId: string;
  params: Record<string, string>;
}

export function parsePluginLink(href: string): PluginLink | null {
  const markerIndex = href.indexOf("#ws-open");
  if (markerIndex === -1) return null;
  const rest = href.slice(markerIndex + "#ws-open".length);
  const queryIndex = rest.indexOf("?");
  if (queryIndex === -1) return null;
  const search = new URLSearchParams(rest.slice(queryIndex + 1));
  const pluginId = search.get("plugin");
  if (!pluginId) return null;
  const params: Record<string, string> = {};
  search.forEach((value, key) => {
    if (key !== "plugin") params[key] = value;
  });
  return { pluginId, params };
}

export function frameDocument(frame: HTMLIFrameElement | null): Document | null {
  if (!frame) return null;
  try {
    return frame.contentDocument ?? null;
  } catch {
    return null;
  }
}

export function attachPluginLinkInterceptor(
  doc: Document | null,
  onOpenPlugin: (pluginId: string, params: Record<string, string>) => void
): void {
  if (!doc) return;
  const marked = doc as Document & { [INTERCEPTOR_MARKER]?: boolean };
  if (marked[INTERCEPTOR_MARKER]) return;
  marked[INTERCEPTOR_MARKER] = true;
  doc.addEventListener(
    "click",
    (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) {
        return;
      }
      const target = event.target as Element | null;
      const anchor = target?.closest?.('a[href*="#ws-open"]');
      if (!anchor) return;
      const link = parsePluginLink(anchor.getAttribute("href") || "") || parsePluginLink((anchor as HTMLAnchorElement).href || "");
      if (!link) return;
      event.preventDefault();
      event.stopPropagation();
      onOpenPlugin(link.pluginId, link.params);
    },
    true
  );
}
