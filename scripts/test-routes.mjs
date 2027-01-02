import { discoverPath, isSearching, parseRoute, parseSearch, routePath } from "../src/routes.ts";
import { onPage, SETTINGS_TABS, settingsPath } from "../src/settingsPages.ts";
import { FIELDS } from "../server/settings.js";

// Every screen has an address, and a refresh has to land on the same one.

let failures = 0;
const check = (name, pass, detail) => {
  console.log(`  ${pass ? "PASS" : "FAIL"}  ${name}${detail ? `: ${detail}` : ""}`);
  if (!pass) failures += 1;
};
const show = value => JSON.stringify(value);

console.log("addresses");
for (const path of ["/discover", "/schedule", "/activity", "/activity/requests", "/activity/health", "/anime/195604", "/anime/195604/episode/5", "/settings/services/sonarr"]) {
  check(`${path} survives a round trip`, routePath(parseRoute(path)) === path, routePath(parseRoute(path)));
}
check("an unknown Activity tab is Downloads", routePath(parseRoute("/activity/nope")) === "/activity");
check("the root is Discover", parseRoute("/").name === "discover");
check("the old search address is Discover", parseRoute("/search").name === "discover");
check("an unknown address is Discover rather than a dead end", parseRoute("/nope/at/all").name === "discover");
for (const path of ["/anime", "/anime/abc", "/anime/0", "/anime/-4", "/anime/1.5", "/anime/1e3"]) {
  check(`${path} is not an anime`, parseRoute(path).name === "discover");
}
check("a broken episode still opens the anime", show(parseRoute("/anime/7/episode/x")) === show({ name: "anime", id: 7, episode: null }));
check("settings alone opens the first page", routePath(parseRoute("/settings")) === "/settings/services/jellyseerr");
check("a tab alone opens its first page", routePath(parseRoute("/settings/access")) === "/settings/access/login");

console.log("searches");
const query = parseSearch("?q=clover%20%26%20co&season=Fall&year=2026&junk=1");
check("read from the address", query.q === "clover & co" && query.season === "Fall" && query.year === "2026" && query.genre === "");
check("and written back the same", show(parseSearch(discoverPath(query).split("?")[1])) === show(query), discoverPath(query));
check("an empty search is plain Discover", discoverPath(parseSearch("")) === "/discover" && !isSearching(parseSearch("?q=%20")));
check("a filter alone is a search", isSearching(parseSearch("?genre=Drama")));

console.log("settings pages");
const pages = SETTINGS_TABS.flatMap(tab => tab.pages.map(page => ({ page, path: settingsPath(tab, page) })));
check("no two share an address", new Set(pages.map(item => item.path)).size === pages.length);
// The webhook address has a control of its own on the sync page.
const homes = FIELDS.filter(field => field.key !== "jellyfin.webhookUrl").map(field => ({
  key: field.key,
  count: pages.filter(item => onPage(item.page, field)).length
}));
const lost = homes.filter(item => item.count !== 1);
check("every setting the server has is on exactly one page", lost.length === 0, lost.length ? show(lost) : undefined);

console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
