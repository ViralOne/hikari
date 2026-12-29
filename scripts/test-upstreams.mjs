import { createServer } from "node:http";

// How the Sonarr, Shoko and Jellyseerr clients behave when the service answers in pages, slowly,
// partly, or not at all. The integration fakes always succeed, so those paths are pinned here
// against one small stub. Run: npm test

let failures = 0;
const check = (name, pass, detail) => {
  console.log(`  ${pass ? "PASS" : "FAIL"}  ${name}${detail ? `: ${detail}` : ""}`);
  if (!pass) failures += 1;
};

const page = (list, query) => {
  const size = Number(query.get("pageSize"));
  const at = Number(query.get("page")) || 1;
  return { Total: list.length, List: list.slice((at - 1) * size, at * size) };
};

const shokoEpisodes = Array.from({ length: 250 }, (_, i) => ({
  IDs: { ID: 1000 + i },
  AniDB: { EpisodeNumber: i + 1, Type: "Normal", AirDate: "2020-01-01" },
  Files: []
}));
const shokoFiles = Array.from({ length: 4150 }, (_, i) => ({
  ID: i + 1,
  Size: 1,
  SeriesIDs: [],
  Locations: [{ RelativePath: `Show/Season 1/file ${i + 1}.mkv` }]
}));

// What an upgrade leaves behind: the replaced file's record, its place no longer accessible.
const at = (path, IsAccessible) => ({ RelativePath: path, IsAccessible });
shokoFiles.push(
  { ID: 9001, Size: 1, SeriesIDs: [], Locations: [at("Upgraded/Season 1/e12 WEBRip.mkv", false)] },
  { ID: 9002, Size: 1, SeriesIDs: [], Locations: [at("Moved/Season 1/old.mkv", false), at("Moved/Season 1/new.mkv", true)] },
  { ID: 9003, Size: 1, SeriesIDs: [], Locations: [at("Same/Season 1/e1.mkv", true)] },
  { ID: 9004, Size: 1, SeriesIDs: [], Locations: [at("Same/Season 1/e1.mkv", false)] }
);

const deleted = [];
let episodeReads = 0;
let movieRequested = false;
let searchFails = true;

const server = createServer((req, res) => {
  const url = new URL(req.url, "http://stub");
  const path = url.pathname;
  let status = 200;
  let body = {};

  if (path === "/api/v3/qualitydefinition") body = [];
  else if (path === "/api/v3/command") body = { id: 1, status: "failed" };
  else if (path.startsWith("/api/v3/queue/")) {
    const id = Number(path.split("/").pop());
    deleted.push(id);
    if (id === 2) status = 404;
    if (id === 3) status = 500;
  } else if (path === "/api/v3/episode") {
    episodeReads += 1;
    body = episodeReads === 1 ? [] : [{ id: 1, seasonNumber: 1, episodeNumber: 1 }];
  } else if (path === "/api/v3/Series/9/Episode") body = page(shokoEpisodes, url.searchParams);
  else if (path === "/api/v3/File") body = page(shokoFiles, url.searchParams);
  else if (path === "/api/v1/search") {
    if (searchFails) status = 503;
    else body = { results: [] };
  } else if (path === "/api/v1/request") {
    movieRequested = true;
    body = { id: 1 };
  } else if (path === "/api/v1/movie/50") body = { id: 50, title: "Film", mediaInfo: movieRequested ? { status: 3 } : null };

  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
for (const name of ["SONARR", "SHOKO", "JELLYSEERR"]) {
  process.env[`${name}_URL`] = base;
  process.env[`${name}_API_KEY`] = "stub";
}

const sonarr = await import("../server/sonarr.js");
const shoko = await import("../server/shoko.js");
const jellyseerr = await import("../server/jellyseerr.js");

console.log("sonarr");
const remap = await sonarr.remapFiles(1, [{ path: "/a/b.mkv", episodeId: 1 }]).then(() => "resolved", err => err.message);
check("a failed import is an error, not a move", /failed, not completed/.test(remap), remap);

const removal = await sonarr.removeQueueItems([1, 2, 3, 4]);
check("one failed queue removal does not stop the rest", deleted.join() === "1,2,3,4", deleted.join());
check("already gone counts as removed, a real failure does not", removal.removed === 3 && removal.ids.join() === "1,2,4", JSON.stringify(removal));

const waited = await sonarr.waitForEpisodes(1, { intervalMs: 10 });
check("a series added a moment ago is waited for until it has episodes", waited.length === 1, `${waited.length}`);

console.log("\nshoko");
const detail = await shoko.fileDetail(9);
check("every episode of a long show is read, past the first page", detail.episodes.length === 250, `${detail.episodes.length}`);
const index = await shoko.fileIndex();
check("a library of more than 4,000 files is read whole", index.total === 4154, `${index.total}`);
const listed = id => index.unlinkedFiles.find(file => file.fileId === id);
check("a file that was replaced and deleted is not reported as unlinked", !listed(9001) && !listed(9004));
check("one that only moved still is, at the place it is now", listed(9002)?.path === "Moved/Season 1/new.mkv", listed(9002)?.path);
check("a deleted copy does not hide the file that took its name", index.byTail.get(shoko.pathTail("Same/Season 1/e1.mkv"))?.fileId === 9003);
check("files with no word on access are still reported", Boolean(listed(1)));

console.log("\njellyseerr");
const anime = { id: 1, title: { english: "Nowhere", romaji: "Nowhere", native: null }, format: "TV" };
const down = await jellyseerr.resolve(anime).then(() => "resolved", () => "threw");
check("every search failing is an error, not a missing title", down === "threw", down);
searchFails = false;
const absent = await jellyseerr.resolve({ ...anime, title: { english: "Elsewhere", romaji: "Elsewhere", native: null } });
check("while an empty answer is still just no match", absent.matched === false);

const before = JSON.stringify(await jellyseerr.movieDetail(50));
await jellyseerr.createRequest({ tmdbId: 50, mediaType: "movie" });
const after = JSON.stringify(await jellyseerr.movieDetail(50));
check("a film shows as requested straight after the request", before !== after, `${before} -> ${after}`);

server.closeAllConnections();
server.close();
console.log(failures === 0 ? "\nall checks passed" : `\n${failures} check(s) failed`);
process.exit(failures > 0 ? 1 : 0);
