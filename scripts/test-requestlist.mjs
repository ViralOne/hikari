// The Requests view: what state each Jellyseerr request is in, what it says and where its button
// wording comes from. Run: npm test
import { describe, mapLimit, progress } from "../server/requests.js";
import { requestState } from "../src/format.ts";
import { requestLabel } from "../src/components/detail/seasons.ts";

let failures = 0;
const check = (name, pass, detail) => {
  console.log(`  ${pass ? "PASS" : "FAIL"}  ${name}${detail ? `: ${detail}` : ""}`);
  if (!pass) failures += 1;
};
const today = "2027-01-02";
const tv = (status, media = 3, seasons = [2]) => ({ id: 1, type: "tv", status, media: { status: media, tmdbId: 5 }, seasons: seasons.map(seasonNumber => ({ seasonNumber })) });
const film = (status, media = 3) => ({ id: 2, type: "movie", status, media: { status: media, tmdbId: 6 }, seasons: [] });
const show = (files, aired, total) => ({ seasons: [{ number: 1, files: 12, aired: 12, total: 12 }, { number: 2, files, aired, total }] });
const dates = airDate => ({ releasedOn: "2023-04-04", seasons: [{ seasonNumber: 1, airDate: "2023-04-04" }, { seasonNumber: 2, airDate }] });
const is = (name, got, want) => check(name, got.state === want, JSON.stringify(got));

console.log("states");
is("failed", progress(tv(4), { today }), "failed");
is("waiting for approval", progress(tv(1), { today }), "approval");
is("declined", progress(film(3), { today }), "declined");
is("half a season is partial, even when Jellyseerr calls the show available", progress(tv(2, 5), { series: show(3, 4, 12), detail: dates("2026-10-01"), today }), "partial");
is("a whole season is ready", progress(tv(2), { series: show(12, 12, 12), today }), "ready");
is("completed and everything aired is there", progress(tv(5), { series: show(4, 4, 12), today }), "ready");
is("completed but the files are gone", progress(tv(5, 5), { series: show(0, 12, 12), detail: dates("2026-10-01"), today }), "removed");
is("completed but the series is gone", progress(tv(5, 5), { series: null, today }), "removed");
is("completed with Sonarr unreachable is not called deleted", progress(tv(5, 5), { series: undefined, today }), "ready");
is("a Sonarr list from before seasons were kept is not called deleted", progress(tv(5, 5), { series: { title: "x" }, today }), "ready");
is("another season on disk does not count", progress(tv(2, 4), { series: show(0, 0, 12), detail: dates("2027-04-01"), today }), "unreleased");
is("a season without a date is not out", progress(tv(2), { series: show(0, 0, 0), detail: dates(null), today }), "unreleased");
is("out but nothing found", progress(tv(2), { series: show(0, 12, 12), detail: dates("2026-10-01"), today }), "searching");
is("no detail is not proof of anything", progress(tv(2), { series: show(0, 0, 0), detail: null, today }), "searching");
is("a film in Radarr", progress(film(2), { movie: { hasFile: true }, today }), "ready");
is("a film that was deleted", progress(film(5, 5), { movie: null, today }), "removed");
is("a film not out yet", progress(film(2), { movie: { hasFile: false }, detail: { releasedOn: "2027-03-01", seasons: [] }, today }), "unreleased");

console.log("what it says");
check("counts", requestState({ state: "partial", files: 3, episodes: 12 }).label === "3 of 12 episodes");
check("no date", requestState({ state: "unreleased", releasedOn: null }).label === "No release date yet");
const described = describe({ ...film(2), requestedBy: { displayName: "ana", email: "a@b.c" }, createdAt: "2027-01-01T00:00:00Z" }, {
  detail: { name: "Film", releasedOn: "2027-03-01", poster: "/p.jpg", seasons: [] }, movie: null, anilistId: null, isAnime: false, today, browserUrl: "http://seerr"
});
check("title, link and who asked", described.title === "Film" && described.url === "http://seerr/movie/6" && described.requestedBy === "ana");
check("and nothing else about the person", !JSON.stringify(described).includes("a@b.c"));

console.log("request buttons");
check("a movie", requestLabel("movie", []) === "Request this movie");
check("one season", requestLabel("tv", [2]) === "Request season 2");
check("several", requestLabel("tv", [1, 2]) === "Request seasons 1, 2");

console.log("a few at a time");
let running = 0, most = 0;
const out = await mapLimit([1, 2, 3, 4, 5, 6, 7], 3, async n => {
  most = Math.max(most, ++running);
  await new Promise(done => setTimeout(done, 5));
  running -= 1;
  return n * 2;
});
check("keeps the order, never over the limit", most === 3 && out.join() === "2,4,6,8,10,12,14", `${most} at once`);

console.log(failures === 0 ? "\nall passed" : `\n${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
