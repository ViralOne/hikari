import { createSignal } from "solid-js";
import { animePath, parseRoute } from "./routes.ts";

// The live address. Every link in the app is an ordinary <a href="/…">, so it can be opened in a new
// tab or copied; the click handler below keeps plain clicks inside the page.
//
// The anime window opens over a page, and that page has to survive a refresh and come back when it
// closes. So its history entry remembers the page underneath (`from`) and how many entries the
// window has added on top of it (`depth`).

type Saved = { from?: string; depth?: number };
type Place = { path: string; search: string; from: string; depth: number };

const HOME = "/discover";

const read = (): Place => {
  const saved = (history.state ?? {}) as Saved;
  return {
    path: location.pathname,
    search: location.search,
    from: typeof saved.from === "string" && saved.from.startsWith("/") ? saved.from : HOME,
    depth: typeof saved.depth === "number" ? saved.depth : 0
  };
};

const [place, setPlace] = createSignal<Place>(read());
window.addEventListener("popstate", () => setPlace(read()));

export const route = () => parseRoute(place().path);
const isAnime = (path: string) => parseRoute(path).name === "anime";

/** The address of the page on screen, which while an anime is open is the one underneath it. */
export const pageUrl = (): string => {
  const now = place();
  return isAnime(now.path) ? now.from : now.path + now.search;
};

export function navigate(to: string, options: { replace?: boolean } = {}) {
  const now = place();
  const target = new URL(to, location.origin);
  const wasAnime = isAnime(now.path);
  let saved: Saved | null = null;

  if (isAnime(target.pathname)) {
    // Opened straight from an address, there is no page of ours to go back to, and it stays that way.
    const depth = wasAnime ? (options.replace || now.depth === 0 ? now.depth : now.depth + 1) : 1;
    saved = { from: pageUrl(), depth };
  }

  const samePage = pageUrl().split("?")[0] === target.pathname;
  history[options.replace ? "replaceState" : "pushState"](saved, "", target.pathname + target.search);
  setPlace(read());
  if (!saved && !samePage) window.scrollTo(0, 0);
}

export const openAnime = (id: number) => navigate(animePath(id));

/** Closes the anime window, back to the page and search it was opened from. */
export function closeAnime() {
  const now = place();
  if (!isAnime(now.path)) return;
  if (now.depth > 0) history.go(-now.depth);
  else navigate(now.from, { replace: true });
}

/** Keeps plain clicks on the app's own links inside the page. `data-replace` leaves no history entry. */
export function onLinkClick(event: MouseEvent) {
  if (event.defaultPrevented || event.button !== 0) return;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;

  const link = (event.target as Element | null)?.closest?.("a");
  const href = link?.getAttribute("href");
  if (!link || !href?.startsWith("/") || href.startsWith("//") || link.target) return;

  event.preventDefault();
  navigate(href, { replace: link.dataset.replace !== undefined });
}
