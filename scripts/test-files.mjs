import { episodeFromName, findFileProblems, watchable } from "../server/files.js";

// The file problems panel offers a button that deletes files from disk, so what counts as an extra
// copy is tested directly. Every case is one found on a real library first.
// Run: npm test

let failures = 0;
const check = (name, pass, detail) => {
  console.log(`  ${pass ? "PASS" : "FAIL"}  ${name}${detail ? `: ${detail}` : ""}`);
  if (!pass) failures += 1;
};

const series = [{ id: 1, title: "Skeleton Knight in Another World", path: "/data/anime/Skeleton Knight in Another World" }];
const ep = (n, relativePath, extra = {}) => ({ id: 100 + n, seasonNumber: 2, episodeNumber: n, relativePath, size: 1400, subtitles: "eng", audioLanguages: "jpn", sceneName: null, ...extra });
const shoko = (fileId, path, extra = {}) => ({ fileId, path, size: 500, linked: true, ...extra });
const run = overrides => findFileProblems({
  series,
  episodesBySeries: new Map([[1, [ep(7, "Season 2/Skeleton Knight - S02E07 - Title WEBDL-1080p.mkv"), ep(8, "Season 2/Skeleton Knight - S02E08 - Other WEBDL-1080p.mkv")]]]),
  shokoFiles: [],
  torrents: [],
  wanted: ["eng"],
  ...overrides
});

console.log("episode names");
check("SxxEyy", JSON.stringify(episodeFromName("Show - S02E07 - Title.mkv")) === '{"season":2,"episode":7}');
check("SubsPlease style", JSON.stringify(episodeFromName("[SubsPlease] Gaikotsu Kishi-sama S2 - 07 (1080p) [A74C13D1].mkv")) === '{"season":2,"episode":7}');
check("a season folder and a bare number", JSON.stringify(episodeFromName("Show/Season 3/[Group] Show - 05v2 [1080p].mkv")) === '{"season":3,"episode":5}');
check("nothing to go on", episodeFromName("Show/random.mkv") === null);

console.log("extra copies");
{
  const report = run({
    shokoFiles: [
      shoko(1, "Skeleton Knight in Another World/Season 2/Skeleton Knight - S02E07 - Title WEBDL-1080p.mkv"),
      shoko(2, "Skeleton Knight in Another World/Season 2/[SubsPlease] Gaikotsu Kishi-sama S2 - 07 (1080p) [A74C13D1].mkv", { size: 1455 })
    ],
    torrents: [{ hash: "abc", name: "[SubsPlease] Gaikotsu S2 - 07", category: "Anime", contentPath: "/data/anime/Skeleton Knight in Another World/Season 2/[SubsPlease] Gaikotsu Kishi-sama S2 - 07 (1080p) [A74C13D1].mkv" }]
  });
  const copy = report.extraCopies[0];
  check("a file Sonarr does not track in its series folder is an extra copy", report.extraCopies.length === 1 && copy.fileId === 2);
  check("it names the episode and the copy that stays", copy.episode === "S02E07" && /S02E07/.test(copy.kept?.name ?? ""));
  check("it finds the torrent that put it there", copy.torrent?.hash === "abc");
}
check("the file Sonarr tracks is never an extra copy",
  run({ shokoFiles: [shoko(1, "Skeleton Knight in Another World/Season 2/Skeleton Knight - S02E07 - Title WEBDL-1080p.mkv")] }).extraCopies.length === 0);
check("path case does not matter",
  run({ shokoFiles: [shoko(1, "skeleton knight in another world/season 2/skeleton knight - s02e07 - title webdl-1080p.mkv")] }).extraCopies.length === 0);
check("a folder no Sonarr series owns is left to the unmanaged-folders check",
  run({ shokoFiles: [shoko(9, "Tetsunabe no Jan/Iron.Wok.Jan.S01E08.mkv")] }).extraCopies.length === 0);
{
  const report = run({ shokoFiles: [shoko(3, "Skeleton Knight in Another World/Season 2/[SubsPlease] Gaikotsu S2 - 09 (1080p).mkv")] });
  check("a file for an episode Sonarr has no other copy of is never an extra copy",
    report.extraCopies.length === 0 && report.untracked.length === 1);
}
{
  // Link Click: TVDB folded Season 4 into Season 3, Sonarr dropped the episodes, and every file in
  // the folder looked like an extra copy. Three episodes were deleted that way.
  const report = run({
    episodesBySeries: new Map([[1, []]]),
    shokoFiles: [
      shoko(5, "Skeleton Knight in Another World/Season 4/Show - S04E01 - The Forgotten Past WEBDL-1080p.mkv", { size: 1370 }),
      shoko(6, "Skeleton Knight in Another World/Season 4/Show - S04E02 - The Caged Beast WEBDL-1080p.mkv", { size: 1378 })
    ]
  });
  check("a season Sonarr lost track of is listed as untracked, not as removable copies",
    report.extraCopies.length === 0 && report.untracked.length === 2);
}
check("one Shoko file seen at two locations is reported once", run({
  shokoFiles: [shoko(4, "Skeleton Knight in Another World/Season 2/x - 07.mkv"), shoko(4, "Skeleton Knight in Another World/Season 2/x - 07.mkv")]
}).extraCopies.length === 1);

{
  // Shoko keys a file by hash, so a byte-identical second copy is the same file id at two locations,
  // and deleting that id deletes both of them.
  const tracked = "Skeleton Knight in Another World/Season 2/Skeleton Knight - S02E07 - Title WEBDL-1080p.mkv";
  const stray = "Skeleton Knight in Another World/Season 2/x S2 - 07.mkv";
  check("an identical copy sharing its Shoko id with the tracked file is never removable",
    run({ shokoFiles: [shoko(4, stray), shoko(4, tracked)] }).extraCopies.length === 0);
}
{
  const report = run({
    episodesBySeries: new Map([[1, [ep(7, "Season 2/Show - S02E07 - Welcome Banquet.mkv", { title: "Welcome Banquet" })]]]),
    shokoFiles: [shoko(5, "Skeleton Knight in Another World/Season 2/Show - S02E07 - Chinatown Investigation WEBDL-1080p.mkv")]
  });
  check("a file whose title is another episode's is not a copy of the one that took its number",
    report.extraCopies.length === 0 && report.untracked.length === 1);
}
{
  const name = "Skeleton Knight - S02E07 - Title WEBDL-1080p.mkv";
  const report = run({
    shokoFiles: [shoko(6, `Skeleton Knight in Another World/${name}`)],
    torrents: [{ hash: "keep", name, category: null, contentPath: `/data/anime/Skeleton Knight in Another World/Season 2/${name}` }]
  });
  check("the tracked file's own torrent is never attached to a same-named copy",
    report.extraCopies.length === 1 && report.extraCopies[0].torrent === null);
}

console.log("suspicious hand links");
{
  const goblin = [{ id: 2, title: "Goblin", path: "/data/anime/Goblin" }];
  const eps = [ep(6, "Season 1/Goblin - S01E06.mkv", { seasonNumber: 1 }), ep(50, "Season 1/Goblin - S01E50.mkv", { seasonNumber: 1 })];
  const files = [
    shoko(474, "Goblin/Season 1/Goblin - S01E06.mkv", { links: [{ shokoSeriesId: 37, shokoEpisodeIds: [707], verified: false }] }),
    shoko(475, "Goblin/Season 1/Goblin - S01E50.mkv", { links: [{ shokoSeriesId: 37, shokoEpisodeIds: [710], verified: false }] })
  ];
  const shokoEpisodes = new Map([[37, [
    { shokoEpisodeId: 706, episode: 6, hasFile: false }, { shokoEpisodeId: 707, episode: 7, hasFile: true }, { shokoEpisodeId: 710, episode: 10, hasFile: true }
  ]]]);
  const report = findFileProblems({ series: goblin, episodesBySeries: new Map([[2, eps]]), shokoFiles: files, torrents: [], wanted: ["eng"], shokoEpisodes });
  check("E06 hand-linked to AniDB 7 while AniDB 6 is empty is flagged",
    report.suspiciousLinks.length === 1 && report.suspiciousLinks[0].fileId === 474 && report.suspiciousLinks[0].expected === 6, JSON.stringify(report.suspiciousLinks));
  check("a split-cour number with no empty same-number episode is not flagged", !report.suspiciousLinks.some(x => x.fileId === 475));
  const verified = findFileProblems({ series: goblin, episodesBySeries: new Map([[2, eps]]), torrents: [], wanted: ["eng"], shokoEpisodes,
    shokoFiles: [shoko(474, "Goblin/Season 1/Goblin - S01E06.mkv", { links: [{ shokoSeriesId: 37, shokoEpisodeIds: [707], verified: true }] })] });
  check("a link AniDB made by hash is never second-guessed", verified.suspiciousLinks.length === 0);
}

console.log("subtitles");
check("English subtitles are watchable", watchable({ subtitles: "eng/ara", audioLanguages: "jpn" }, ["eng"]) === true);
check("an English dub without subtitles is watchable", watchable({ subtitles: "", audioLanguages: "jpn/eng" }, ["eng"]) === true);
check("French-only subtitles are not", watchable({ subtitles: "fre", audioLanguages: "jpn" }, ["eng"]) === false);
check("no subtitles and foreign audio is not", watchable({ subtitles: "", audioLanguages: "chi" }, ["eng"]) === false);
check("a file Sonarr has not scanned is not judged", watchable({ subtitles: "", audioLanguages: "" }, ["eng"]) === null);
check("another wanted language counts", watchable({ subtitles: "rum", audioLanguages: "jpn" }, ["eng", "rum"]) === true);
{
  const report = run({ episodesBySeries: new Map([[1, [ep(7, "Season 2/a.mkv", { subtitles: "chi/chi", audioLanguages: "jpn", sceneName: "[绿茶字幕组] Show - 07" })]]]) });
  check("an unwatchable file is listed with its release", report.unwatchable.length === 1 && report.unwatchable[0].episodeId === 107 &&
    report.unwatchable[0].release.includes("绿茶"));
}

console.log("renumbering (Link Click, TVDB moving the 2026 season from S3 back to S4)");
{
  const T = ["The Forgotten Past", "The Caged Beast", "Bloodbath in Laos", "JAE", "Welcome Banquet", "Testing the Waters",
    "Chinatown Investigation", "Blood-Red Storm", "Confession", "Misplaced Redemption", "The Exit Disappears", "Welcome Home"];
  const B = ["So Time Begins to Flow Again", "Prelude", "Them", "And Then There Were None", "Reunion", "Puzzle"];
  const file = i => `Season 3/Link Click - S03E${String(i + 1).padStart(2, "0")} - ${T[i]} WEBDL-1080p.mkv`;
  const lc = [{ id: 7, title: "Link Click", path: "/data/anime/Link Click" }];
  const episodes = [
    ...B.map((title, i) => ({ id: 300 + i, seasonNumber: 3, episodeNumber: i + 1, title, relativePath: file(i), sceneName: null })),
    ...T.map((title, i) => ({ id: 400 + i, seasonNumber: 4, episodeNumber: i + 1, title, relativePath: null }))
  ];
  const base = { series: lc, episodesBySeries: new Map([[7, episodes]]), torrents: [], wanted: ["eng"] };
  const fromShoko = findFileProblems({ ...base, shokoFiles: T.map((t, i) => shoko(i + 1, `Link Click/${file(i)}`)) });
  check("files Sonarr kept and files it lost both move", fromShoko.misplaced.length === 12, `${fromShoko.misplaced.length}`);
  // Shoko had not seen the files in their new folder: only Sonarr's scan of the disk knows E07-E12.
  const disk = new Map([[7, T.map((t, i) => ({ path: `/data/anime/Link Click/${file(i)}` }))]]);
  const lagging = findFileProblems({ ...base, shokoFiles: [], diskFiles: disk, lastSeasonMoves: new Map([[7, "2026-12-11T10:00:00Z"]]) });
  check("Sonarr's folder scan finds the files Shoko has not seen", lagging.misplaced.length === 12 &&
    lagging.misplaced.filter(move => move.from === null).map(move => move.to).join(",") === "S04E07,S04E08,S04E09,S04E10,S04E11,S04E12",
    lagging.misplaced.map(move => `${move.from}->${move.to}`).join(" "));
  check("a tracked file is not offered twice", new Set(lagging.misplaced.map(move => move.toEpisodeId)).size === 12);
  check("a second renumbering says when the last one was", lagging.misplaced.every(move => move.renumberedBefore === "2026-12-11T10:00:00Z"));
  check("no extra copies are made up", lagging.extraCopies.length === 0);
}

console.log(failures === 0 ? "\nall checks passed" : `\n${failures} check(s) failed`);
process.exit(failures > 0 ? 1 : 0);
