import { findSettingsPage, settingsPath } from "./settingsPages.ts";

// Every screen's address. Pure, so it is testable without a browser; router.ts holds the live one.

/** Activity's tabs. The first has no name in the address, so /activity stays what it was. */
export const ACTIVITY_TABS = ["downloads", "requests", "health"] as const;
export type ActivityTab = (typeof ACTIVITY_TABS)[number];

export type Route =
  | { name: "discover" | "schedule" }
  | { name: "activity"; tab: ActivityTab }
  | { name: "settings"; tab: string; page: string }
  | { name: "anime"; id: number; episode: number | null };

const positive = (value: string | undefined): number | null =>
  value && /^[1-9]\d{0,8}$/.test(value) ? Number(value) : null;

/** What an address shows. Anything unknown is Discover, so an old bookmark is never a dead end. */
export function parseRoute(pathname: string): Route {
  const [first, second, third, fourth] = pathname.split("/").filter(Boolean);

  if (first === "anime") {
    const id = positive(second);
    if (id) return { name: "anime", id, episode: third === "episode" ? positive(fourth) : null };
  }
  if (first === "settings") {
    const { tab, page } = findSettingsPage(second, third);
    return { name: "settings", tab: tab.id, page: page.id };
  }
  if (first === "activity") return { name: first, tab: ACTIVITY_TABS.find(tab => tab === second) ?? "downloads" };
  if (first === "schedule") return { name: first };
  return { name: "discover" };
}

export function routePath(route: Route): string {
  if (route.name === "anime") return animePath(route.id, route.episode);
  if (route.name === "settings") {
    const { tab, page } = findSettingsPage(route.tab, route.page);
    return settingsPath(tab, page);
  }
  if (route.name === "activity") return activityPath(route.tab);
  return `/${route.name}`;
}

export const activityPath = (tab: ActivityTab) => (tab === "downloads" ? "/activity" : `/activity/${tab}`);

export const animePath = (id: number, episode?: number | null) =>
  `/anime/${id}${episode ? `/episode/${episode}` : ""}`;

export const FILTERS = ["season", "year", "format", "genre"] as const;
export type Filter = (typeof FILTERS)[number];

/** What the search box and filters hold, read from the address. */
export type SearchQuery = { q: string } & Record<Filter, string>;

export function parseSearch(search: string): SearchQuery {
  const params = new URLSearchParams(search);
  const read = (key: string) => (params.get(key) ?? "").trim();
  return { q: read("q"), season: read("season"), year: read("year"), format: read("format"), genre: read("genre") };
}

export function discoverPath(query: Partial<SearchQuery>): string {
  const params = new URLSearchParams();
  for (const key of ["q", ...FILTERS] as const) {
    if (query[key]) params.set(key, query[key]!);
  }
  const text = params.toString();
  return text ? `/discover?${text}` : "/discover";
}

export const isSearching = (query: SearchQuery) => Boolean(query.q || FILTERS.some(key => query[key]));
