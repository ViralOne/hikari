import { episodeTiles, ownsSeason, pickTile } from "../src/components/detail/episodes.ts";
import { titleIsSeason } from "../server/jellyfin.js";
import { sendableSeasons } from "../src/components/detail/seasons.ts";

// What each episode tile says. Wrong in either direction costs something: a file called missing gets
// downloaded twice, and a missing one called ready is a play button that goes nowhere.

let failures = 0;
const check = (name, pass, detail) => {
  console.log(`  ${pass ? "PASS" : "FAIL"}  ${name}${detail ? `: ${detail}` : ""}`);
  if (!pass) failures += 1;
};

const base = { episodes: 4, status: "FINISHED", nextEpisode: null, watch: null, list: null, shoko: null, library: null, movie: null };
const item = (number, played = false) => ({ number, id: `i${number}`, name: `E${number}`, played });
const watch = (items, extra = {}) => ({
  scoped: true, season: true, onDisk: items.length, total: 4, aired: 4, ids: ["s"], episodes: { items }, ...extra
});
const states = anime => episodeTiles(anime).map(tile => tile.state).join(" ");
const is = (name, anime, wanted) => check(name, states(anime) === wanted, states(anime));

is("nothing in the library", base, "none none none none");
is("watched and ready come from Jellyfin", { ...base, watch: watch([item(1, true), item(2), item(3), item(4)]) }, "seen ready ready ready");
is("a hole in the files is missing", { ...base, watch: watch([item(1), item(2), item(4)]) }, "ready ready missing ready");
is("AniList progress counts as watched", { ...base, list: { progress: 2 } }, "seen seen none none");
is("and survives the files being deleted", { ...base, list: { progress: 4 } }, "seen seen seen seen");
is(
  "what has not aired is not missing",
  { ...base, status: "RELEASING", nextEpisode: { episode: 3 }, watch: watch([item(1), item(2)], { aired: 2 }) },
  "ready ready unaired unaired"
);
const row = (episode, state, shokoFile = null) => ({ episode, state, shokoFile });
const reported = {
  ...base,
  watch: watch([item(1), item(2)]),
  shoko: { onDisk: 2, totalEpisodes: 4, files: { missing: [3, 4] }, report: { rows: [row(3, "on-disk-unlinked", { fileId: 9 }), row(4, "not-downloaded")] } }
};
is("Shoko's report tells unlinked from missing", reported, "ready ready unlinked missing");
check("and carries the file to link", episodeTiles(reported)[2].shokoFileId === 9);
is(
  "without Jellyfin, Shoko's files are ready",
  { ...base, shoko: { onDisk: 3, totalEpisodes: 4, files: { missing: [2] }, report: null } },
  "ready missing ready ready"
);
const series = { ...base, library: { episodeFileCount: 51, complete: false } };
is("files of the whole series claim nothing about this season", series, "unknown unknown unknown unknown");
check("and do not count as owning it", !ownsSeason(series) && ownsSeason(reported));
check("an airing show of unknown length goes as far as is known", episodeTiles({ ...base, episodes: null, status: "RELEASING", nextEpisode: { episode: 31 } }).length === 30);
check("an announcement has no episodes", episodeTiles({ ...base, episodes: null, status: "NOT_YET_RELEASED" }).length === 0);

console.log("when a title match is this very season");
const same = (titles, name, score, ordinalMatch = true) => titleIsSeason({ titles, name, score, ordinalMatch });
check("the same numbered season", same(["Link Click Season 3", "Shiguang Dailiren III Part One"], "Shiguang Dailiren III", 0.73));
check("not its second part", !same(["Shiguang Dailiren III Part Two"], "Shiguang Dailiren III", 0.73));
check("not another season of the same name", !same(["Youjo Senki II"], "Youjo Senki", 1, false));
check("not a loose match without a season number", !same(["Link Click: Bridon Arc"], "Link Click", 0.75));
check("an identical title", same(["Overgeared"], "Overgeared", 1));

console.log("which one is picked");
const tiles = episodeTiles({ ...base, watch: watch([item(1, true), item(2), item(3), item(4)]) });
check("the one in the address", pickTile(tiles, 4).number === 4);
check("else the first not watched", pickTile(tiles, null).number === 2 && pickTile(tiles, 99).number === 2);
check("else the last, once all are watched", pickTile(episodeTiles({ ...base, list: { progress: 4 } }), null).number === 4);
check("or nothing at all", pickTile([], null) === null);

console.log("what a request sends");
const seasons = [{ seasonNumber: 1, taken: true }, { seasonNumber: 2, taken: false }, { seasonNumber: 3, taken: false }];
check("all leaves out what is already requested", JSON.stringify(sendableSeasons(seasons, "all")) === "[2,3]");
check("and so does a hand-picked list", JSON.stringify(sendableSeasons(seasons, [1, 3])) === "[3]");

console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
