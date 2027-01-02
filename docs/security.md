# Security

[Documentation index](README.md)

Hikari has no user accounts of its own. It is built to sit on a trusted network alongside the services it talks
to, like the rest of a typical self-hosted stack.

What is already in place:

- Every response carries `Content-Security-Policy` (`default-src 'self'`, no framing, no inline
  scripts, images only from AniList and the app's own bundle), `X-Content-Type-Options: nosniff`,
  `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, `Cross-Origin-Opener-Policy: same-origin`
  and a `Permissions-Policy` denying camera, microphone and geolocation.
- The API is rate limited per address, 600 requests a minute by default (`RATE_LIMIT_PER_MINUTE`),
  and request bodies over 64 KB are refused as they arrive, not on their declared length.
- `X-Forwarded-For` is only believed when `TRUST_PROXY=true`, and then only its rightmost entry,
  which is the address your proxy actually spoke to. The values to the left of it come from the
  caller, so trusting them would let anyone invent a fresh identity per request.
- Cross-origin requests to the API are rejected, so a random page you visit cannot make Hikari
  create requests on your behalf. This is a browser protection, not authentication: `curl` and
  anything else on the network are unaffected by it, which is what the token and the login are for.
- Error responses never include the body returned by an upstream service, which would otherwise
  expose internal paths and versions.
- Your API keys stay on the server. A saved secret is never sent back to the browser. The settings
  screen shows only its last four characters, and the settings file is written at mode 600.
- Only the fields Hikari knows about can be set, and every value is validated before it can reach an
  outbound request.

With neither a login nor a token, anyone who can reach the port can change settings and delete files.
Hikari logs a warning at startup when that is the case. To stay reachable on your network, turn on
[the login](#requiring-a-login).

If the port is reachable from anywhere untrusted, do both of these:

```ini
HIKARI_TOKEN=some-long-random-string
HOST=127.0.0.1
```

`HOST=127.0.0.1` stops it listening on the network at all, which is the right setting if you reach it
through a reverse proxy on the same machine.

Sonarr's webhook cannot send custom headers, so `/api/hooks/*` also accepts the token as
`?token=...`. Those are the only routes that do, because a token in a URL ends up in access logs.
Jellyfin's Webhook plugin can send headers, so for `/api/hooks/jellyfin` use `X-Hikari-Token` on the
destination instead. That hook's worst case, if the token leaked, is a wrong AniList progress number
on a series you own: it writes nothing anywhere else.

**Settings write access is worth guarding.** Anyone who can save settings can point a service URL
at a host they control, and Hikari would then send that service's stored key there on its next
poll, without ever reading the key back. Two things limit that: changing a URL is refused unless
the matching key is supplied in the same save, and `GET /api/settings` requires the token when one
is set, because it describes every service address and the last four characters of every key.

`HIKARI_TOKEN` makes the state-changing endpoints require `Authorization: Bearer <token>`, or
`X-Hikari-Token: <token>` if that is easier to configure. A signed-in session satisfies the same
check, so the two are alternatives rather than a pair: the token exists for the callers that cannot
hold a cookie.

**With the login off, a token turns the browser into a read-only client.** There is no session for it
to fall back on, so the settings screen can no longer save and configuration has to come from
environment variables. Either turn the login on, or leave the token unset and put authentication in
your reverse proxy.

### Generating a token

Once the login is on, **Settings → Access → API token → Generate** mints one. It is 32 random bytes,
base64url, stored in the settings file at mode 600 like every other secret.

The value is shown **once**, at the moment it is generated. The settings screen never shows it again;
later visits see only its last four characters, the same as any other saved secret. If you lose it,
generate a new one. Note what this is and is not: the token is stored in plaintext in the settings
file, because it has to be compared against what callers send, so a copy of that file or of the
`/cache` volume is a copy of the token. "Not shown again" is about the browser, not about the disk.

- **Regenerate** replaces it immediately. Anything still sending the old value starts getting `401`,
  so update Homepage and any scripts in the same sitting.
- **Remove** deletes the override and hands the field back to `HIKARI_TOKEN`, which may still supply
  one. The screen says which of the two you end up with.
- Minting or removing one takes a **Jellyfin administrator** session, or a caller already holding the
  current token, since a script with the secret is automation you set up rather than a stranger.
- It is refused with `409` in exactly one case: the login is off **and** no token is set yet. That is
  the only state where nothing else is standing in the way — `/api/settings` is open to anyone who can
  reach the port — so without the refusal a stranger on your LAN could mint the secret and lock you
  out of your own instance. Once a token exists, holding it is proof enough to rotate or remove it
  whether the login is on or not, which is what stops turning the login off from becoming a trap.
- `POST /api/settings` refuses the `token` field, so the only way to set it is the dedicated route.
  You cannot choose the value; a generated one is uniformly random, which a chosen one rarely is.

## Images and a CDN in front

AniList covers and banners are served from Hikari at `/img/anilist/...`, outside the login, with
`Cache-Control: public, max-age=31536000, immutable`. They are public AniList images, and a CDN can only
cache what it may hand to everyone. The route fetches nothing but AniList's anime cover and banner paths on
`s4.anilist.co`, so it cannot be used to reach anything else. Everything under `/api` stays `no-store`
and behind the login.

Behind Cloudflare, covers are cached at the edge as long as no rule bypasses the cache for them. If you
have a "bypass cache" or "cache everything" rule for the Hikari hostname, add one above it:

- **When:** URI path starts with `/img/`
- **Then:** Eligible for cache, Edge TTL "Use cache-control header if present", Browser TTL "Respect origin"

Never make `/api/` eligible for cache: those responses are personal.

## Requiring a login

Set `AUTH=true`, or tick **Require a Jellyfin login** under Settings → Access → Login, and Hikari asks for a
username and password before it shows anything. Jellyfin checks the password over
`/Users/AuthenticateByName`; Hikari only ever learns whether the answer was yes, and stores no
password of its own.

The session is a signed token in an `HttpOnly`, `SameSite=Lax` cookie, so page JavaScript cannot
read it and a link from Homepage still works. The signing key is generated on first run and kept at
`/cache/hikari-auth.json`, at mode 600. Because it is kept rather than regenerated, sessions survive
a restart; if that path is not writable Hikari still starts, but every restart signs everyone out.

| Setting | Default | What it does |
| --- | --- | --- |
| `AUTH` | `false` | Require a login |
| `AUTH_SESSION_DAYS` | 30 | How long a session lasts |
| `AUTH_ADMINS_ONLY` | `false` | Refuse non-administrator Jellyfin accounts |
| `AUTH_USERS` | empty | Comma-separated allowlist. Blank allows any Jellyfin account |

Details worth knowing:

- Failed logins are throttled to **five a minute**, counted per username and per address. Exhausting
  the address window also starts a lockout of a minute, and every further burst from that address
  doubles it up to an hour, so a patient script is slowed to a crawl. The escalation decays once a
  full penalty has passed quietly.
- The lockout deliberately applies to the address only, never to the username. Otherwise anyone
  could keep you out of your own instance just by naming you repeatedly. Spraying one account from
  many addresses is still capped at five attempts a minute.
- A wrong password and an unknown user give the same message, so the form cannot be used to discover
  who has an account.
- **Changing the settings requires a Jellyfin administrator account** once the login is on. The
  settings hold every service address, and whoever can edit them can point Jellyfin itself somewhere
  else and collect the next person's password. Everything else is open to any account that gets in.
- Sessions cannot be revoked individually, because there is nothing stored to revoke. **Sign out
  everywhere**, in the Services panel, bumps a generation counter that invalidates every token
  issued before it. It needs a valid session or the token, since otherwise it would be a one-line
  way for anyone to keep the household signed out.
- A token still works while the login is on, so scripts and the Homepage widget keep running without
  a cookie, and a signed-in session works wherever the token does. That means turning the token on no
  longer costs you the browser: you can have both. The Sonarr webhook is exempt from the login **only
  when a token is set**, because Sonarr cannot hold a cookie. With no token, the login covers it too.
- Turning this on with no reachable Jellyfin locks Hikari rather than leaving it open: every request
  answers `503` and the login screen tells you how to undo it. A control that fails open is worse
  than one that locks you out, because nothing tells you the door is ajar.
- **Locked out?** Delete or edit `auth` in `/cache/hikari-settings.json` and restart. A saved setting
  overrides the environment, so `AUTH=false` in `.env` wins nothing: the override has to go. This is
  also why you cannot turn the login off from the Settings screen once you cannot sign in, since
  `/api/settings` is behind the login as well.

This is a lock on the front door, not a hardened perimeter. It stops the household and anything
sweeping your LAN from browsing your library; it is not a reason to put the port on the internet.

## Reaching it from outside

Do not forward port 7997 on your router. That is plain HTTP, so your Jellyfin password and session cookie
cross the internet readable, and everyone who scans the port finds the app. A domain name pointing at your
home does not change that. Pick one of these instead, and remove the port forward.

**A private network (simplest).** Install [Tailscale](https://tailscale.com) or WireGuard on the server and on
your phone or laptop, then open `http://<server's Tailscale address>:7997`. Nothing is exposed and no domain
is needed. Best when only you, or a few people you can set up, use it.

**An HTTPS reverse proxy.** Use this when it needs a normal address in any browser. Caddy gets the
certificate by itself:

```
hikari.example.com {
    reverse_proxy hikari:7997
}
```

Then:

1. Forward only ports 80 and 443, to the proxy.
2. Turn on **Require a Jellyfin login** before the domain goes live.
3. Set `TRUST_PROXY=true`, so login limits count real visitors and the session cookie is marked `Secure`.
4. Stop publishing Hikari's port, so the proxy is the only way in: remove `ports:` when both share a Docker
   network, or use `127.0.0.1:7997:7997` when the proxy runs on the machine itself. With `TRUST_PROXY` on,
   anyone who can still reach the port directly can fake their address.

A tunnel such as Cloudflare Tunnel does the same job without opening any port. The rest of the list still
applies.

Jellyfin's webhook does not need any of this. When both run at home, give the plugin [the internal
address](jellyfin-anilist.md#4-pick-the-address).

## Where your AniList token comes from

You create one yourself: see [Get an AniList token](jellyfin-anilist.md#2-get-an-anilist-token). If you
already run the Ani-Sync Jellyfin plugin, the token it holds works too. AniList issues a single scope, so that token can write as well as
read, which is why `ANILIST_ALLOW_WRITES` defaults to `false`.
