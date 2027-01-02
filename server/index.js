import { timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { csrf } from "hono/csrf";

import { config, enabled } from "./config.js";
import { cached, invalidate, loadSnapshot, saveSnapshot, stats as cacheStats } from "./cache.js";
import * as anilist from "./anilist.js";
import * as seerr from "./jellyseerr.js";
import * as sonarr from "./sonarr.js";
import * as qbit from "./qbit.js";
import * as jellyfin from "./jellyfin.js";
import * as radarr from "./radarr.js";
import * as shoko from "./shoko.js";
import * as anilistList from "./anilist-list.js";
import * as sequels from "./sequels.js";
import { createDetailWarmer } from "./warm-details.js";
import { inBackground } from "./anilist-queue.js";
import * as planning from "./planning.js";
import * as autolink from "./autolink.js";
import * as warm from "./warm.js";
import * as images from "./images.js";
import * as hidden from "./hidden.js";
import * as mapping from "./mapping.js";
import * as scrobble from "./scrobble.js";
import * as reconcile from "./reconcile.js";
import * as health from "./health.js";
import { pageTorrents } from "./activity.js";
import * as linker from "./linker.js";
import * as fileProblems from "./files.js";
import * as guard from "./guard.js";
import * as ai from "./ai.js";
import * as settings from "./settings.js";
import * as webhook from "./webhook.js";
import * as auth from "./auth.js";
import { withinADay } from "./dates.js";
import { request } from "./http.js";
import { describe, mapLimit } from "./requests.js";
import { hit as rateHit } from "./ratelimit.js";
import { upstreamStats } from "./metrics.js";

const app = new Hono();

// The socket address is the reverse proxy when there is one, so the forwarded header is only
// believed if you say there is a proxy in front. Otherwise anyone could spoof it and walk around
// the per-address limits.
const clientAddress = c => {
  if (config.trustProxy) {
    // The RIGHTMOST entry, not the leftmost. A proxy appends the peer it actually spoke to, so the
    // left of the list is whatever the client sent: reading it let anyone mint a fresh rate-limit
    // bucket per request, and pin a lockout on someone else's address.
    const forwarded = c.req.header("x-forwarded-for")?.split(",").at(-1)?.trim();
    if (forwarded) return forwarded;
  }
  return c.env?.incoming?.socket?.remoteAddress || "unknown";
};

// Headers that cost nothing and remove whole categories of problem: no sniffing, no framing, no
// referrer leaking the address of a private instance, and a policy tight enough that an injected
// script has nowhere to send anything.
app.use("*", async (c, next) => {
  await next();
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Referrer-Policy", "no-referrer");
  c.header("X-Frame-Options", "DENY");
  c.header("Cross-Origin-Opener-Policy", "same-origin");
  c.header("Permissions-Policy", "geolocation=(), microphone=(), camera=()");
  c.header(
    "Content-Security-Policy",
    [
      "default-src 'self'",
      // AniList serves every cover and banner. data: covers the inline SVG icons.
      "img-src 'self' data: https://s4.anilist.co https://img.anili.st",
      // Vite injects the stylesheet and the app sets style attributes.
      "style-src 'self' 'unsafe-inline'",
      "font-src 'self' data:",
      "script-src 'self'",
      "connect-src 'self'",
      "form-action 'self'",
      "base-uri 'none'",
      "object-src 'none'",
      "frame-ancestors 'none'"
    ].join("; ")
  );
});

// A blunt ceiling per address. High enough that the UI polling health every 60s and opening
// panels never notices, low enough that scraping or a guessing loop hits a wall.
app.use("/api/*", async (c, next) => {
  const check = rateHit(`api:${clientAddress(c)}`, { max: config.rateLimit, windowMs: 60 * 1000 });
  if (!check.allowed) {
    c.header("Retry-After", String(check.retryIn));
    return c.json({ error: `too many requests, try again in ${check.retryIn}s` }, 429);
  }
  return next();
});

// Nothing this API accepts is large, and an unbounded body is free memory for anyone who asks.
// Hono's own middleware measures the stream rather than trusting Content-Length, which a chunked
// request simply omits.
app.use(
  "/api/*",
  bodyLimit({
    maxSize: 64 * 1024,
    onError: c => c.json({ error: "request body too large" }, 413)
  })
);

// Ahead of the origin check and the login, because the calls those turn away are the ones worth
// explaining: Jellyfin only logs a status code. A test sent by this process stops here, having shown
// that the address works. It does nothing else, so it needs no credential.
app.use(webhook.HOOK_PATH, async (c, next) => {
  if (c.req.method !== "POST") return next();
  if (webhook.claimProbe(c.req.header(webhook.PROBE_HEADER))) return c.json({ ok: true, note: "webhook reachable" });
  await next();
  webhook.recordRefusal(c.res.status, { hasCredential: Boolean(bearerToken(c) || c.req.query("token")) });
});

// Hono's c.req.json() parses the body regardless of Content-Type, so a cross-origin
// <form enctype="text/plain"> is a simple request that would reach the mutating routes.
// The origin check blocks that. A caller that sends application/json is let through whatever its
// origin, because a browser cannot send that cross-origin without a preflight nobody answers, so
// this is not a substitute for authenticating a route.
app.use("/api/*", csrf());

// Without an explicit directive browsers may heuristically cache these GETs, which showed a
// season as still requestable after it had already been requested.
app.use("/api/*", async (c, next) => {
  await next();
  c.header("Cache-Control", "no-store");
});

// The shared secret, wherever a request may carry one instead of a cookie.
const bearerToken = c => c.req.header("authorization")?.replace(/^Bearer\s+/i, "") || c.req.header("x-hikari-token");
const hasToken = c => {
  const provided = bearerToken(c);
  return Boolean(config.token && provided && sameSecret(provided, config.token));
};

const sessionFor = c => auth.verify(auth.readCookie(c.req.header("cookie")));

// Nothing is served while the settings file cannot be read: see settings.locked().
app.use("/api/*", async (c, next) => {
  const open = c.req.path === "/api/health/live" || (c.req.path === "/api/auth" && c.req.method === "GET");
  if (!settings.locked() || open) return next();
  return c.json({ error: "Hikari cannot read its settings file, so it is locked. Its log says how to fix it" }, 503);
});

// A Jellyfin-backed session, when it is switched on. Everything under /api is gated except the
// auth routes, which have to be reachable to sign in, and the webhook when a token protects it.
app.use("/api/*", async (c, next) => {
  if (!config.auth.enabled) return next();

  const path = c.req.path;
  if (path === "/api/auth" || path.startsWith("/api/auth/")) return next();
  // The container healthcheck is a bare fetch with no cookie and no token, so turning the login on
  // used to mark the container unhealthy for as long as it stayed on. Liveness is exempt because it
  // says nothing beyond "the process is answering". The detailed /api/health is not, because it
  // names every configured service and its version.
  if (path === "/api/health/live") return next();
  // Sonarr's Connect cannot hold a cookie, so the webhook is exempt, but only when the shared
  // secret is actually set. Exempting it unconditionally left it open on a login-only install.
  if (path.startsWith("/api/hooks/") && config.token) return next();

  // Deliberately not gated on enabled.jellyfin. Clearing or rotating the Jellyfin key used to turn
  // the whole gate off and silently make a private instance public; a security control should fail
  // closed. The recovery is documented: remove the auth block from the settings file and restart.
  if (!enabled.jellyfin) {
    if (hasToken(c)) return next();
    return c.json({ error: "login is switched on but Jellyfin is not configured, so nobody can sign in" }, 503);
  }

  if (sessionFor(c)) return next();

  // A script with the shared secret is still allowed through: automation cannot hold a cookie.
  if (hasToken(c)) return next();

  return c.json({ error: "sign in required" }, 401);
});

// Only trust the forwarded protocol when a proxy is declared, for the same reason as the address.
const isHttps = c =>
  (config.trustProxy && c.req.header("x-forwarded-proto") === "https") ||
  new URL(c.req.url).protocol === "https:";

// Optional shared secret for the state-changing routes. Unset = LAN-trusted, which is the
// same posture as the rest of the stack, but the port must then stay off the internet.
app.use("/api/request", requireToken);
app.use("/api/sonarr/*", requireToken);
app.use("/api/list/*", requireToken);
app.use("/api/shoko/*", requireToken);
app.use("/api/jellyfin/*", requireToken);
app.use("/api/autolink", requireToken);
app.use("/api/activity/health", requireToken);
app.use("/api/activity/clear-missing", requireToken);
app.use("/api/activity/avdump", requireToken);
app.use("/api/link/*", requireToken);
app.use("/api/activity/files/*", requireToken);
app.use("/api/hooks/*", requireToken);
app.use("/api/hidden/*", requireToken);
app.use("/api/settings", requireToken);
app.use("/api/settings/*", requireToken);

// The settings hold every service address and can point Jellyfin itself somewhere else, which would
// send the next person's password to a host of the attacker's choosing. So when login is on, they
// belong to Jellyfin administrators, not to everyone in the household with an account.
app.use("/api/settings", requireAdmin);
app.use("/api/settings/*", requireAdmin);

async function requireAdmin(c, next) {
  if (!config.auth.enabled || !enabled.jellyfin) return next();
  // A caller holding the shared secret is automation the owner set up, not a household account.
  if (hasToken(c)) return next();

  const session = sessionFor(c);
  if (!session) return c.json({ error: "sign in required" }, 401);
  if (!session.admin) return c.json({ error: "only Jellyfin administrators can change the settings" }, 403);
  return next();
}

async function requireToken(c, next) {
  if (!config.token) return next();
  // Reads are exempt except for the settings, which describe every service address, the
  // qBittorrent username and the last four characters of every key. That is a network map, not
  // an anime catalogue.
  if (c.req.method === "GET" && !c.req.path.startsWith("/api/settings")) return next();

  // A signed-in session satisfies this too. The token exists to authenticate callers that cannot
  // hold a cookie; a verified Jellyfin login is a stronger credential than a shared secret, not a
  // weaker one, and without this the browser UI went read-only the moment a token existed, which
  // made the token and the login mutually exclusive. Settings stay administrator-only regardless,
  // because requireAdmin runs on top of this.
  if (config.auth.enabled && sessionFor(c)) return next();

  // A query token is accepted on the webhook only, because Sonarr's Connect cannot send custom
  // headers. Everywhere else it would just be a token in your access logs and Referer headers
  // for no benefit.
  const fromQuery = c.req.path.startsWith("/api/hooks/") ? c.req.query("token") : undefined;
  const provided =
    c.req.header("authorization")?.replace(/^Bearer\s+/i, "") || c.req.header("x-hikari-token") || fromQuery;
  if (!sameSecret(provided, config.token)) return c.json({ error: "unauthorized" }, 401);
  return next();
}

// Length is compared first because timingSafeEqual throws on a mismatch, and the length of a
// shared secret is not what anyone is trying to keep quiet. Byte length, not string length: one
// multi-byte character otherwise reached timingSafeEqual and threw, giving a 500 instead of a 401.
function sameSecret(provided, expected) {
  if (typeof provided !== "string") return false;
  const given = Buffer.from(provided, "utf8");
  const want = Buffer.from(expected, "utf8");
  if (given.length !== want.length) return false;
  return timingSafeEqual(given, want);
}

app.onError((err, c) => {
  // csrf() and other middleware throw HTTPException with their own status/response.
  if (typeof err.getResponse === "function") {
    console.error(`[hikari] ${c.req.method} ${c.req.path} -> ${err.status ?? "?"} ${err.message}`);
    return err.getResponse();
  }

  // Not a failure of anything: AniList asked Hikari to wait, and the caller is told for how long so
  // it can come back rather than treating the title as broken.
  if (err.name === "RateLimitedError") {
    console.warn(`[hikari] ${c.req.method} ${c.req.path} -> AniList rate limited, retry in ${err.retryIn}s`);
    c.header("Retry-After", String(err.retryIn));
    return c.json({ error: err.message, service: err.service, retryIn: err.retryIn }, 503);
  }

  const status = err.httpStatus ?? (err.name === "UpstreamError" ? 502 : 500);
  // Upstream bodies carry internal paths, versions and config; log them, never return them.
  console.error(`[hikari] ${c.req.method} ${c.req.path} -> ${err.message}`, err.body ?? "");
  return c.json({ error: err.message, service: err.service ?? null }, status);
});

// Collects per-service failures so a broken integration is reported rather than rendering as
// an empty library. /api/activity already did this; the annotate path did not.
async function annotate(media, problems = {}) {
  const list = Array.isArray(media) ? media : [media];
  const note = (service, err) => {
    if (!problems[service]) problems[service] = err.message;
    return null;
  };

  const listIndex = await anilistList.listIndex().catch(err => {
    note("anilistList", err);
    return new Map();
  });
  const enriched = await Promise.all(
    list.map(async item => {
      if (!item) return item;

      // Shoko first: it supplies the TvDB id that makes the Sonarr match exact. Its index is
      // one cached call for the whole library, so the extra await costs nothing per item.
      const shokoInfo = await shoko.infoFor(item).catch(err => note("shoko", err));

      const [library, movie] = await Promise.all([
        sonarr.findMatch(item, shokoInfo).catch(err => note("sonarr", err)),
        radarr.findMatch(item).catch(err => note("radarr", err))
      ]);

      const watch = await jellyfin.progressFor(item, library, shokoInfo).catch(err => note("jellyfin", err));

      return { ...item, library, movie, shoko: shokoInfo, watch, list: listIndex.get(item.id) || null };
    })
  );
  return Array.isArray(media) ? enriched : enriched[0];
}

// Liveness, not readiness: it answers as long as the process is serving, and deliberately reveals
// nothing about the configuration. This is what the container healthcheck polls, so an upstream
// service being down is never a reason to restart Hikari.
app.get("/api/health/live", c => c.json({ ok: true }));

app.get("/api/health", async c => {
  const checks = {};

  const probe = async (name, isEnabled, fn) => {
    if (!isEnabled) return { configured: false, ok: false, detail: "not configured" };
    try {
      return { configured: true, ok: true, detail: await fn() };
    } catch (err) {
      return { configured: true, ok: false, detail: err.message };
    }
  };

  const [jellyseerr, sonarrCheck, radarrCheck, qbitCheck, jellyfinCheck, shokoCheck, listCheck, anilistCheck] = await Promise.all([
    probe("jellyseerr", enabled.jellyseerr, async () => `v${(await seerr.status()).version}`),
    probe("sonarr", enabled.sonarr, () => sonarr.version()),
    probe("radarr", enabled.radarr, () => radarr.version()),
    probe("qbittorrent", enabled.qbit, () => qbit.version()),
    // Deliberately cheap: seriesIndex() is a full recursive Jellyfin listing and health is
    // polled every 60s, which would re-index forever from a single idle tab.
    probe("jellyfin", enabled.jellyfin, async () => `v${(await jellyfin.systemInfo()).Version}`),
    probe("shoko", enabled.shoko, () => shoko.version()),
    probe("anilist list", enabled.anilistList, async () => (await anilistList.viewer()).name),
    probe("anilist", true, async () => `${(await anilist.page({ sort: ["TRENDING_DESC"], perPage: 1 })).media.length} ok`)
  ]);

  Object.assign(checks, {
    jellyseerr,
    sonarr: sonarrCheck,
    radarr: radarrCheck,
    qbittorrent: qbitCheck,
    jellyfin: jellyfinCheck,
    shoko: shokoCheck,
    anilistList: listCheck,
    anilist: anilistCheck
  });
  // The probes say whether a service answers; the cache and latency figures say how the app has
  // been getting on with them since boot, which is the half of "is it healthy" a green dot hides.
  // The snapshot path stays out of the response: it is a filesystem detail the boot log already has.
  const { snapshot, ...cache } = cacheStats();
  return c.json({
    ok: Object.values(checks).every(x => x.ok || !x.configured),
    checks,
    uptimeSeconds: Math.round(process.uptime()),
    cache: { ...cache, persisted: Boolean(snapshot) },
    upstream: upstreamStats()
  });
});

app.get("/api/discover", async c => {
  warm.noteActivity();
  return c.json(await buildDiscover());
});

// The Discover page as one object. Split from the route because the warmer calls it too: once on
// boot so the first open answers from memory, and afterwards to keep the entries behind it fresh.
async function buildDiscover() {
  const now = anilist.currentSeason();
  const next = anilist.shiftSeason(now, 1);

  const problems = {};

  const [airing, trending, upcoming, top, continuing, plannedMedia] = await Promise.all([
    anilist.page({ season: now.season, seasonYear: now.year, sort: ["POPULARITY_DESC"], perPage: 30 }, undefined, { persist: true }),
    anilist.page({ sort: ["TRENDING_DESC"], perPage: 30 }, undefined, { persist: true }),
    anilist.page({ season: next.season, seasonYear: next.year, sort: ["POPULARITY_DESC"], perPage: 30 }, undefined, { persist: true }),
    anilist.page({ sort: ["SCORE_DESC"], perPage: 30 }, 6 * 60 * 60 * 1000, { persist: true }),
    // Needs your list, so it is empty without a token, and a failure here must not cost you the
    // whole page: the other four rows do not depend on it.
    sequels.sequels().catch(err => {
      problems.anilistList = err.message;
      return [];
    }),
    planning.planned().catch(err => {
      problems.anilistList = err.message;
      return [];
    })
  ]);

  const rows = await Promise.all(
    [
      // First when there is anything in it. A sequel to something you finished beats anything a
      // popularity sort can offer, which is the whole reason the row exists.
      { id: "continuing", title: "Continue the story", media: continuing },
      // Which planned titles are ready depends on the library, so this row is filtered after
      // annotate rather than before like the others.
      { id: "planning", title: "Ready to start", media: plannedMedia, ready: true },
      { id: "airing", title: `Airing now · ${label(now)}`, media: airing.media },
      { id: "trending", title: "Trending this week", media: trending.media },
      { id: "upcoming", title: `Coming next · ${label(next)}`, media: upcoming.media },
      { id: "top", title: "Highest rated of all time", media: top.media }
    ].map(async ({ ready, ...row }) => {
      const annotated = await annotate(hidden.filter(row.media), problems);
      return { ...row, media: ready ? planning.readyToStart(annotated) : annotated };
    })
  );

  warmDetails(rows);
  return { season: now, rows, errors: problems };
}

// The first cards of every row are the ones anybody opens, so their panels are composed in the
// background ahead of the click. See warm-details.js for what that actually keeps warm and why.
const WARM_PER_ROW = 10;
const detailWarmer = createDetailWarmer({
  // The same key the detail route reads, so a click on a title mid-warm shares its work.
  warm: id => cached(`hikari:anime:${id}`, ANIME_DETAIL_TTL_MS, () => composeAnime(id))
});

// Fire and forget: the Discover response never waits for it. It throttles itself, so calling it on
// every Discover load is what keeps it running exactly while the deck is in use. CACHE_WARM=0 turns
// it off along with the rest of the warm-up.
function warmDetails(rows) {
  if (!config.cacheWarm) return;
  inBackground(() => detailWarmer.run(rows, WARM_PER_ROW))
    .then(result => {
      if (result.skipped || result.warmed + result.failed === 0) return;
      console.log(`[hikari] warmed ${result.warmed} title panel${result.warmed === 1 ? "" : "s"}${result.failed ? `, ${result.failed} failed` : ""}`);
    })
    .catch(err => console.warn(`[hikari] panel warm-up failed: ${err.message}`));
}

// The same row Discover shows, on its own, so it can be polled or read without paying for the
// other four rows.
app.get("/api/sequels", async c => {
  if (!enabled.anilistList) {
    return c.json({ configured: false, media: [], detail: "Needs an AniList token to read your list" });
  }
  const problems = {};
  const media = await annotate(hidden.filter(await sequels.sequels()), problems);
  return c.json({ configured: true, media, errors: problems });
});

// "Not interested". Anyone signed in may hide a title; it is a view preference, not configuration,
// so it is not behind the administrator gate the settings are.
app.get("/api/hidden", c => c.json({ hidden: hidden.list() }));

app.post("/api/hidden/:id", async c => {
  const body = await c.req.json().catch(() => ({}));
  const title = typeof body?.title === "string" ? body.title : "";
  return c.json(hidden.hide(c.req.param("id"), title));
});

app.delete("/api/hidden/:id", c => c.json(hidden.show(c.req.param("id"))));

app.get("/api/schedule", async c => {
  const requested = Number(c.req.query("days") ?? 7);
  // NaN survives Math.min/Math.max and would send an unbounded window to AniList while
  // minting a permanent cache entry, so reject it before clamping.
  const days = Number.isFinite(requested) ? Math.min(Math.max(Math.trunc(requested), 1), 14) : 7;

  // Bucket the window to 15 minutes. A per-second `from` made the cache key unique on every
  // request, so the schedule was refetched from AniList every single time.
  const bucket = 15 * 60;
  const from = Math.floor(Date.now() / 1000 / bucket) * bucket - 3600;
  const to = from + days * 86400;

  const items = hidden.filter(await anilist.schedule(from, to), entry => entry.media);
  const problems = {};
  const annotated = await annotate(items.map(x => x.media), problems);

  return c.json({
    from,
    to,
    errors: problems,
    items: items.map((entry, index) => ({ episode: entry.episode, airingAt: entry.airingAt, media: annotated[index] }))
  });
});

app.get("/api/search", async c => {
  const q = (c.req.query("q") || "").trim();
  const season = c.req.query("season") || undefined;
  const year = c.req.query("year") ? Number(c.req.query("year")) : undefined;
  const format = c.req.query("format") || undefined;
  const genre = c.req.query("genre") || undefined;

  if (!q && !season && !year && !genre && !format) return c.json({ media: [] });

  const result = await anilist.page(
    {
      search: q || undefined,
      season,
      seasonYear: year,
      genre,
      format_in: format ? [format] : undefined,
      sort: q ? ["SEARCH_MATCH"] : ["POPULARITY_DESC"],
      perPage: 40
    },
    5 * 60 * 1000
  );

  const problems = {};
  const annotated = await annotate(result.media, problems);
  return c.json({ total: result.total, media: annotated, errors: problems });
});

// The composed body sits on top of seerr's own detail cache, so the two TTLs add up: a request
// state changed in Jellyseerr directly (which no invalidate() can see) is visible after at most
// seerr.DETAIL_TTL_MS plus this. Half of seerr's TTL keeps that worst case at 45s. Changes made
// through Hikari clear this entry immediately: invalidate() sweeps composed "hikari:" entries
// whenever any upstream it was built from is invalidated.
const ANIME_DETAIL_TTL_MS = seerr.DETAIL_TTL_MS / 2;

app.get("/api/anime/:id", async c => {
  // A non-integer id becomes NaN, which JSON.stringify turns into a null GraphQL variable.
  // AniList then drops the id filter entirely and returns an arbitrary title.
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id) || id <= 0) return c.json({ error: "id must be a positive integer" }, 400);

  const composed = await cached(`hikari:anime:${id}`, ANIME_DETAIL_TTL_MS, () => composeAnime(id));
  if (!composed) return c.json({ error: "not found" }, 404);

  // `narrowing` is the detached post-request correction, which finishes long after the request
  // response and is read live rather than composed, because the panel polls this route to follow it.
  const narrowing = reconcile.statusFor(id);
  const inspection = composed.inspection;
  const cours = inspection || narrowing ? { ...(inspection || {}), narrowing } : null;

  // Read live rather than composed: hiding is the one edit that must show on the very next read.
  return c.json({ ...composed.body, cours, hidden: hidden.isHidden(id) });
});

async function composeAnime(id) {
  const anime = await anilist.byId(id);
  if (!anime) return null;

  const [shokoInfo, request] = await Promise.all([
    shoko.infoFor(anime).catch(() => null),
    enabled.jellyseerr ? seerr.resolve(anime).catch(err => ({ matched: false, error: err.message })) : Promise.resolve(null)
  ]);

  // Sonarr's match only needs shokoInfo, so it joins the fan-out rather than holding a round trip
  // of its own in front of it.
  const [library, movie, listEntry, files, franchise] = await Promise.all([
    sonarr.findMatch(anime, shokoInfo).catch(() => null),
    radarr.findMatch(anime, request?.tmdbId).catch(() => null),
    anilistList.entryFor(anime.id).catch(() => null),
    shokoInfo ? shoko.fileDetail(shokoInfo.shokoId).catch(() => null) : Promise.resolve(null),
    franchiseStrip(anime).catch(() => null)
  ]);

  const [report, routing, watch, inspection] = await Promise.all([
    // Reconciled here rather than behind a button: "3 missing" on its own sent me looking for a
    // download that had already happened. Everything it needs is cached by this point, which is
    // also why it can run alongside the rest instead of ahead of them.
    shokoInfo && files?.missing?.length ? missingReport(id).catch(() => null) : Promise.resolve(null),
    describeRouting(request).catch(() => null),
    jellyfin.progressFor(anime, library, shokoInfo).catch(() => null),
    // Whether TMDB has folded several of Sonarr's seasons into one, which is what makes a plain
    // Jellyseerr season request unable to express the cour that was asked for.
    request?.matched && request.mediaType === "tv"
      ? reconcile.inspect({ anime, tmdbSeasons: request.seasons, library }).catch(() => null)
      : Promise.resolve(null)
  ]);

  // AniList's own count, not Shoko's: what comes back is compared against AniList progress.
  const episodes = watch ? await jellyfin.episodeProgress(watch.ids, anime.episodes).catch(() => null) : null;

  // A match on the whole series can hold other seasons, so its items are not this entry's episodes.
  const trusted = episodes && !watch.season ? { ...episodes, items: null } : episodes;

  return {
    inspection,
    body: {
      ...anime,
      library,
      movie,
      shoko: shokoInfo ? { ...shokoInfo, files, report: report?.error ? null : report } : null,
      list: listEntry,
      request,
      routing,
      franchise,
      watch: watch ? { ...watch, episodes: trusted } : null,
      links: { ...seerr.links(anime, request), jellyfin: await jellyfin.itemLink() }
    }
  };
}

// The broadcast chain around a title, each season badged from the library like a card. Null when
// the title stands alone, so the panel has nothing to draw. The chain walk is cached for a day and
// the media come from the shared byIds cache; only the badges are computed here.
async function franchiseStrip(anime) {
  const ids = await anilist.franchise(anime.id);
  if (!ids || ids.length < 2) return null;

  const media = await anilist.byIds(ids);
  const byId = new Map(media.filter(Boolean).map(item => [item.id, item]));
  const ordered = ids.map(id => byId.get(id)).filter(Boolean);
  const annotated = await annotate(ordered);

  return annotated.map(item => {
    // A season that has not aired cannot be on disk. The title matcher will happily map "2nd Season"
    // onto the Sonarr series that holds season one, and a "4/12 eps" badge on an announcement is a
    // lie, so unaired entries carry no library state at all.
    const unaired = item.status === "NOT_YET_RELEASED";
    return {
      id: item.id,
      title: item.title,
      cover: item.cover,
      format: item.format,
      status: item.status,
      episodes: item.episodes,
      season: item.season,
      seasonYear: item.seasonYear,
      library: unaired ? null : item.library,
      movie: unaired ? null : item.movie,
      watch: unaired ? null : item.watch,
      list: item.list,
      current: item.id === anime.id
    };
  });
}

app.post("/api/request", async c => {
  const body = (await c.req.json().catch(() => null)) ?? {};
  const { mediaType } = body;
  let seasons = body.seasons;

  if (!body.tmdbId || !mediaType) return c.json({ error: "tmdbId and mediaType are required" }, 400);
  // It becomes part of a Jellyseerr path, so nothing but an id may pass.
  const tmdbId = Number(body.tmdbId);
  if (!Number.isInteger(tmdbId) || tmdbId <= 0) return c.json({ error: "tmdbId must be a positive integer" }, 400);
  if (mediaType !== "tv" && mediaType !== "movie") return c.json({ error: "mediaType must be tv or movie" }, 400);
  if (mediaType === "tv" && seasons !== "all" && !Array.isArray(seasons)) {
    return c.json({ error: "seasons must be 'all' or an array of season numbers" }, 400);
  }
  if (Array.isArray(seasons) && !seasons.every(number => Number.isInteger(Number(number)) && Number(number) >= 0)) {
    return c.json({ error: "seasons must be 'all' or an array of season numbers" }, 400);
  }

  // Drop seasons Jellyseerr already tracks, so a stale UI or a direct API call cannot create
  // a duplicate request. "all" is expanded here for the same reason.
  if (mediaType === "tv") {
    const detail = await seerr.tvDetail(tmdbId).catch(() => null);
    if (detail) {
      const taken = seerr.takenSeasons(detail);

      const requestedSeasons =
        seasons === "all"
          ? (detail.seasons || []).filter(season => season.seasonNumber > 0).map(season => season.seasonNumber)
          : seasons.map(Number);

      const fresh = requestedSeasons.filter(number => !taken.has(number));

      if (fresh.length === 0) {
        return c.json(
          {
            error: `Already requested in Jellyseerr: season${taken.size === 1 ? "" : "s"} ${[...taken.keys()].sort((a, b) => a - b).join(", ")}. Nothing new to request.`,
            service: "jellyseerr",
            alreadyRequested: [...taken.keys()].sort((a, b) => a - b)
          },
          409
        );
      }

      seasons = fresh;
    }
  }

  // TMDB does not tag every anime with keyword 210024. When it has not, Jellyseerr would
  // apply the standard TV profile and root folder, so send the anime targets explicitly.
  let overrides;
  let forced = null;
  if (body.forceAnime && mediaType === "tv") {
    const servers = await seerr.sonarrServers();
    const server = servers.find(s => s.isDefault && !s.is4k) || servers[0];

    // Refuse rather than silently fall back: without the override this request lands in the
    // standard TV root with the standard profile, which is the failure being prevented.
    if (!server || !server.activeAnimeProfileId || !server.activeAnimeDirectory) {
      return c.json(
        {
          error:
            "Anime override required but Jellyseerr has no anime profile or root folder configured on its Sonarr server. Set them in Jellyseerr, or request from Jellyseerr directly.",
          service: "jellyseerr"
        },
        409
      );
    }

    overrides = {
      serverId: server.id,
      profileId: server.activeAnimeProfileId,
      rootFolder: server.activeAnimeDirectory,
      ...((server.animeTags || []).length > 0 ? { tags: server.animeTags } : {})
    };
    forced = { profileId: overrides.profileId, rootFolder: overrides.rootFolder };
  }

  const created = await seerr.createRequest({ tmdbId, mediaType, seasons, overrides });

  // TMDB folds several of Sonarr's seasons into one for a lot of anime, so the season number just
  // sent cannot say which cour was meant. Correct Sonarr once Jellyseerr has added the series.
  // Detached: it waits on Sonarr and on the download queue, which takes far longer than a request
  // should. The result is reported through the detail route.
  let narrowing = null;
  if (mediaType === "tv" && body.anilistId && enabled.sonarr) {
    const anime = await anilist.byId(Number(body.anilistId)).catch(() => null);
    const detail = await seerr.tvDetail(tmdbId).catch(() => null);

    // The library match matters: without Sonarr's episodes, inspect can only see seasons TMDB has
    // folded together and misses the opposite case entirely -- AniList splitting a cour that Sonarr
    // keeps whole, like Slime's second season. That case has no season-count discrepancy to spot,
    // only a cour that covers half a Sonarr season.
    const library = anime ? await sonarr.findMatch(anime, null).catch(() => null) : null;
    const inspection = anime
      ? await reconcile.inspect({ anime, tmdbSeasons: detail?.seasons, library }).catch(() => null)
      : null;

    // `whole` is the user saying the cour logic does not apply: they want the series. Jellyseerr
    // still only monitors the one TMDB season it was given, so this needs correcting too -- in the
    // opposite direction, by monitoring everything.
    if (anime && (inspection?.lumped || body.whole === true)) {
      reconcile.startNarrowing({ anime, tmdbId, whole: body.whole === true });
      narrowing = { started: true, whole: body.whole === true };
    }
  }

  return c.json({
    ok: true,
    requestId: created.id,
    status: created.status,
    media: created.media?.status ?? null,
    forcedAnime: forced,
    narrowing
  });
});

app.get("/api/list", async c => {
  const me = await anilistList.viewer();
  if (!me) return c.json({ configured: false, entries: [] });

  const index = await anilistList.listIndex();
  const status = c.req.query("status");

  const entries = [...index.entries()]
    .map(([anilistId, entry]) => ({ anilistId, ...entry }))
    .filter(entry => (status ? entry.status === status : true))
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));

  return c.json({ configured: true, user: me, writable: config.anilist.allowWrites, entries });
});

app.post("/api/list/:anilistId", async c => {
  const anilistId = Number(c.req.param("anilistId"));
  if (!Number.isInteger(anilistId) || anilistId <= 0) {
    return c.json({ error: "anilistId must be a positive integer" }, 400);
  }

  const body = await c.req.json().catch(() => ({}));
  const saved = await anilistList.saveEntry({
    mediaId: anilistId,
    status: body.status,
    progress: body.progress,
    score: body.score
  });

  return c.json({ ok: true, entry: saved });
});

// Sonarr's seriesType cannot be set through Jellyseerr, so it is repaired here.
app.post("/api/sonarr/series/:id/series-type", async c => {
  const body = await c.req.json().catch(() => ({}));
  const seriesType = body.seriesType || "anime";

  if (!["anime", "standard", "daily"].includes(seriesType)) {
    return c.json({ error: "seriesType must be anime, standard or daily" }, 400);
  }

  const result = await sonarr.setSeriesType(Number(c.req.param("id")), seriesType);
  return c.json({ ok: true, ...result });
});

// Narrow Sonarr to the episodes one AniList entry actually covers. Runs automatically after a
// request for a show whose TMDB seasons are lumped; this route is how a season picked by hand gets
// applied, and how a narrowing that could not decide gets retried.
//
// Season is optional: without it the cour is resolved from air dates, which is what the automatic
// path does. With it, the choice is taken as given.
app.post("/api/sonarr/narrow/:anilistId", async c => {
  const anilistId = Number(c.req.param("anilistId"));
  if (!Number.isInteger(anilistId) || anilistId <= 0) {
    return c.json({ error: "anilistId must be a positive integer" }, 400);
  }

  const body = await c.req.json().catch(() => ({}));
  const seasonNumber = body.seasonNumber === undefined || body.seasonNumber === null ? null : Number(body.seasonNumber);

  if (seasonNumber !== null && (!Number.isInteger(seasonNumber) || seasonNumber < 1)) {
    return c.json({ error: "seasonNumber must be a positive integer" }, 400);
  }

  const mode = body.mode || "exclusive";
  if (!["exclusive", "add", "whole"].includes(mode)) {
    return c.json({ error: "mode must be exclusive, add or whole" }, 400);
  }

  const anime = await anilist.byId(anilistId);
  if (!anime) return c.json({ error: "not found" }, 404);

  const shokoInfo = await shoko.infoFor(anime).catch(() => null);
  const library = await sonarr.findMatch(anime, shokoInfo).catch(() => null);

  if (!library) {
    return c.json(
      {
        error:
          "Sonarr has no series for this title yet, so there is nothing to narrow. Request it first, or add it in Sonarr.",
        service: "sonarr"
      },
      409
    );
  }

  // Two steps, the same as POST /api/sonarr/missing/:anilistId: without confirm nothing is written
  // and the response is the plan. This route unmonitors episodes and deletes downloads, so it is
  // worth being able to read what it intends first.
  const result =
    mode === "whole"
      ? await reconcile.monitorWholeSeries({ anime, series: library, apply: body.confirm === true })
      : await reconcile.narrowSeries({
          anime,
          series: library,
          seasonNumber,
          mode,
          apply: body.confirm === true
        });

  // Jellyseerr's search can still be running when a cour is narrowed by hand, so keep sweeping in
  // the background here as well rather than only on the automatic path.
  const { guardWith, ...response } = result;
  if (result.applied && guardWith) reconcile.watchQueue(anilistId, guardWith);

  // not-confirmed is a plan, not a failure, so it answers 200.
  if (response.reason === "not-confirmed") return c.json({ ok: true, ...response });
  if (!response.applied) return c.json({ ok: false, ...response }, 409);
  return c.json({ ok: true, ...response });
});

// Episodes AniDB says have aired but that are not on disk. AniDB numbers a split cour from 1
// while Sonarr keeps TVDB's numbering, so episode numbers cannot be compared directly. The
// air date is the only field both sides agree on. Anything that does not match a single Sonarr
// episode without a file is reported and left alone rather than guessed at.
const MAX_SEARCH_EPISODES = 24;

// One row per episode AniDB says exists but Shoko has no file for, each carrying the reason.
// "Missing" turns out to mean four different things and only one of them is a download:
//
//   not-aired            AniDB knows about it, it has not aired
//   not-downloaded       nothing on disk -> Sonarr can search for it
//   on-disk-unlinked     Shoko hashed the file but AniDB never matched it -> rescan or link
//   on-disk-not-hashed   the file exists but Shoko has not seen it -> needs an import scan
//   unresolved           the air date does not tie to exactly one Sonarr episode
export async function missingReport(anilistId) {
  const anime = await anilist.byId(anilistId);
  if (!anime) return { error: "not found", status: 404 };

  const shokoInfo = await shoko.infoFor(anime).catch(() => null);
  if (!shokoInfo) {
    return { error: "Shoko has no entry for this title, so Hikari cannot tell which episodes are missing", status: 409 };
  }

  const files = await shoko.fileDetail(shokoInfo.shokoId).catch(() => null);
  if (!files) return { error: "Shoko did not return an episode list", status: 502 };

  const library = await sonarr.findMatch(anime, shokoInfo).catch(() => null);
  const [catalogue, fileIndex] = await Promise.all([
    library ? sonarr.episodes(library.id).catch(() => []) : Promise.resolve([]),
    shoko.fileIndex().catch(() => ({ total: 0, unlinked: 0, byTail: new Map() }))
  ]);

  const today = new Date().toISOString().slice(0, 10);
  const rows = [];

  for (const episode of files.episodes) {
    if (episode.hasFile) continue;

    const row = {
      episode: episode.episode,
      shokoEpisodeId: episode.shokoEpisodeId,
      airDate: episode.airDate,
      state: "unresolved",
      detail: null,
      sonarr: null,
      shokoFile: null
    };

    if (!episode.airDate) {
      row.detail = "AniDB has no air date for it";
      rows.push(row);
      continue;
    }
    if (episode.airDate > today) {
      row.state = "not-aired";
      rows.push(row);
      continue;
    }

    // Air date, not episode number: AniDB numbers a split cour from 1 while Sonarr keeps
    // TVDB's numbering, so the numbers legitimately disagree.
    const sameDay = catalogue.filter(item => withinADay(item.airDate, episode.airDate));

    if (sameDay.length === 0) {
      row.detail = library ? "no Sonarr episode airs on that date" : "not in Sonarr";
      rows.push(row);
      continue;
    }

    // Same-day episodes (a double premiere) are told apart by an exactly matching title.
    const match =
      sameDay.length === 1 ? sameDay[0] : autolink.pickByTitle(episode.titles, sameDay, item => item.title);
    if (!match) {
      row.detail = `${sameDay.length} Sonarr episodes share that air date and no title matches exactly, so the match is ambiguous`;
      rows.push(row);
      continue;
    }

    row.sonarr = {
      id: match.id,
      seasonNumber: match.seasonNumber,
      episodeNumber: match.episodeNumber,
      title: match.title,
      hasFile: match.hasFile,
      monitored: match.monitored,
      size: match.size,
      relativePath: match.relativePath
    };

    if (!match.hasFile) {
      row.state = "not-downloaded";
      rows.push(row);
      continue;
    }

    const known = fileIndex.byTail.get(shoko.pathTail(match.relativePath));
    if (known && !known.linked) {
      row.state = "on-disk-unlinked";
      row.shokoFile = { fileId: known.fileId, size: known.size, path: known.path };
    } else if (known && known.linked) {
      // Shoko has the file and considers it linked, yet not to this episode. Left alone.
      row.detail = "Shoko has this file linked to a different episode";
      row.shokoFile = { fileId: known.fileId, size: known.size, path: known.path };
    } else {
      row.state = "on-disk-not-hashed";
    }
    rows.push(row);
  }

  const searchable = rows.filter(row => row.state === "not-downloaded");

  return {
    series: library ? { id: library.id, title: library.title, via: library.via } : null,
    collection: { files: fileIndex.total, unlinked: fileIndex.unlinked },
    rows,
    counts: {
      notAired: rows.filter(row => row.state === "not-aired").length,
      notDownloaded: searchable.length,
      onDiskUnlinked: rows.filter(row => row.state === "on-disk-unlinked").length,
      onDiskNotHashed: rows.filter(row => row.state === "on-disk-not-hashed").length,
      unresolved: rows.filter(row => row.state === "unresolved").length
    },
    matched: searchable.slice(0, MAX_SEARCH_EPISODES).map(row => ({
      anidbEpisode: row.episode,
      airDate: row.airDate,
      id: row.sonarr.id,
      seasonNumber: row.sonarr.seasonNumber,
      episodeNumber: row.sonarr.episodeNumber,
      title: row.sonarr.title,
      monitored: row.sonarr.monitored
    })),
    truncated: searchable.length > MAX_SEARCH_EPISODES
  };
}

app.post("/api/sonarr/missing/:anilistId", async c => {
  const anilistId = Number(c.req.param("anilistId"));
  if (!Number.isInteger(anilistId) || anilistId <= 0) {
    return c.json({ error: "anilistId must be a positive integer" }, 400);
  }

  const body = await c.req.json().catch(() => ({}));
  const plan = await missingReport(anilistId);
  if (plan.error) return c.json({ error: plan.error }, plan.status);

  // The browser never sends episode ids: it asks for a plan, shows it, then confirms. That
  // keeps "what gets downloaded" a server-side decision.
  if (body.confirm !== true) return c.json({ ...plan, planned: true, executed: false });
  if (plan.matched.length === 0) return c.json({ ...plan, executed: false, error: "nothing to search" }, 409);

  const ids = plan.matched.map(item => item.id);
  const unmonitored = plan.matched.filter(item => !item.monitored).map(item => item.id);

  const monitored = await sonarr.monitorEpisodes(unmonitored);
  const command = await sonarr.searchEpisodes(ids);

  console.log(`[hikari] sonarr search for ${ids.length} episode(s) of ${plan.series.title}: ${ids.join(",")}`);
  return c.json({ ...plan, executed: true, monitored: monitored.changed, command });
});

// Shoko repair. Both routes take the AniList id as well as the file, and re-derive the report
// server-side, so a stale tab or a hand-rolled call cannot link an arbitrary file to an
// arbitrary episode.
async function repairTarget(anilistId, fileId) {
  const report = await missingReport(anilistId);
  if (report.error) return { error: report.error, status: report.status };

  // The state matters, not just the file: missingReport also attaches shokoFile to rows it
  // deliberately left alone because Shoko has that file linked to a different episode. Without
  // this check a hand-rolled call would steal the file from that episode.
  const row = report.rows.find(
    item => item.state === "on-disk-unlinked" && item.shokoFile?.fileId === Number(fileId)
  );
  if (!row) {
    return { error: "That file is not one of this title's unmatched episodes", status: 409 };
  }
  return { row };
}

// Everything the login screen needs, and nothing else: it has to be readable while signed out.
app.get("/api/auth", c => {
  const state = auth.status();
  const session = state.enabled ? auth.verify(auth.readCookie(c.req.header("cookie"))) : null;
  return c.json({
    enabled: state.enabled,
    configured: state.configured,
    // Switched on but with no Jellyfin to ask is not signed in: nobody can be, and the login screen
    // says so rather than the app rendering over an API that refuses everything.
    signedIn: !settings.locked() && (Boolean(session) || !state.enabled),
    // The settings file could not be read, so nobody gets in until it can.
    locked: settings.locked(),
    user: session ? { name: session.name, admin: session.admin } : null
  });
});

app.post("/api/auth/login", async c => {
  const body = await c.req.json().catch(() => ({}));
  // Behind a reverse proxy the socket address is the proxy, so prefer the forwarded one for the
  // per-address throttle.
  const address = clientAddress(c);

  let result;
  try {
    result = await auth.login({ username: body.username, password: body.password, address });
  } catch (err) {
    // A brute force attempt has to be visible in the log, or the throttle is the only thing that
    // ever knows it happened. onError logs the message but neither the name tried nor the caller.
    const tried = typeof body.username === "string" ? body.username.slice(0, 64) : "";
    console.warn(`[hikari] failed login for "${tried}" from ${address}: ${err.message}`);
    throw err;
  }

  c.header("Set-Cookie", auth.cookieHeader(result.token, { secure: isHttps(c) }));
  console.log(`[hikari] ${result.user.name} signed in from ${address}`);
  return c.json({ ok: true, user: { name: result.user.name, admin: result.user.admin } });
});

app.post("/api/auth/logout", c => {
  // Clearing your own cookie needs no proof of anything. Revoking everyone's does: this route is
  // exempt from the session gate so the login screen can reach it, and unauthenticated it was a
  // one-line denial of service, since every call invalidates every session ever issued.
  if (c.req.query("everywhere") === "1") {
    if (!sessionFor(c) && !hasToken(c)) return c.json({ error: "sign in required" }, 401);
    const generation = auth.revokeAll();
    console.log(`[hikari] all sessions revoked from ${clientAddress(c)}, generation ${generation}`);
  }
  c.header("Set-Cookie", auth.clearCookieHeader({ secure: isHttps(c) }));
  return c.json({ ok: true });
});

app.get("/api/settings", c => c.json({ ...settings.describe(), configured: settings.isConfigured() }));

app.post("/api/settings", async c => {
  const body = await c.req.json().catch(() => null);
  const result = settings.update(body);

  // A newly enabled sweep should start without a restart, and a disabled one should stop.
  autolink.restart();
  // Both only start on boot when their services exist, which on a fresh install is after this save.
  guard.start();
  if (enabled.jellyseerr) mapping.refresh();
  // The save emptied the cache; fill the Discover page back in before anyone opens it.
  if (result.changed.length > 0) warm.rebuild();

  return c.json({ ok: true, ...result, ...settings.describe(), configured: settings.isConfigured() });
});

// The shared secret, minted server side. Guarded by requireToken and requireAdmin like the rest of
// /api/settings, which between them cover every case but one: with the login off *and* no token set,
// both stand aside, so an unauthenticated caller on the LAN could mint the secret and lock the owner
// out of their own instance. That gap is the only thing this refuses.
//
// Deliberately not gated on the login alone. Once a token exists, requireToken has already demanded
// it, so the caller is the owner by definition and may rotate or remove it whether the login is on or
// not. Refusing them would have been a trap: turning the login off after generating a token left the
// browser unable to save (no session to fall back on) and the token holder unable to remove it, with
// hand-editing the settings file as the only way out.
function tokenGuard(c) {
  if (!config.auth.enabled && !config.token) {
    return c.json(
      {
        error:
          "turn the login on first. Until Hikari knows who you are, anyone who can reach this port could generate a token, so there is nobody to trust with one yet"
      },
      409
    );
  }
  return null;
}

// Reachable by a Jellyfin administrator, or by a caller already holding the current token, since
// requireAdmin stands aside for the shared secret. Both are the owner; neither is a passer-by.
app.post("/api/settings/token", c => {
  const refused = tokenGuard(c);
  if (refused) return refused;

  const token = settings.generateToken();
  console.log(`[hikari] API token generated by ${sessionFor(c)?.name ?? "a token holder"} from ${clientAddress(c)}`);
  // The only time the value is ever sent to a browser. Every read after this is masked, so the
  // screen tells you to copy it now.
  return c.json({ ok: true, token, ...settings.describe(), configured: settings.isConfigured() });
});

app.delete("/api/settings/token", c => {
  const refused = tokenGuard(c);
  if (refused) return refused;

  const result = settings.clearToken();
  console.log(`[hikari] API token removed by ${sessionFor(c)?.name ?? "a token holder"} from ${clientAddress(c)}`);
  return c.json({ ok: true, ...result, ...settings.describe(), configured: settings.isConfigured() });
});

// The AI providers, their free models in the order they are tried, and which are resting. Under
// /api/settings, so the token and admin checks above cover these routes. A key in the body (one typed
// but not saved yet) is only ever sent to that provider's own fixed address.
app.get("/api/settings/ai", async c => {
  const overview = ai.overview();
  for (const provider of overview.providers) {
    if (provider.enabled && provider.models.length === 0 && !provider.refreshedAt) await ai.refreshModels(provider.provider);
  }
  return c.json(ai.overview());
});

app.post("/api/settings/ai/:provider/refresh", async c => {
  const name = c.req.param("provider");
  if (!Object.hasOwn(ai.PROVIDERS, name)) return c.json({ error: "unknown provider" }, 404);
  const body = await c.req.json().catch(() => ({}));
  const apiKey = typeof body.key === "string" && body.key.trim() ? body.key.trim() : undefined;
  await ai.refreshModels(name, { apiKey });
  return c.json(ai.overview());
});

// Probes a service with values that have not been saved yet, so the setup screen can tell you a
// key is wrong before you commit it. Nothing is stored and nothing is cached.
app.post("/api/settings/test", async c => {
  const body = await c.req.json().catch(() => ({}));
  const service = String(body.service || "");

  // AniList has one fixed address, so there is only a token to try.
  if (service === "anilist") {
    const token = String(body.key || config.anilist.token || "").trim();
    if (!token) return c.json({ ok: false, error: "paste an access token first" }, 400);
    try {
      return c.json({ ok: true, detail: `signed in as ${await anilist.accountFor(token)}` });
    } catch (err) {
      return c.json({ ok: false, error: err.message });
    }
  }

  const submitted = String(body.url || "").replace(/\/+$/, "");
  const stored = Object.hasOwn(config, service) ? (config[service] ?? {}) : {};
  const storedUrl = String(stored.url || "");

  // The stored key is only ever sent to the stored URL. Falling back to it for any submitted
  // address turned this route into a key exfiltration primitive: POST a URL you control and
  // Hikari hands over the real API key in a header, one service at a time.
  const sameTarget = !submitted || submitted === storedUrl;
  if (!sameTarget && !body.key) {
    const secret = service === "qbit" ? "password" : "key";
    return c.json({ ok: false, error: `testing a different URL needs its own ${secret}` }, 400);
  }

  const url = submitted || storedUrl;
  const key = String(body.key || (sameTarget ? stored.key : "") || "");

  const probes = {
    jellyseerr: { path: "/api/v1/status", headers: { "X-Api-Key": key }, version: b => `v${b.version}` },
    sonarr: { path: "/api/v3/system/status", headers: { "X-Api-Key": key }, version: b => `v${b.version}` },
    radarr: { path: "/api/v3/system/status", headers: { "X-Api-Key": key }, version: b => `v${b.version}` },
    jellyfin: {
      path: "/System/Info",
      headers: { Authorization: `MediaBrowser Token="${key}"` },
      version: b => `v${b.Version}`
    },
    shoko: { path: "/api/v3/Init/Status", headers: { apikey: key }, version: b => b.State || "reachable" }
  };

  // hasOwn, not a plain lookup: probes.constructor is truthy and would have sent a request to
  // `${url}undefined` on any host the caller named.
  const probe = Object.hasOwn(probes, service) ? probes[service] : null;
  if (!probe && service !== "qbit") return c.json({ error: `cannot test ${service || "an unnamed service"}` }, 400);
  if (!url) return c.json({ ok: false, error: "a URL is required" }, 400);

  // Same validation the persisted values get, so this route cannot reach somewhere a saved
  // setting could not.
  try {
    settings.coerce({ key: "url", type: "url" }, url);
  } catch (err) {
    return c.json({ ok: false, error: err.message.replace(/^url /, "") }, 400);
  }

  try {
    if (service === "qbit") {
      const user = typeof body.user === "string" ? body.user.trim() : stored.user;
      const pass = String(body.key || (sameTarget ? stored.pass : "") || "");
      return c.json({ ok: true, detail: await qbit.test({ url, user, pass }) });
    }
    const body2 = await request(service, `${url}${probe.path}`, {
      headers: { ...probe.headers, Accept: "application/json" },
      timeout: 10000
    });
    return c.json({ ok: true, detail: probe.version(body2) });
  } catch (err) {
    // The upstream body is deliberately not returned, same as everywhere else.
    return c.json({ ok: false, error: err.message });
  }
});

// Whether the Jellyfin webhook works: what is still switched off, and the last call that arrived.
app.get("/api/settings/webhook", c => c.json(webhook.status()));

// Calls the address given and reports whether it leads back here. The API token is not sent.
app.post("/api/settings/webhook/test", async c => {
  const body = await c.req.json().catch(() => ({}));
  let url;
  try {
    url = settings.coerce({ key: "the address", type: "url" }, typeof body.url === "string" ? body.url : "");
  } catch (err) {
    return c.json({ ok: false, error: err.message, ...webhook.status() }, 400);
  }
  if (!url) return c.json({ ok: false, error: "an address is required", ...webhook.status() }, 400);
  return c.json({ ...(await webhook.probe(url)), ...webhook.status() });
});

app.get("/api/autolink", c => c.json(autolink.status()));

// Manual run. Defaults to a dry run so you can see what it would link before it does.
app.post("/api/autolink", async c => {
  const body = await c.req.json().catch(() => ({}));
  const result = await autolink.sweep({ apply: body.confirm === true });
  return c.json(result);
});

// Sonarr's Connect webhook. Sonarr fires this the moment an import finishes, which is before
// Shoko has hashed the file, so this only nudges Shoko to import and marks the next sweep as
// worth running. The linking itself still waits for the grace period.
app.post("/api/hooks/sonarr", async c => {
  const body = await c.req.json().catch(() => ({}));
  const event = body.eventType || "unknown";

  if (event === "Test") return c.json({ ok: true, event, note: "webhook reachable" });
  if (!["Download", "DownloadFolderImported", "Rename", "Upgrade"].includes(event)) {
    return c.json({ ok: true, event, ignored: true });
  }

  const result = await autolink.onImport();
  console.log(`[hikari] sonarr hook: ${event} ${body.series?.title ?? ""}`.trim());
  return c.json({ ok: true, event, ...result });
});

// Jellyfin's Webhook plugin, for moving your AniList list forward as you watch. Same posture as the
// Sonarr hook: guarded by the token when one is set, and by the scrobble and allowWrites settings.
// Every outcome is a 200 with a reason, so the plugin's log shows why nothing happened rather than
// retrying a request that will never succeed.
app.post("/api/hooks/jellyfin", async c => {
  const body = await c.req.json().catch(() => ({}));
  try {
    const result = await scrobble.handle(body);
    webhook.recordCall(result);
    return c.json(result);
  } catch (err) {
    webhook.recordFailure(scrobble.parsePayload(body).event, err.message);
    throw err;
  }
});

app.post("/api/jellyfin/refresh", async c => {
  if (!enabled.jellyfin) return c.json({ error: "Jellyfin is not configured" }, 503);
  const result = await jellyfin.refreshLibrary();
  console.log("[hikari] queued a Jellyfin library scan");
  return c.json({ ok: true, ...result });
});

// Collection-wide Shoko maintenance. The per-file buttons fix one episode; these fix the class.
app.post("/api/shoko/action/:name", async c => {
  if (!enabled.shoko) return c.json({ error: "Shoko is not configured" }, 503);

  const name = c.req.param("name");
  if (!shoko.actionLabel(name)) return c.json({ error: `unknown action ${name}` }, 400);

  const result = await shoko.runAction(name);
  console.log(`[hikari] queued shoko action ${name}`);
  return c.json({ ok: true, ...result });
});

app.post("/api/shoko/rescan/:anilistId/:fileId", async c => {
  const target = await repairTarget(Number(c.req.param("anilistId")), Number(c.req.param("fileId")));
  if (target.error) return c.json({ error: target.error }, target.status);

  const result = await shoko.rescanFile(target.row.shokoFile.fileId);
  return c.json({ ok: true, episode: target.row.episode, ...result });
});

// One click per episode is fine for one show and tedious across a season. Same verified mapping
// as the single-file route, applied to every unlinked row this title has.
app.post("/api/shoko/link-all/:anilistId", async c => {
  const anilistId = Number(c.req.param("anilistId"));
  if (!Number.isInteger(anilistId) || anilistId <= 0) {
    return c.json({ error: "anilistId must be a positive integer" }, 400);
  }

  const report = await missingReport(anilistId);
  if (report.error) return c.json({ error: report.error }, report.status);

  const targets = report.rows.filter(
    row => row.state === "on-disk-unlinked" && row.shokoFile?.fileId && row.shokoEpisodeId
  );
  if (targets.length === 0) return c.json({ error: "nothing to link" }, 409);

  const linked = [];
  const failed = [];

  for (const row of targets.slice(0, 50)) {
    try {
      await shoko.linkFile(row.shokoFile.fileId, [row.shokoEpisodeId]);
      linked.push(row.episode);
    } catch (err) {
      failed.push({ episode: row.episode, error: err.message });
    }
  }

  console.log(`[hikari] linked ${linked.length} file(s) for anilist ${anilistId}: ${linked.join(",")}`);
  return c.json({ ok: failed.length === 0, linked, failed });
});

app.post("/api/shoko/link/:anilistId/:fileId", async c => {
  const target = await repairTarget(Number(c.req.param("anilistId")), Number(c.req.param("fileId")));
  if (target.error) return c.json({ error: target.error }, target.status);

  const { row } = target;
  if (!row.shokoEpisodeId) {
    return c.json({ error: "Shoko did not report an episode id to link this file to" }, 409);
  }

  const result = await shoko.linkFile(row.shokoFile.fileId, [row.shokoEpisodeId]);
  console.log(`[hikari] linked shoko file ${row.shokoFile.fileId} to episode ${row.shokoEpisodeId} (ep ${row.episode})`);
  return c.json({ ok: true, episode: row.episode, ...result });
});

// Repairs Jellyfin's watch state from AniList. A Shokofin VFS rebuild creates new item ids and
// Jellyfin keys played flags to item ids, so a rebuild silently orphans the whole history,
// which is why a season watched to episode 8 reads as 0 of 14.
//
// Only ever marks episodes played, never unmarks, and only up to the episode you name.
app.post("/api/jellyfin/played/:anilistId", async c => {
  const anilistId = Number(c.req.param("anilistId"));
  if (!Number.isInteger(anilistId) || anilistId <= 0) {
    return c.json({ error: "anilistId must be a positive integer" }, 400);
  }
  if (!enabled.jellyfin) return c.json({ error: "Jellyfin is not configured" }, 503);

  const body = await c.req.json().catch(() => ({}));
  const anime = await anilist.byId(anilistId);
  if (!anime) return c.json({ error: "not found" }, 404);

  const shokoInfo = await shoko.infoFor(anime).catch(() => null);
  const library = await sonarr.findMatch(anime, shokoInfo).catch(() => null);
  const watch = await jellyfin.progressFor(anime, library, shokoInfo).catch(() => null);

  if (!watch) return c.json({ error: "No Jellyfin item matches this title" }, 409);
  // A tvdb, path or title match can be a whole multi-season series, and marking "the first 8
  // episodes" of that is not the same thing at all.
  if (!watch.scoped) {
    return c.json(
      { error: `The Jellyfin match is by ${watch.via}, which can cover more than this entry, so this is refused` },
      409
    );
  }

  const listEntry = await anilistList.entryFor(anilistId).catch(() => null);
  const requested = body.upTo ?? listEntry?.progress ?? null;
  if (!Number.isInteger(requested) || requested <= 0) {
    return c.json({ error: "upTo must be a positive integer, or AniList must have progress to copy" }, 400);
  }

  const items = await jellyfin.episodeItems(watch.ids);
  if (items.length === 0) return c.json({ error: "Jellyfin lists no episodes for this item" }, 409);

  // By episode number where the run's numbers can be read as AniList's, by position where they
  // cannot. "The first 10 of this item" is not progress 10 when the item starts at episode 10: it
  // is the whole season, and marking it played would claim seven episodes that were never watched.
  const reach = jellyfin.runUpTo(items, requested, anime.episodes);
  const target = reach.items.filter(item => !item.played);

  const plan = {
    item: watch.name,
    via: watch.via,
    upTo: reach.upTo,
    byEpisode: reach.byEpisode,
    covers: reach.items.length,
    total: items.length,
    alreadyPlayed: reach.items.length - target.length,
    episodes: target.map(item => ({ id: item.id, season: item.season, episode: item.episode, name: item.name }))
  };

  if (body.confirm !== true) return c.json({ ...plan, planned: true, executed: false });
  if (target.length === 0) return c.json({ ...plan, executed: false, error: "nothing left to mark" }, 409);

  // Per item, because failing on episode 5 of 8 used to throw away the fact that 4 were already
  // marked and report nothing but a 502.
  const marked = [];
  const failed = [];
  for (const item of target) {
    try {
      await jellyfin.markPlayed(item.id);
      marked.push(item.episode);
    } catch (err) {
      failed.push({ episode: item.episode, error: err.message });
    }
  }

  console.log(`[hikari] marked ${marked.length} episode(s) played in Jellyfin for ${watch.name}`);
  return c.json({ ...plan, executed: true, marked: marked.length, failed });
});

app.get("/api/activity", async c => {
  // An unreachable service must not look like "nothing to show", so each section carries
  // its own error instead of collapsing to an empty array.
  const section = async (isEnabled, fn) => {
    if (!isEnabled) return { data: [], error: null, configured: false };
    try {
      return { data: await fn(), error: null, configured: true };
    } catch (err) {
      return { data: [], error: err.message, configured: true };
    }
  };

  // The Sonarr lookups only label torrents, so they run alongside rather than after, and a failure
  // in them leaves the torrents unlabelled instead of failing the page.
  const [queueSection, torrentSection, animeHashes, seriesList, tagMap] = await Promise.all([
    section(enabled.sonarr, () => sonarr.queue()),
    section(enabled.qbit, () => qbit.torrents()),
    enabled.sonarr ? sonarr.animeDownloads().catch(() => new Map()) : new Map(),
    enabled.sonarr ? sonarr.series().catch(() => []) : [],
    enabled.sonarr ? sonarr.tags().catch(() => new Map()) : new Map()
  ]);

  const queue = queueSection.data;
  // Sonarr files anime under its plain tv category, so a path/category check alone missed them.
  const seriesById = new Map(seriesList.map(item => [item.id, item]));
  const torrents = torrentSection.data.map(t => {
    const owner = seriesById.get(animeHashes.get(t.hash.toLowerCase()));
    return {
      ...t,
      isAnime: health.isAnimeTorrent(t, animeHashes, config.animeRoot),
      sonarr: owner
        ? { id: owner.id, title: owner.title, tags: owner.tagIds.map(id => tagMap.get(id)).filter(Boolean) }
        : null
    };
  });

  return c.json({
    errors: {
      queue: queueSection.error,
      torrents: torrentSection.error
    },
    queue,
    // One page of the scoped list plus totals over all of it (see activity.js).
    ...(() => {
      const paged = pageTorrents(torrents, {
        scope: c.req.query("scope") === "all" ? "all" : "anime",
        page: c.req.query("page"),
        size: c.req.query("size")
      });
      return {
        torrents: paged.items,
        torrentPage: { page: paged.page, pageSize: paged.pageSize, pages: paged.pages, total: paged.stats.total },
        torrentStats: paged.stats
      };
    })()
  });
});

// Everything asked for lately, whoever asked and wherever they did it. One call to Jellyseerr plus a
// title lookup for each, kept for half a day.
app.get("/api/requests", async c => {
  if (!enabled.jellyseerr) return c.json({ items: [], total: 0, error: null, configured: false });

  const reach = (isEnabled, fn) => (isEnabled ? fn().catch(() => undefined) : Promise.resolve(undefined));
  const [page, seriesList, movieList] = await Promise.all([
    seerr.requestPage(100).catch(err => ({ error: err.message })),
    reach(enabled.sonarr, () => sonarr.series()),
    reach(enabled.radarr, () => radarr.movies())
  ]);
  if (page.error) return c.json({ items: [], total: 0, error: page.error, configured: true });

  const seriesByTvdb = seriesList && new Map(seriesList.map(item => [item.tvdbId, item]));
  const seriesByTmdb = seriesList && new Map(seriesList.filter(item => item.tmdbId).map(item => [item.tmdbId, item]));
  const moviesByTmdb = movieList && new Map(movieList.map(item => [item.tmdbId, item]));
  const today = new Date().toISOString().slice(0, 10);

  const items = await mapLimit(page.results, 6, async request => {
    const { tmdbId = null, tvdbId = null } = request.media ?? {};
    const isTv = request.type === "tv";
    const detail = tmdbId ? await seerr.titleCard(request.type, tmdbId).catch(() => null) : null;
    const series = isTv ? seriesByTvdb && (seriesByTvdb.get(tvdbId) ?? seriesByTmdb.get(tmdbId) ?? null) : undefined;
    const movie = isTv ? undefined : moviesByTmdb && (moviesByTmdb.get(tmdbId) ?? null);
    const seasons = request.seasons || [];
    const match = mapping.reverse(request.type, tmdbId, seasons.length === 1 ? seasons[0].seasonNumber : null);
    return describe(request, {
      series,
      movie,
      detail,
      today,
      anilistId: match.anilistId,
      isAnime: match.known || detail?.anime === true || series?.seriesType === "anime",
      browserUrl: config.jellyseerr.browserUrl
    });
  });

  return c.json({ items, total: page.total, error: null, configured: true });
});

// What the cleanup tools miss, for anime only. Read-only; the two routes after it act on it.
// One unreachable service must not blank the panel (or, through the page's error boundary, the
// whole Activity view), so each source falls back to empty and says what it could not reach.
async function animeHealthInputs() {
  const errors = [];
  const from = (isEnabled, label, fn, empty) =>
    isEnabled
      ? fn().catch(err => {
          errors.push(`${label}: ${err.message}`);
          return empty;
        })
      : Promise.resolve(empty);

  const [torrents, animeHashes, series, files, rootFolders, tags] = await Promise.all([
    from(enabled.qbit, "qBittorrent", () => qbit.torrents(), []),
    from(enabled.sonarr, "Sonarr history", () => sonarr.animeDownloads(), new Map()),
    from(enabled.sonarr, "Sonarr series", () => sonarr.series(), []),
    from(enabled.shoko, "Shoko", () => shoko.fileIndex(), { unlinkedFiles: [] }),
    from(enabled.sonarr, "Sonarr root folders", () => sonarr.rootFolders(), []),
    from(enabled.sonarr, "Sonarr tags", () => sonarr.tags(), new Map())
  ]);
  return {
    inputs: { animeRoot: config.animeRoot, torrents, animeHashes, series, unlinkedFiles: files.unlinkedFiles || [], rootFolders, tags },
    errors
  };
}

app.get("/api/activity/health", async c => {
  const { inputs, errors } = await animeHealthInputs();
  const report = health.classifyAnimeHealth(inputs);
  return c.json({
    ...report,
    configured: { qbit: enabled.qbit, sonarr: enabled.sonarr, shoko: enabled.shoko },
    error: errors.length > 0 ? `Partial report, could not reach ${errors.join("; ")}` : null
  });
});

// Removes only torrent entries whose data is already gone. The hashes come from the page, so
// each is re-checked against a fresh list: one that has recovered since is left alone.
app.post("/api/activity/clear-missing", async c => {
  if (!enabled.qbit) return c.json({ error: "qBittorrent is not configured" }, 503);
  const body = await c.req.json().catch(() => ({}));
  const wanted = new Set((Array.isArray(body.hashes) ? body.hashes : []).map(h => String(h).toLowerCase()));
  if (wanted.size === 0) return c.json({ error: "no hashes given" }, 400);

  invalidate("qbit:torrents");
  let current;
  try {
    current = await qbit.torrents();
  } catch (err) {
    return c.json({ error: `qBittorrent unreachable: ${err.message}` }, 502);
  }
  // Most of the client "missing" at once is an unmounted share, not deleted data. Clearing then
  // would throw away every torrent entry that comes back the moment the storage does.
  if (health.looksLikeStorageOutage(current)) {
    return c.json({
      error: "Most torrents report missing data at once, which looks like the storage is offline rather than deleted. Nothing was cleared; check the mount, then reload."
    }, 409);
  }
  const clearable = current
    .filter(t => wanted.has(t.hash.toLowerCase()) && health.CLEARABLE_STATES.has(t.state))
    .map(t => t.hash);
  const { removed, error } = await qbit.removeEntries(clearable);
  console.log(`[hikari] cleared ${removed} torrent entr${removed === 1 ? "y" : "ies"} with missing data${error ? ` (stopped: ${error})` : ""}`);
  if (error) {
    return c.json({ error: `Cleared ${removed} of ${clearable.length} before qBittorrent failed: ${error}`, cleared: removed }, 502);
  }
  return c.json({ ok: true, cleared: removed, skipped: wanted.size - clearable.length });
});

// Sends unlinked files to AniDB. Only ids Shoko currently reports as unlinked are accepted.
// Extra copies and unwatchable files. Reads every anime series' episode list, so it is its own
// request rather than part of the health report, and the panel loads it on its own.
async function fileProblemInputs() {
  const [series, index, torrents] = await Promise.all([
    sonarr.series(),
    shoko.fileIndex(),
    enabled.qbit ? qbit.torrents().catch(() => []) : Promise.resolve([])
  ]);
  const anime = series.filter(item => item.seriesType === "anime");
  const episodesBySeries = new Map();
  for (let i = 0; i < anime.length; i += 6) {
    const batch = anime.slice(i, i + 6);
    const lists = await Promise.all(batch.map(item => sonarr.episodes(item.id).catch(() => [])));
    batch.forEach((item, at) => episodesBySeries.set(item.id, lists[at]));
  }
  // AniDB episode numbers for every Shoko series a hand link points into, for the suspicious-links check.
  const shokoFiles = [...index.byTail.values()];
  const handSeries = new Set(shokoFiles.flatMap(file => (file.links || []).filter(link => !link.verified).map(link => link.shokoSeriesId)).filter(Boolean));
  const shokoEpisodes = new Map();
  for (const id of handSeries) {
    const detail = await shoko.fileDetail(id).catch(() => null);
    if (detail) shokoEpisodes.set(id, detail.episodes);
  }
  return { series: anime, episodesBySeries, shokoFiles, torrents, wanted: config.watchLanguages, shokoEpisodes };
}

// The file problems report. A series with a pending move gets a second look from Sonarr's scan of its
// folder (Shoko's list lags a move, so files a renumbering left behind may be missing from it), and
// the date it was last re-mapped, so a second renumbering in a month says so.
async function fileProblemReport() {
  const inputs = await fileProblemInputs();
  const first = fileProblems.findFileProblems(inputs);
  const ids = [...new Set(first.misplaced.map(move => move.series.id))];
  if (ids.length === 0) return first;
  const diskFiles = new Map();
  const lastSeasonMoves = new Map();
  for (const id of ids) {
    const owner = inputs.series.find(item => item.id === id);
    const [files, moved] = await Promise.all([
      owner ? sonarr.folderFiles(id, owner.path).catch(() => []) : [],
      sonarr.lastSeasonMove(id).catch(() => null)
    ]);
    diskFiles.set(id, files);
    if (moved) lastSeasonMoves.set(id, moved);
  }
  return fileProblems.findFileProblems({ ...inputs, diskFiles, lastSeasonMoves });
}

// The same report for the routes that act on it. Everything it reads is fetched again: a minute-old
// episode list can still call a file tracked that Sonarr has since replaced.
function freshFileProblemReport() {
  for (const prefix of ["sonarr:series", "sonarr:episodes:", "shoko:files:", "qbit:torrents"]) invalidate(prefix);
  return fileProblemReport();
}

// What the fake release guard has removed recently. Read-only; the guard runs on its own timer.
app.get("/api/guard", c => c.json(guard.status()));

app.get("/api/activity/files", async c => {
  if (!enabled.sonarr || !enabled.shoko) return c.json({ error: "needs Sonarr and Shoko" }, 503);
  try {
    return c.json(await fileProblemReport());
  } catch (err) {
    return c.json({ error: `Could not check the library files (${err.message})` }, 502);
  }
});

// Deletes one extra copy, file and torrent. Re-checked against a fresh scan first: a file Sonarr
// tracks is never deleted from here, whatever the page sent.
app.post("/api/activity/files/remove-copy", async c => {
  const body = await c.req.json().catch(() => ({}));
  const fileId = Number(body.fileId);
  if (!Number.isInteger(fileId) || fileId <= 0) return c.json({ error: "fileId must be a positive integer" }, 400);
  const report = await freshFileProblemReport();
  const copy = report.extraCopies.find(item => item.fileId === fileId);
  if (!copy) return c.json({ error: "that file is no longer an extra copy, so it was left alone" }, 409);
  // findFileProblems only lists a file here when Sonarr tracks another copy of the same episode;
  // checked again because deleting the only copy is the one mistake this button must never make.
  if (!copy.kept) return c.json({ error: "Sonarr has no other file for this episode, so this is not a second copy" }, 409);
  try {
    if (copy.torrent) await qbit.removeWithData([copy.torrent.hash]);
    await shoko.deleteFile(fileId).catch(err => {
      // The torrent removal usually took the file with it, which Shoko reports as missing.
      if (!copy.torrent) throw err;
    });
    if (enabled.jellyfin) await jellyfin.refreshLibrary().catch(() => null);
    console.log(`[hikari] removed extra copy ${copy.name}${copy.torrent ? " and its torrent" : ""}`);
    return c.json({ ok: true, removed: copy.name, torrent: Boolean(copy.torrent) });
  } catch (err) {
    return c.json({ error: `Could not remove ${copy.name} (${err.message})` }, 502);
  }
});

// Re-maps renumbered files to the episodes their titles name. Every move is re-checked against a fresh
// scan, so only moves the panel is showing right now are made; files are renamed, never deleted.
app.post("/api/activity/files/remap", async c => {
  const body = await c.req.json().catch(() => ({}));
  const wanted = Array.isArray(body.moves) ? body.moves : [];
  const report = await freshFileProblemReport();
  const valid = report.misplaced.filter(move => wanted.some(item => Number(item.toEpisodeId) === move.toEpisodeId && item.path === move.path));
  if (valid.length === 0) return c.json({ error: "none of those moves are still pending" }, 409);
  const bySeries = new Map();
  for (const move of valid) bySeries.set(move.series.id, [...(bySeries.get(move.series.id) || []), { path: move.path, episodeId: move.toEpisodeId }]);
  try {
    for (const [seriesId, items] of bySeries) await sonarr.remapFiles(seriesId, items);
    if (enabled.shoko) await shoko.runAction("import-new").catch(() => null);
    if (enabled.jellyfin) await jellyfin.refreshLibrary().catch(() => null);
    return c.json({ ok: true, moved: valid.length });
  } catch (err) {
    return c.json({ error: `Sonarr could not move the files (${err.message})` }, 502);
  }
});

// Replaces a file that holds the wrong episode (re-checked first): blocklist, recycle bin, search.
app.post("/api/activity/files/replace-wrong", async c => {
  const body = await c.req.json().catch(() => ({}));
  const report = await freshFileProblemReport();
  const wrong = report.wrongEpisode.find(item => item.episodeId === Number(body.episodeId));
  if (!wrong) return c.json({ error: "that episode no longer looks wrong, so it was left alone" }, 409);
  try {
    const result = await sonarr.replaceWrongEpisode(wrong.series.id, wrong.episodeId, wrong.episodeFileId, wrong.release);
    return c.json({ ok: true, ...result });
  } catch (err) {
    return c.json({ error: `Sonarr could not replace it (${err.message})` }, 502);
  }
});

// Asks Sonarr for a better release. Sonarr only grabs one that scores higher than the file it has,
// so this depends on the release profile marking subtitle-less releases down (see docs/anime-sonarr.md).
app.post("/api/activity/files/replace", async c => {
  const body = await c.req.json().catch(() => ({}));
  const ids = (Array.isArray(body.episodeIds) ? body.episodeIds : []).map(Number).filter(id => Number.isInteger(id) && id > 0).slice(0, 50);
  if (ids.length === 0) return c.json({ error: "no episodes given" }, 400);
  try {
    return c.json({ ok: true, ...(await sonarr.searchEpisodes(ids)), searched: ids.length });
  } catch (err) {
    return c.json({ error: `Sonarr could not start the search (${err.message})` }, 502);
  }
});

// The link dialog. Reads are open like every other GET; the three writes need the token or a
// session, and every one of them is Shoko metadata only, never a file on disk.
app.get("/api/link/plan", async c => {
  if (!enabled.shoko) return c.json({ error: "Shoko is not configured" }, 503);
  const folder = (c.req.query("folder") || "").trim();
  if (!folder || folder.includes("/") || folder.includes("\\")) return c.json({ error: "folder must be one library folder name" }, 400);
  // ?season=2&shokoId=34 points one season at the series a person picked.
  const season = c.req.query("season");
  const shokoId = Number(c.req.query("shokoId"));
  const overrides = season != null && Number.isInteger(shokoId) && shokoId > 0 ? { [season]: shokoId } : {};
  try {
    return c.json(await linker.buildPlan(folder, overrides));
  } catch (err) {
    return c.json({ error: `Could not build the link plan (${err.message})` }, 502);
  }
});

app.get("/api/link/anidb", async c => {
  if (!enabled.shoko) return c.json({ error: "Shoko is not configured" }, 503);
  const query = (c.req.query("q") || "").trim().slice(0, 120);
  if (query.length < 2) return c.json({ results: [] });
  try {
    return c.json({ results: await shoko.searchAnidb(query) });
  } catch (err) {
    return c.json({ error: `Shoko could not search AniDB titles (${err.message})` }, 502);
  }
});

app.post("/api/link/series", async c => {
  if (!enabled.shoko) return c.json({ error: "Shoko is not configured" }, 503);
  const body = await c.req.json().catch(() => ({}));
  const anidbId = Number(body.anidbId);
  if (!Number.isInteger(anidbId) || anidbId <= 0) return c.json({ error: "anidbId must be a positive integer" }, 400);
  try {
    const shokoId = await shoko.createSeries(anidbId);
    // Null means Shoko accepted the request but AniDB has not answered yet; the dialog says so.
    return c.json({ ok: true, shokoId });
  } catch (err) {
    return c.json({ error: `Shoko could not add AniDB ${anidbId} (${err.message})` }, 502);
  }
});

app.post("/api/link/apply", async c => {
  if (!enabled.shoko) return c.json({ error: "Shoko is not configured" }, 503);
  const body = await c.req.json().catch(() => ({}));
  const links = Array.isArray(body.links) ? body.links.slice(0, 200) : [];
  const unlinked = new Set(((await shoko.fileIndex()).unlinkedFiles || []).map(file => file.fileId));

  const linked = [];
  const errors = [];
  for (const link of links) {
    const fileId = Number(link?.fileId);
    const episodeId = Number(link?.shokoEpisodeId);
    if (!Number.isInteger(episodeId) || episodeId <= 0) {
      errors.push({ fileId, error: "no episode chosen" });
      continue;
    }
    // Only files still unlinked: this is not a way to re-point a file AniDB already matched.
    if (!unlinked.has(fileId)) {
      errors.push({ fileId, error: "the file is no longer unlinked" });
      continue;
    }
    try {
      await shoko.linkFile(fileId, [episodeId]);
      linked.push({ fileId, shokoEpisodeId: episodeId });
    } catch (err) {
      errors.push({ fileId, error: err.message });
    }
  }

  // Shokofin only exposes a linked file after Jellyfin scans, so without this nothing changes on screen.
  let scanned = false;
  if (linked.length > 0 && enabled.jellyfin) {
    scanned = await jellyfin.refreshLibrary().then(() => true).catch(() => false);
  }
  if (linked.length > 0) console.log(`[hikari] link dialog: ${linked.length} file(s) linked by hand`);
  return c.json({ ok: errors.length === 0, linked, errors, scanned });
});

app.post("/api/link/undo", async c => {
  if (!enabled.shoko) return c.json({ error: "Shoko is not configured" }, 503);
  const body = await c.req.json().catch(() => ({}));
  const fileId = Number(body.fileId);
  if (!Number.isInteger(fileId) || fileId <= 0) return c.json({ error: "fileId must be a positive integer" }, 400);

  // Only hand links can be undone here. A match AniDB made by hash is the best link there is, and
  // removing it would hide a correct episode with no way back short of a rescan.
  const index = await shoko.fileIndex();
  const entry = [...index.byTail.values()].find(item => item.fileId === fileId);
  if (!entry || !entry.linked) return c.json({ error: "that file is not linked" }, 409);
  if (entry.links.some(link => link.verified)) {
    return c.json({ error: "AniDB matched that file itself, so it is not undone from here" }, 409);
  }
  try {
    await shoko.unlinkFile(fileId);
    if (enabled.jellyfin) await jellyfin.refreshLibrary().catch(() => null);
    return c.json({ ok: true });
  } catch (err) {
    return c.json({ error: `Shoko could not unlink the file (${err.message})` }, 502);
  }
});

app.post("/api/activity/avdump", async c => {
  if (!enabled.shoko) return c.json({ error: "Shoko is not configured" }, 503);
  const status = await shoko.avdumpStatus().catch(() => null);
  if (status && status.Installed === false) {
    return c.json({ error: "AVDump is not installed in Shoko. Install it from Shoko's settings first." }, 409);
  }
  const body = await c.req.json().catch(() => ({}));
  try {
    const unlinked = new Set(((await shoko.fileIndex()).unlinkedFiles || []).map(f => f.fileId));
    const ids = (Array.isArray(body.fileIds) ? body.fileIds : [...unlinked]).map(Number).filter(id => unlinked.has(id));
    if (ids.length === 0) return c.json({ ok: true, queued: 0, skipped: 0 });
    const result = await shoko.avdumpFiles(ids);
    console.log(`[hikari] queued ${result.queued} file(s) for AVDump`);
    return c.json({ ok: true, ...result });
  } catch (err) {
    // Only a 400 points at the AniDB key; a timeout or a 500 is Shoko itself.
    const hint = err.status === 400 ? " Check the AVDump key in Shoko's AniDB settings." : "";
    return c.json({ error: `Shoko could not queue AVDump (${err.message}).${hint}` }, 502);
  }
});

// Flat counters for a gethomepage customapi widget. Deliberately shallow and cheap:
// everything here is already cached, so Homepage polling it does not hit upstreams.
app.get("/api/homepage", async c => c.json(await homepageSnapshot()));

// Homepage polls this on a fixed interval, so the whole payload is cached for longer than
// the underlying TTLs. Otherwise a 60s poll misses the 15s Sonarr/qBittorrent caches every
// time and permanently loads all four upstreams.
function homepageSnapshot() {
  // Homepage polls this on a timer; answering stale and refreshing behind keeps the widget instant.
  return cached("hikari:homepage", 60 * 1000, async () => {
    const now = anilist.currentSeason();

    const [season, queue, torrents, requests] = await Promise.all([
      // Same shape as /api/discover's "airing" row so they share one AniList cache entry.
      anilist
        .page({ season: now.season, seasonYear: now.year, sort: ["POPULARITY_DESC"], perPage: 30 })
        .catch(() => null),
      enabled.sonarr ? sonarr.queue().catch(() => []) : [],
      enabled.qbit ? qbit.torrents().catch(() => []) : [],
      enabled.jellyseerr ? seerr.requests(25).catch(() => []) : []
    ]);

    const airing = season ? await annotate(hidden.filter(season.media)).catch(() => hidden.filter(season.media)) : [];
    const downloading = torrents.filter(torrent => torrent.active);

    return snapshotBody(now, airing, queue, downloading, requests);
  }, { staleFor: 2 * 60 * 1000 });
}

function snapshotBody(now, airing, queue, downloading, requests) {
  return {
    season: `${now.season.charAt(0)}${now.season.slice(1).toLowerCase()} ${now.year}`,
    airing: airing.length,
    inLibrary: airing.filter(item => item.library).length,
    watching: airing.filter(item => item.watch?.started && !item.watch?.finished).length,
    unwatched: airing.reduce((sum, item) => sum + (item.watch?.unplayed ?? 0), 0),
    missing: airing.reduce((sum, item) => {
      const gap = (item.watch?.aired ?? 0) - (item.watch?.onDisk ?? 0);
      return sum + (item.watch && gap > 0 ? gap : 0);
    }, 0),
    queue: queue.length,
    downloading: downloading.length,
    pendingRequests: requests.filter(request => request.status === 1).length
  };
}

// AniList's covers and banners from Hikari's own address, kept on disk and marked as never changing,
// so the browser and a CDN in front of Hikari (Cloudflare) keep them. Outside /api and outside the
// login on purpose: these are public AniList and TMDB images, and a CDN can only cache what it may
// give to everyone. images.allowed() admits exact path patterns on those two fixed hosts only.
app.on("GET", ["/img/anilist/*", "/img/tmdb/*"], async c => {
  const path = c.req.path.replace(/^\/img\/(?:anilist\/)?/, "");
  if (!images.allowed(path)) return c.text("not found", 404);
  const check = rateHit(`img:${clientAddress(c)}`, { max: Math.max(config.rateLimit * 4, 600), windowMs: 60 * 1000 });
  if (!check.allowed) {
    c.header("Retry-After", String(check.retryIn));
    return c.text("too many requests", 429);
  }
  try {
    const image = await images.get(path);
    if (!image) {
      c.header("Cache-Control", "public, max-age=300");
      return c.text("not found", 404);
    }
    c.header("Content-Type", image.type);
    c.header("Cache-Control", images.IMMUTABLE);
    return c.body(image.body);
  } catch {
    c.header("Cache-Control", "no-store");
    return c.text("the image host did not answer", 502);
  }
});

const distDir = new URL("../dist/", import.meta.url);
const hasBuild = existsSync(new URL("index.html", distDir));

if (hasBuild) {
  // Vite content-hashes these, so they are immutable. serveStatic sets no headers by default,
  // which made every navigation revalidate them.
  app.use(
    "/assets/*",
    serveStatic({
      root: "./dist",
      onFound: (_path, c) => c.header("Cache-Control", "public, max-age=31536000, immutable")
    })
  );

  // Vite copies public/ to the root of dist, so the icons and the web manifest sit beside
  // index.html rather than under /assets. Without this they fell through to the SPA fallback and
  // came back as HTML, which a favicon request cannot do anything with.
  const rootFiles = serveStatic({
    root: "./dist",
    // A week: these change names only when the artwork does, but they are not content-hashed the
    // way the bundle is, so they cannot be immutable.
    onFound: (_path, c) => c.header("Cache-Control", "public, max-age=604800")
  });
  app.use("/*", (c, next) => {
    // index.html is handled below so it keeps its no-cache, and /api is never a file.
    if (c.req.path === "/" || c.req.path.startsWith("/api/")) return next();
    return rootFiles(c, next);
  });

  app.get("*", async c => {
    if (c.req.path.startsWith("/api/")) return c.json({ error: "not found" }, 404);
    const html = await readFile(new URL("index.html", distDir), "utf8");
    c.header("Cache-Control", "no-cache");
    return c.html(html);
  });
}

function label({ season, year }) {
  return `${season.charAt(0)}${season.slice(1).toLowerCase()} ${year}`;
}

// Predicts where Jellyseerr will actually send this request. Jellyseerr only applies its
// anime overrides when TMDB carries keyword 210024, so a title TMDB has not tagged lands
// in the regular TV profile and root folder instead.
async function describeRouting(request) {
  if (!enabled.jellyseerr || !request?.matched || request.mediaType !== "tv") return null;

  const [servers, profiles, clients] = await Promise.all([
    seerr.sonarrServers(),
    enabled.sonarr ? sonarr.qualityProfiles().catch(() => ({})) : {},
    enabled.sonarr ? sonarr.downloadClients().catch(() => []) : []
  ]);

  const server = servers.find(s => s.isDefault && !s.is4k) || servers[0];
  if (!server) return null;

  const treatedAsAnime = request.animeKeyword === true;

  // Everything Hikari lists comes from AniList, so it is anime regardless of TMDB's keyword.
  // Requests always target the anime profile and root; the flag only says whether an override
  // was needed to get there.
  const profileId = server.activeAnimeProfileId;
  const rootFolder = server.activeAnimeDirectory;

  return {
    server: server.name,
    treatedAsAnime,
    overridden: !treatedAsAnime,
    animeKeyword: request.animeKeyword,
    profileId,
    profileName: profiles[profileId] ?? null,
    rootFolder,
    seriesType: server.animeSeriesType || "anime",
    // Sonarr sets the qBittorrent category per download client, not per series.
    categories: clients.map(client => ({ client: client.name, category: client.category, tags: client.tags })),
    animeTagsConfigured: (server.animeTags || []).length > 0
  };
}

// Before the snapshot, because settings decide which services exist and a snapshot restored
// under the wrong configuration would hand back answers from a service you just replaced.
const settingsFile = settings.load();
const authFile = auth.load();
const hiddenFile = hidden.load();
const mappingFile = mapping.load();

const restored = loadSnapshot();

// Persist on the way out and periodically, so a restart or crash keeps the AniList data.
let saving = false;
const flush = async () => {
  if (saving) return;
  saving = true;
  try {
    await saveSnapshot();
  } finally {
    saving = false;
  }
};
setInterval(flush, 5 * 60 * 1000).unref();

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, async () => {
    const saved = await saveSnapshot();
    console.log(`[hikari] saved ${saved} cache entries, exiting`);
    process.exit(0);
  });
}

serve({ fetch: app.fetch, port: config.port, hostname: config.host }, info => {
  console.log(`[hikari] api on http://${info.address}:${info.port}${hasBuild ? " (serving dist/)" : " (dev: run vite separately)"}`);
  for (const [name, on] of Object.entries(enabled)) {
    console.log(`[hikari]   ${on ? "on " : "off"} ${name}`);
  }
  const snapshot = cacheStats().snapshot;
  if (snapshot) console.log(`[hikari]   cache snapshot ${snapshot} (${restored} entries restored)`);
  if (hiddenFile.count > 0) console.log(`[hikari]   ${hiddenFile.count} hidden title${hiddenFile.count === 1 ? "" : "s"} (${hiddenFile.path})`);
  if (mappingFile.entries > 0) console.log(`[hikari]   anime id mapping ${mappingFile.entries} entries (${mappingFile.path})`);
  if (settingsFile.loaded) {
    console.log(`[hikari]   settings ${settingsFile.path} (${settingsFile.fields} overrides)`);
  } else if (!settings.isConfigured()) {
    console.log("[hikari]   nothing configured yet, open the app and it will walk you through setup");
  }
  if (config.auth.enabled && enabled.jellyfin) {
    console.log(`[hikari]   Jellyfin login required (key ${authFile.path})`);
  } else if (config.auth.enabled) {
    console.warn(
      "[hikari]   login is on but Jellyfin is not configured, so nobody can sign in. Remove the auth block from the settings file to open it again."
    );
  }
  const loopback = ["127.0.0.1", "::1", "localhost"].includes(config.host);
  if (!config.auth.enabled && !config.token && !loopback) {
    console.warn(
      "[hikari]   no login and no token: anyone who can reach this port can change settings and delete files. Turn on Require a Jellyfin login under Settings."
    );
  }
  autolink.start();
  guard.start();
  warm.start(buildDiscover);
  images.start();

  // Detached, and only where it is read. refresh() resolves rather than throws, and the request
  // matcher falls back to titles for as long as this has not landed, so nothing waits on it.
  if (enabled.jellyseerr) mapping.refresh();
  setInterval(() => {
    if (enabled.jellyseerr) mapping.refresh();
  }, 24 * 60 * 60 * 1000).unref();
});
