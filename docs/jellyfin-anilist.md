# Jellyfin and AniList

[Documentation index](README.md)

Finish an episode in Jellyfin, and your AniList list moves forward by itself. This page sets that up from
the start and shows how to check each part.

```
Jellyfin ──webhook──► Hikari ──► AniList
```

## 1. What has to be there first

- **Jellyfin connected in Hikari**, under Settings, with **Test connection** passing.
- **Shoko and [Shokofin](https://github.com/ShokoAnime/Shokofin)**, set up before you rely on this. Shoko
  recognises each file and Shokofin puts the series in Jellyfin with its AniDB or AniList id. Hikari only
  updates a series carrying one of those ids. One that Jellyfin matched by name or TVDB can hold several
  AniList seasons, so Hikari leaves it alone rather than guess.

One Hikari updates one AniList account. Someone else who wants their own list updated needs their own
Hikari.

## 2. Get an AniList token

1. Open [anilist.co/settings/developer](https://anilist.co/settings/developer) and choose **Create New
   Client**.
2. Give it any name, set the redirect URL to `https://anilist.co/api/v2/oauth/pin`, and save.
3. Copy the client's **ID**. You do not need its secret.
4. Open this address with your ID in it, and approve:

   ```
   https://anilist.co/api/v2/oauth/authorize?client_id=YOUR_ID&response_type=token
   ```

5. Copy the long token AniList shows you.

The token gives almost full access to your AniList account, so treat it like a password. It lasts **one
year**. When it runs out, repeat steps 4 and 5. If you already use the Ani-Sync Jellyfin plugin, the token
it holds works too.

## 3. Turn it on in Hikari

Under **Settings → AniList**:

1. Paste the token into **Access token** and press **Test connection**. It should name your account.
2. Tick **Allow writing to my list** and **Update my list as I watch in Jellyfin**.
3. Save.

If **Require a Jellyfin login** is on, also press **Generate token** under **API token** and copy it.
Jellyfin cannot sign in, so it uses this token instead. It is shown only once.

Hikari follows the Jellyfin user set under **Settings → Jellyfin → User id**. Left blank, that is the first
administrator. If you watch as someone else, put that user's id there.

## 4. Pick the address

Jellyfin has to be able to reach **Hikari**. This is not Jellyfin's own address.

| Where they run | Address to use |
| --- | --- |
| Same Docker network | `http://hikari:7997/api/hooks/jellyfin`, with your container's name |
| Same machine or home network | `http://192.168.1.10:7997/api/hooks/jellyfin`, with your server's IP |
| Hikari has its own HTTPS domain | `https://hikari.example.com/api/hooks/jellyfin` |

Use the first one that fits: it stays inside your network and keeps working when your internet does not.
Do not use `localhost`, which inside a container means that container.

In Hikari's AniList settings, choose it under **Where Jellyfin reaches Hikari**: the Docker address, the one
in your browser, or **Other** to type an IP or domain. Hikari tries the first two and says which lead back to
it. That does not prove Jellyfin is on the same network, so step 6 checks Jellyfin's side. For any other
address press **Test webhook**. Saving it there is for your own reference: what Jellyfin calls is what you
enter in the plugin next.

## 5. Set up the Jellyfin plugin

1. In Jellyfin, open **Dashboard → Plugins → Catalog**, install **Webhook**, and restart Jellyfin.
2. Open the plugin's settings and choose **Add Generic Destination**.
3. **Webhook Url**: the address from step 4.
4. **Notification Type**: tick **Playback Stop** and **User Data Saved**.
5. **Item Type**: tick **Episodes**.
6. Tick **Send All Properties**, or paste the template from Hikari's settings into the template box.
7. Add these request headers:

   | Key | Value |
   | --- | --- |
   | `Content-Type` | `application/json` |
   | `X-Hikari-Token` | the API token, if you generated one |

8. Save.

## 6. Check that it works

**In Hikari.** **Settings → AniList** lists anything still switched off and shows the last call Jellyfin
made. Mark any episode as played in Jellyfin, press **Test webhook** again, and that call should appear.
An ordinary TV episode is fine for this: it arrives and changes nothing, which proves the connection.

**From the Jellyfin container.** This tests the path Jellyfin itself uses. Leave out the token line if you
have no API token:

```bash
docker exec jellyfin curl -s -X POST http://hikari:7997/api/hooks/jellyfin \
  -H "Content-Type: application/json" \
  -H "X-Hikari-Token: YOUR_TOKEN" \
  -d '{"event":"Test"}'
```

| Answer | Meaning |
| --- | --- |
| `"scrobbling":true` | The address and token work, and both boxes are ticked |
| `"scrobbling":false` | It arrived, but one of the two AniList boxes is off |
| `unauthorized` | The API token is wrong or missing |
| `sign in required` | The login is on and no API token has been generated |
| `Forbidden` | The `Content-Type` header is missing |
| Nothing, or a connection error | Jellyfin cannot reach that address. Try another from step 4 |

**For real.** Mark an anime episode as played that is one further than your AniList list. The list should
follow within a few seconds.

## What it will and will not do

- Only a **finished** episode counts: playback that ran to the end, or one marked played in Jellyfin.
  Stopping halfway, or starting one, changes nothing.
- Only for the Jellyfin user Hikari reads progress for. A household member's viewing is ignored.
- Only a series Shokofin has tagged with an **AniList** or **AniDB** id is written. A series that
  matches by TvDB id or title alone can hold several AniList seasons, so it is refused with a reason
  rather than guessed at, exactly as the mark-played button refuses it.
- Progress is the episode's **position** in the series, capped at AniList's episode count, and it
  only ever moves **forward**. A rewatch, a duplicate webhook, or Jellyfin firing twice for the same
  episode cannot pull the list back.
- The entry becomes `CURRENT`, or `COMPLETED` when the last episode is reached; a `REPEATING` entry
  stays repeating.

Every call is answered with a 200 and a `reason` when nothing was written, so the plugin's log tells
you why. Nothing is ever downloaded or requested by this route.
