import { For, Show } from "solid-js";
import type { WebhookCall, WebhookStatus as Status } from "../api";

// Why a call changed nothing, in words. The keys are the reasons server/scrobble.js answers with.
const REASONS: Record<string, string> = {
  "not-a-finished-episode": "it was not a finished episode, so there was nothing to update",
  "scrobbling-off": "\"Update my list as I watch in Jellyfin\" is off",
  "anilist-writes-off": "\"Allow writing to my list\" is off",
  "anilist-token-missing": "there is no AniList access token",
  "jellyfin-not-configured": "Jellyfin is not set up in Hikari",
  "no-series-or-item-id": "it named no episode. Enable Send All Properties, or paste the template below",
  "no-jellyfin-user": "it did not say who was watching. Enable Send All Properties, or paste the template below",
  "another-jellyfin-user": "it was a different Jellyfin user from the one Hikari follows",
  "series-not-in-jellyfin-index": "Hikari could not find that series in Jellyfin",
  "series-not-scoped-to-one-entry": "Shokofin has not tagged that series with an AniList or AniDB id",
  "anidb-id-has-no-anilist-entry": "that AniDB series has no AniList entry Hikari could find",
  "anilist-id-unknown": "AniList does not know that series' id",
  "episode-not-in-series-run": "that episode is not a numbered episode of the series",
  "already-at-or-past": "your list was already at that episode or later"
};

const PROBLEMS: Record<string, string> = {
  "anilist-token-missing": "Add your AniList access token above and save.",
  "anilist-writes-off": "Tick \"Allow writing to my list\" and save.",
  "scrobbling-off": "Tick \"Update my list as I watch in Jellyfin\" and save.",
  "jellyfin-not-configured": "Set up Jellyfin above and save.",
  "login-without-token": "The login is on and Jellyfin cannot sign in, so generate an API token below and add it to the plugin."
};

const REFUSALS: Record<string, string> = {
  "no-token": "it carried no API token. Add the X-Hikari-Token header in the plugin",
  "wrong-token": "its API token was wrong. Generate a new one below and paste it into the plugin",
  "login-without-token": "the login is on and no API token exists yet. Generate one below",
  "content-type": "it was not sent as JSON. Add the header Content-Type: application/json in the plugin"
};

const when = (at: number) => new Date(at).toLocaleString();

const describe = (call: WebhookCall) => {
  if (call.outcome === "updated") return `${call.title ?? "A series"} is now at episode ${call.progress} on AniList.`;
  if (call.outcome === "test") return "A test arrived.";
  if (call.outcome === "failed") return `It arrived, but the update failed: ${call.reason}.`;
  return `It arrived and changed nothing: ${REASONS[call.reason ?? ""] ?? call.reason ?? "no reason given"}.`;
};

/** What still blocks an update, and the last call Hikari received. */
export function WebhookStatus(props: { status: Status }) {
  return (
    <>
      <Show when={props.status.problems.length > 0}>
        <div class="notice warn">
          Before your list can update:
          <ul class="setup-list">
            <For each={props.status.problems}>{problem => <li>{PROBLEMS[problem] ?? problem}</li>}</For>
          </ul>
        </div>
      </Show>
      <Show when={props.status.lastRefused}>
        {refused => (
          <div class="notice bad">
            A call was turned away on {when(refused().at)}: {REFUSALS[refused().reason] ?? refused().reason}.
          </div>
        )}
      </Show>
      <Show
        when={props.status.lastCall}
        fallback={<p class="setup-hint">No call from Jellyfin since Hikari started. Mark any episode as played there to send one.</p>}
      >
        {call => (
          <p class="setup-hint">
            Last call, {when(call().at)}: {describe(call())}
          </p>
        )}
      </Show>
    </>
  );
}
