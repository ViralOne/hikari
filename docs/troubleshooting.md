# Troubleshooting

[Documentation index](README.md)

**`permission denied` when saving settings.** The user Hikari runs as cannot write to `/cache`. Settings
shows the exact command. It is this one, with the user your container runs as (`10001:10001` unless your
compose file has a `user:` line):

```bash
docker exec -u 0 hikari chown -R 10001:10001 /cache
docker restart hikari
```

If it comes back, compare `docker exec hikari id` with `docker exec hikari ls -ldn /cache`. The numbers have
to match.

**"Hikari is locked".** The settings file exists but cannot be read, so Hikari refuses everything: that file
may be what requires a login. `docker logs hikari` shows why. It is usually the ownership problem above, with
the same fix. If the log says the file is not valid JSON, repair it, or delete it to start setup again.

**`env file .env not found`, or `env_file.0 must be a string`.** Docker Compose is older than 2.24, or your
compose file requires a `.env` that is not there. See [Quick start](getting-started.md#quick-start).

**AniList does not update when I watch something.** Open Settings → AniList → Sync from Jellyfin: it lists what is still switched
off and says what happened to the last call from Jellyfin. If no call is shown, Jellyfin is not getting
through. [Jellyfin and AniList](jellyfin-anilist.md#6-check-that-it-works) goes through each case.

**AniList stopped working after about a year.** The access token expired. [Get a new
one](jellyfin-anilist.md#2-get-an-anilist-token) and press **Test connection**.

**qBittorrent refuses the login.** Press **Test connection** in Settings. After several wrong passwords
qBittorrent blocks the address for a while, even once the password is right. Wait, or restart qBittorrent.

**A service dot is red.** Hover it for the error. The usual cause is a URL that Hikari cannot reach
from where it runs. Inside Docker, `localhost` means the container, not your host.

**"No confident TMDB match".** TMDB has nothing close enough to the AniList title. Use the button to
open Jellyseerr and request it manually.

**A show says it is not in my library when it is.** Sonarr matching uses titles and alternate
titles. If a series folder is named after a release rather than the show, rename it in Sonarr.

**Watch progress is missing.** Check that `JELLYFIN_URL` and `JELLYFIN_API_KEY` are set, and that
`JELLYFIN_USER_ID` points at the account that actually watches things.

**Docker says the container is unhealthy but the app works.** Up to 0.4.6 the healthcheck polled
`/api/health`, which the login gates, so switching the login on made every check a `401`. Rebuild to
get the fix; the check now polls `/api/health/live`. Note that a red service dot never makes the
container unhealthy — restarting Hikari would not fix an upstream service being down.

**Requests land in the wrong folder.** Set an anime quality profile and root folder on your
Jellyseerr Sonarr server. Without them, Hikari refuses to request rather than sending the show to
your regular TV folder.

## Limitations

- Jellyseerr only knows about media it requested itself, so a season you added directly in Sonarr can
  still read as "not requested". Hikari cross-checks Sonarr and warns you before you re-download
  something you already have.
- AniList writes are off by default. With `ANILIST_ALLOW_WRITES=true` you can set the status and
  edit episode progress from the detail panel; without it that section is read-only.
