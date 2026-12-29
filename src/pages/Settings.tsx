import { createMemo, createSignal, For, Loading, onSettled, Show } from "solid-js";
import {
  generateToken,
  getSettings,
  getWebhookStatus,
  removeToken,
  saveSettings,
  testService,
  testWebhook,
  type SettingField
} from "../api";
import { AiModelPicker, AiProviderChoice } from "../components/AiModels";
import { Icon } from "../components/Icon";
import { WebhookStatus } from "../components/WebhookStatus";

// Groups in the order a first run wants them: the one required service, then the ones that add
// the most, then the switches.
const GROUPS: Array<{
  id: string;
  title: string;
  blurb: string;
  testable?: boolean;
  required?: boolean;
  /** Which key in the health/enabled map says this one is live. */
  enabledKey?: string;
}> = [
  {
    id: "jellyseerr",
    title: "Jellyseerr",
    blurb: "The only service Hikari needs. It resolves titles and creates requests.",
    testable: true,
    required: true,
    enabledKey: "jellyseerr"
  },
  {
    id: "sonarr",
    title: "Sonarr",
    blurb: "Library badges, episode counts and the download queue.",
    testable: true,
    enabledKey: "sonarr"
  },
  {
    id: "jellyfin",
    title: "Jellyfin",
    blurb: "Watch progress and what to play next.",
    testable: true,
    enabledKey: "jellyfin"
  },
  {
    id: "shoko",
    title: "Shoko",
    blurb: "True episode counts from AniDB, and which episodes are missing.",
    testable: true,
    enabledKey: "shoko"
  },
  { id: "radarr", title: "Radarr", blurb: "Library badges for films.", testable: true, enabledKey: "radarr" },
  { id: "qbit", title: "qBittorrent", blurb: "The torrent activity view.", testable: true, enabledKey: "qbit" },
  {
    id: "anilist",
    title: "AniList",
    blurb: "Optional. Adds your own list status and progress.",
    testable: true,
    enabledKey: "anilistList"
  },
  {
    id: "auth",
    title: "Login",
    blurb: "Require a Jellyfin username and password before Hikari will show anything."
  },
  {
    id: "token",
    title: "API token",
    blurb:
      "One secret for the callers that cannot hold a session cookie: the Homepage widget, the Sonarr webhook, and your own scripts."
  },
  { id: "autolink", title: "Automatic linking", blurb: "Keeps Shoko's episode links in step with Sonarr." },
  {
    id: "ai",
    title: "AI assistant",
    blurb:
      "Optional, free. When titles and dates score two AniDB series the same for a new season, a free model picks one or none. Only titles, dates and episode counts are sent, and only then."
  },
  { id: "general", title: "General", blurb: "" }
];

type Draft = Record<string, string | number | boolean>;

// What to paste into the Jellyfin Webhook plugin's template box. Mirrors server/scrobble.js TEMPLATE;
// the server reads the plugin's own PascalCase names too, so "Send All Properties" also works.
const WEBHOOK_TEMPLATE = `{
  "event": "{{NotificationType}}",
  "itemType": "{{ItemType}}",
  "itemId": "{{ItemId}}",
  "seriesId": "{{SeriesId}}",
  "seriesName": "{{SeriesName}}",
  "playedToCompletion": "{{PlayedToCompletion}}",
  "played": "{{Played}}",
  "saveReason": "{{SaveReason}}",
  "userId": "{{UserId}}"
}`;
// Edited in the webhook panel, next to its Copy button, rather than among the ordinary fields.
const WEBHOOK_KEY = "jellyfin.webhookUrl";
const WEBHOOK_PATH = "/api/hooks/jellyfin";
const ANILIST_GUIDE = "https://github.com/ViralOne/hikari/blob/main/docs/jellyfin-anilist.md";
/** The field each service keeps its secret in, where it is not `key`. */
const SECRET_FIELD: Record<string, string> = { qbit: "pass", anilist: "token" };

/** A bare address gets the webhook path, since nothing else on Hikari answers Jellyfin. */
const withWebhookPath = (value: string): string => {
  const typed = value.trim();
  try {
    const url = new URL(typed);
    return url.pathname === "/" && !url.search ? `${url.origin}${WEBHOOK_PATH}` : typed;
  } catch {
    return typed;
  }
};
type TestResult = { ok: boolean; detail?: string; error?: string };

const fetchSettings = (_token: number) => getSettings();

/** Narrows the "running" placeholder out, so Show's callback gets a real result. */
const settled = (state: TestResult | "running" | undefined): TestResult | null =>
  state && state !== "running" ? state : null;

export function Settings(props: { welcome: boolean; token: number; onSaved: () => void; onExit: () => void }) {
  const [tick, setTick] = createSignal(0);
  const data = createMemo(() => fetchSettings(props.token + tick()));

  const [draft, setDraft] = createSignal<Draft>({});
  const [tests, setTests] = createSignal<Record<string, TestResult | "running">>({});
  const [busy, setBusy] = createSignal(false);
  const [outcome, setOutcome] = createSignal<{ ok: boolean; message: string } | null>(null);

  const dirty = createMemo(() => Object.keys(draft()).length > 0);

  const edit = (key: string, value: string | number | boolean) => {
    setDraft(prev => ({ ...prev, [key]: value }));
    setOutcome(null);
  };

  const current = (field: SettingField): string | number | boolean => {
    const pending = draft()[field.key];
    if (pending !== undefined) return pending;
    if (field.type === "secret") return "";
    return field.value ?? (field.type === "boolean" ? false : "");
  };

  const save = async () => {
    setBusy(true);
    try {
      const result = await saveSettings(draft());
      setDraft({});
      setOutcome({
        ok: true,
        message:
          result.changed.length === 0
            ? "Nothing had changed."
            : `Saved ${result.changed.length} setting${result.changed.length === 1 ? "" : "s"}.`
      });
      setTick(value => value + 1);
      props.onSaved();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setOutcome({
        ok: false,
        // The built-in UI cannot send the shared secret, so this is the one failure that needs
        // explaining rather than repeating. It now only happens with a token set and the login off,
        // since a signed-in session satisfies the token check.
        message:
          message === "unauthorized"
            ? "A token is set and the login is off, so this screen cannot save. Turn the login on to edit settings in the browser, or configure with environment variables."
            : message
      });
    } finally {
      setBusy(false);
    }
  };

  // Tests the values in the form, falling back to what is already stored, so it works both
  // during setup and later when you only want to check a service is still reachable.
  const test = async (group: string) => {
    setTests(prev => ({ ...prev, [group]: "running" }));
    const url = draft()[`${group}.url`];
    const key = draft()[`${group}.${SECRET_FIELD[group] ?? "key"}`];
    const user = draft()[`${group}.user`];
    try {
      const result = await testService(group, url ? String(url) : undefined, key ? String(key) : undefined, user === undefined ? undefined : String(user));
      setTests(prev => ({ ...prev, [group]: result }));
    } catch (err) {
      setTests(prev => ({
        ...prev,
        [group]: { ok: false, error: err instanceof Error ? err.message : String(err) }
      }));
    }
  };

  const [hookTick, setHookTick] = createSignal(0);
  // Reread after a save too, since that is what clears most of what it lists. Never fatal: the page
  // is still the way to fix things when this one read fails.
  const readHook = (_token: number) => getWebhookStatus().catch(() => null);
  const hookStatus = createMemo(() => readHook(tick() + hookTick()));
  const [hookTest, setHookTest] = createSignal<TestResult | "running" | null>(null);

  // Which of the addresses offered lead back here, asked once when the page opens. Missing while it is
  // still being found out.
  const [reachable, setReachable] = createSignal<Record<string, boolean>>({});
  const checkAddress = (url: string) =>
    testWebhook(url)
      .then(result => result.ok, () => false)
      .then(ok => setReachable(prev => ({ ...prev, [url]: ok })));
  onSettled(() => {
    checkAddress(`${location.origin}${WEBHOOK_PATH}`);
    getWebhookStatus().then(status => checkAddress(status.dockerUrl), () => {});
  });

  const testHook = async (url: string) => {
    setHookTest("running");
    try {
      const { ok, error } = await testWebhook(url);
      setHookTest({ ok, error });
    } catch (err) {
      setHookTest({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    setHookTick(value => value + 1);
  };

  const fieldsFor = (group: string) => data().fields.filter(field => field.group === group);

  // A managed field has its own control, so it must not also appear as an input the save button
  // would try to send. The server refuses it, which would only ever read as a bug here.
  const editableFieldsFor = (group: string) => fieldsFor(group).filter(field => !field.managed && field.key !== WEBHOOK_KEY);

  const tokenField = createMemo(() => data().fields.find(field => field.key === "token") ?? null);

  // The saved value, not the draft: generating is refused until the login is actually on, and it is
  // only on once it has been saved. A pending tick in the form is worth mentioning, not obeying.
  const loginOn = createMemo(() => Boolean(data().fields.find(field => field.key === "auth.enabled")?.value));
  const loginPending = createMemo(() => !loginOn() && draft()["auth.enabled"] === true);

  const [revealed, setRevealed] = createSignal<string | null>(null);
  const [tokenBusy, setTokenBusy] = createSignal(false);
  const [tokenNote, setTokenNote] = createSignal<{ ok: boolean; message: string } | null>(null);
  const [copied, setCopied] = createSignal(false);

  const generate = async () => {
    setTokenBusy(true);
    setTokenNote(null);
    setCopied(false);
    try {
      const result = await generateToken();
      // Held in a signal rather than refetched, because this is the only response that carries it.
      setRevealed(result.token);
      setTick(value => value + 1);
      props.onSaved();
    } catch (err) {
      // Whatever is on screen is deliberately left alone. A failed regenerate means the old token is
      // still the live one, and this is the only place it is ever shown, so clearing it here would
      // destroy a working secret the moment the network hiccuped.
      setTokenNote({ ok: false, message: err instanceof Error ? err.message : String(err) });
    } finally {
      setTokenBusy(false);
    }
  };

  const remove = async () => {
    setTokenBusy(true);
    setTokenNote(null);
    try {
      const result = await removeToken();
      setRevealed(null);
      setTokenNote({
        ok: true,
        message: result.fromEnv
          ? `Removed. ${tokenField()?.env ?? "HIKARI_TOKEN"} still sets one, so that is what applies now.`
          : "Removed. Nothing needs a token now."
      });
      setTick(value => value + 1);
      props.onSaved();
    } catch (err) {
      setTokenNote({ ok: false, message: err instanceof Error ? err.message : String(err) });
    } finally {
      setTokenBusy(false);
    }
  };

  // navigator.clipboard does not exist on a plain-http origin that is not localhost, which is
  // exactly how a LAN install is reached, so selecting the text is the fallback rather than an
  // afterthought.
  const copy = async (value: string, input?: HTMLInputElement) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
    } catch {
      input?.select();
      setCopied(false);
    }
  };

  return (
    <Loading fallback={<div class="section"><div class="skeleton" style={{ height: "420px" }} /></div>}>
      <div class={["setup", { welcome: props.welcome }]}>
        <Show when={props.welcome}>
          <div class="setup-hero">
            <div class="brand-mark large" />
            <h1 class="setup-title">Welcome to Hikari</h1>
            <p class="setup-lede">
              Point it at the services you already run. Only Jellyseerr is required. Everything else adds
              features and can be filled in later. Keys are stored on the server, never in your browser.
            </p>
          </div>
        </Show>

        <Show when={!props.welcome}>
          <div class="section-head setup-head">
            <h2 class="section-title">Settings</h2>
            <span class="section-note">
              Saved to {data().path ?? "the settings file"} · values from the environment are used when a
              field is blank
            </span>
            <button class="btn ghost tiny" onClick={() => props.onExit()}>
              Back
            </button>
          </div>
        </Show>

        {/* Said before anyone fills the form in, not after they press save and lose nothing but time. */}
        <Show when={data().storage}>
          {storage => {
            let command: HTMLInputElement | undefined;
            return (
              <div class="notice bad" role="alert">
                <strong>Settings cannot be saved yet.</strong> {storage().message}
                <Show when={storage().command}>
                  {value => (
                    <div class="token-value storage-fix">
                      <input ref={command} class="field" readonly value={value()} spellcheck={false} aria-label="Command that fixes it" onFocus={event => event.currentTarget.select()} />
                      <button class="btn tiny" onClick={() => copy(value(), command)}>
                        Copy
                      </button>
                    </div>
                  )}
                </Show>
              </div>
            );
          }}
        </Show>

        <Show when={outcome()}>
          {result => (
            <div class={["notice", result().ok ? "ok" : "bad"]} role="status" aria-live="polite">
              {result().message}
            </div>
          )}
        </Show>

        <For each={GROUPS}>
          {group => (
            <Show when={fieldsFor(group.id).length > 0}>
              <section class="setup-group">
                <div class="setup-group-head">
                  <h3 class="setup-group-title">
                    {group.title}
                    <Show when={group.required}>
                      <span class="badge pending">required</span>
                    </Show>
                    <Show when={group.enabledKey && data().enabled[group.enabledKey]}>
                      <span class="badge owned">connected</span>
                    </Show>
                  </h3>
                  <Show when={group.testable}>
                    <button class="btn tiny ghost" disabled={tests()[group.id] === "running"} onClick={() => test(group.id)}>
                      {tests()[group.id] === "running" ? "Testing…" : "Test connection"}
                    </button>
                  </Show>
                </div>

                <Show when={group.blurb}>
                  <p class="setup-blurb">{group.blurb}</p>
                </Show>

                <Show when={settled(tests()[group.id])}>
                  {result => (
                    <div class={["notice", result().ok ? "ok" : "bad"]} role="status" aria-live="polite">
                      {result().ok
                        ? `Reachable: ${result().detail}`
                        : `Could not connect: ${result().error}`}
                    </div>
                  )}
                </Show>

                <Show when={group.id === "token" && tokenField()}>
                  {field => (
                    <div class="token-panel">
                      <div class="token-state">
                        <Show
                          when={field().set}
                          fallback={<span class="token-status">No token yet</span>}
                        >
                          <span class="token-status">
                            <span class="badge owned">active</span>
                            <code>{field().preview}</code>
                          </span>
                          <span class="setup-source">
                            {field().source === "env"
                              ? `from ${field().env}`
                              : "generated here"}
                          </span>
                        </Show>
                      </div>

                      <Show when={!loginOn()}>
                        <div class="notice" role="status">
                          {loginPending()
                            ? "Save the login setting first. A token can only be generated once Hikari knows who you are."
                            : "Turn the login on above and save, then a token can be generated here. Without a login, anyone who can reach this port could generate one, so Hikari will not offer it."}
                        </div>
                      </Show>

                      <Show when={field().source === "env" && loginOn()}>
                        <p class="setup-hint">
                          {field().env} is set, so generating one here will override it until you remove it
                          again.
                        </p>
                      </Show>

                      <Show when={tokenNote()}>
                        {note => (
                          <div class={["notice", note().ok ? "ok" : "bad"]} role="status" aria-live="polite">
                            {note().message}
                          </div>
                        )}
                      </Show>

                      <Show when={revealed()}>
                        {value => {
                          let input: HTMLInputElement | undefined;
                          return (
                            <div class="token-reveal">
                              <p class="token-warn">
                                Copy this now. Hikari never shows it again — later visits see only the
                                last four characters, so if you lose it you will have to generate a new
                                one.
                              </p>
                              <div class="token-value">
                                <input
                                  ref={input}
                                  class="field"
                                  readonly
                                  value={value()}
                                  spellcheck={false}
                                  onFocus={event => event.currentTarget.select()}
                                />
                                <button class="btn tiny" onClick={() => copy(value(), input)}>
                                  {copied() ? "Copied" : "Copy"}
                                </button>
                              </div>
                              <p class="setup-hint">
                                Send it as <code>X-Hikari-Token</code> or{" "}
                                <code>Authorization: Bearer …</code>. For Homepage, put it under{" "}
                                <code>headers</code> on the widget.
                              </p>
                            </div>
                          );
                        }}
                      </Show>

                      <div class="token-actions">
                        <button
                          class="btn primary tiny"
                          disabled={tokenBusy() || !loginOn()}
                          onClick={generate}
                        >
                          <Show when={field().set} fallback={<>Generate token</>}>
                            <Icon name="refresh" size={14} />
                            Regenerate
                          </Show>
                        </button>
                        <Show when={field().source === "settings"}>
                          <button class="btn ghost tiny" disabled={tokenBusy() || !loginOn()} onClick={remove}>
                            Remove
                          </button>
                        </Show>
                      </div>

                      <Show when={field().set}>
                        <p class="setup-hint">
                          Regenerating takes effect at once, so anything still sending the old token stops
                          working until you update it.
                        </p>
                      </Show>
                    </div>
                  )}
                </Show>

                {/* Keyed by field name, not identity. Every save refetches and JSON gives back
                    brand new objects, so the default identity keying tore down and rebuilt the
                    whole form, losing focus and anything half-typed in a field you had not
                    touched. A custom key hands the callback an accessor. */}
                <For each={editableFieldsFor(group.id)} keyed={field => field.key}>
                  {field => (
                    <div class={["setup-field", { switch: field().type === "boolean" }]}>
                      <label class="setup-label" for={`set-${field().key}`}>
                        <span>{field().label}</span>
                        <Show when={field().source === "env"}>
                          <span class="setup-source" title={`Currently coming from ${field().env}`}>
                            from {field().env}
                          </span>
                        </Show>
                        <Show when={field().hint}>
                          <span class="setup-hint">{field().hint}</span>
                        </Show>
                      </label>

                      <Show
                        when={field().key !== "groq.model" && field().key !== "openrouter.model" && field().key !== "ai.providers"}
                        fallback={
                          field().key === "ai.providers" ? (
                            <AiProviderChoice
                              id={`set-${field().key}`}
                              value={String(current(field()))}
                              onChange={value => edit(field().key, value)}
                            />
                          ) : (
                            <AiModelPicker
                              id={`set-${field().key}`}
                              provider={field().key === "groq.model" ? "groq" : "openrouter"}
                              value={String(current(field()))}
                              draftKey={String(draft()[field().key.replace(".model", ".apiKey")] ?? "")}
                              keySaved={Boolean(data().fields.find(item => item.key === field().key.replace(".model", ".apiKey"))?.set)}
                              onChange={value => edit(field().key, value)}
                            />
                          )
                        }
                      >
                      <Show
                        when={field().type !== "boolean"}
                        fallback={
                          <input
                            id={`set-${field().key}`}
                            type="checkbox"
                            checked={Boolean(current(field()))}
                            onChange={event => edit(field().key, event.currentTarget.checked)}
                          />
                        }
                      >
                        <input
                          id={`set-${field().key}`}
                          class="field"
                          type={
                            field().type === "secret" ? "password" : field().type === "number" ? "number" : "text"
                          }
                          min={field().min ?? undefined}
                          max={field().max ?? undefined}
                          autocomplete="off"
                          spellcheck={false}
                          placeholder={
                            field().type === "secret"
                              ? (field().preview ?? "not set")
                              : (field().placeholder ?? "")
                          }
                          value={String(current(field()))}
                          onInput={event => edit(field().key, event.currentTarget.value)}
                        />
                      </Show>
                      </Show>
                    </div>
                  )}
                </For>

                {/* The webhook Jellyfin needs for scrobbling. Shown whenever the AniList group is, so the
                    address and template are one copy away even before the toggle is on. */}
                <Show when={group.id === "anilist"}>
                  <div class="token-panel">
                    <div class="box-title">Jellyfin webhook</div>
                    <p class="setup-hint">
                      With "Update my list as I watch" on, install Jellyfin's <strong>Webhook</strong> plugin, add a{" "}
                      <strong>Generic Destination</strong> pointed here, tick <em>Playback Stop</em> and{" "}
                      <em>User Data Saved</em>, tick <em>Episodes</em>, enable <em>Send All Properties</em> or paste the template below, and
                      add the request header <code>Content-Type: application/json</code>.{" "}
                      <a href={ANILIST_GUIDE} target="_blank" rel="noreferrer">
                        Step by step guide
                      </a>
                    </p>
                    {(() => {
                      let urlInput: HTMLInputElement | undefined;
                      let templateInput: HTMLTextAreaElement | undefined;
                      const defaultUrl = `${location.origin}${WEBHOOK_PATH}`;
                      const saved = () => String(data().fields.find(field => field.key === WEBHOOK_KEY)?.value ?? "");
                      // An emptied box stays empty while you type; copying it gives the default.
                      const shown = () => String(draft()[WEBHOOK_KEY] ?? (saved() || defaultUrl));
                      const dockerUrl = () => hookStatus()?.dockerUrl ?? "";
                      const choice = () => (shown() === defaultUrl ? "browser" : shown() === dockerUrl() ? "docker" : "other");
                      const setAddress = (value: string) => {
                        setHookTest(null);
                        // Going back to what is stored is not a change to save.
                        if (value === (saved() || defaultUrl)) {
                          setDraft(prev => {
                            const { [WEBHOOK_KEY]: _dropped, ...rest } = prev;
                            return rest;
                          });
                        } else edit(WEBHOOK_KEY, value);
                      };
                      const pickAddress = (value: string) => {
                        setAddress(value === "docker" ? dockerUrl() : value === "browser" ? defaultUrl : "");
                        if (value === "other") urlInput?.focus();
                      };
                      const verdict = (url: string, good: string) => {
                        const ok = reachable()[url];
                        return ok === undefined ? "" : ok ? ` (${good})` : " (no answer)";
                      };
                      return (
                        <>
                          <label class="setup-label" for="webhook-from">
                            Where Jellyfin reaches Hikari
                          </label>
                          <select id="webhook-from" class="field" value={choice()} onChange={event => pickAddress(event.currentTarget.value)}>
                            <Show when={dockerUrl()}>
                              <option value="docker">Same Docker network{verdict(dockerUrl(), "works, recommended")}</option>
                            </Show>
                            <option value="browser">The address in my browser{verdict(defaultUrl, "works")}</option>
                            <option value="other">Other: type an IP or domain</option>
                          </select>
                          <div class="token-value">
                            <input
                              ref={urlInput}
                              class="field"
                              value={shown()}
                              placeholder="http://192.168.1.10:7997"
                              autocomplete="off"
                              spellcheck={false}
                              onInput={event => setAddress(event.currentTarget.value)}
                              onBlur={event => {
                                const full = withWebhookPath(event.currentTarget.value);
                                if (full !== shown()) setAddress(full);
                              }}
                              aria-label="Webhook address"
                            />
                            <button class="btn tiny" disabled={!shown().trim()} onClick={() => copy(withWebhookPath(shown()), urlInput)}>
                              Copy
                            </button>
                            <button
                              class="btn tiny"
                              disabled={hookTest() === "running" || !shown().trim()}
                              onClick={() => testHook(withWebhookPath(shown()))}
                            >
                              {hookTest() === "running" ? "Testing…" : "Test webhook"}
                            </button>
                          </div>
                          <Show when={settled(hookTest() ?? undefined)}>
                            {result => (
                              <div class={["notice", result().ok ? "ok" : "bad"]} role="status" aria-live="polite">
                                {result().ok
                                  ? "This address leads to Hikari. To check Jellyfin's side, mark any episode as played there, then test again: the last call it made shows below."
                                  : `That did not work from Hikari: ${result().error}. If Jellyfin runs on another network it may still get through.`}
                              </div>
                            )}
                          </Show>
                          <Show when={hookStatus()}>{status => <WebhookStatus status={status()} />}</Show>
                          <p class="setup-hint">
                            Use the Docker one when Jellyfin is on the same Docker network as Hikari, and change{" "}
                            <code>hikari</code> if your container has another name. This only changes what is shown
                            here: paste the address into the plugin too.
                          </p>
                          <Show when={tokenField()?.set}>
                            <p class="setup-hint">
                              An API token is set, so add a request header on the destination:{" "}
                              <code>X-Hikari-Token</code> with the token from below.
                            </p>
                          </Show>
                          <div class="token-value">
                            <textarea
                              ref={templateInput}
                              class="field template"
                              readonly
                              rows={6}
                              spellcheck={false}
                              value={WEBHOOK_TEMPLATE}
                              onFocus={event => event.currentTarget.select()}
                              aria-label="Webhook template"
                            />
                            <button class="btn tiny" onClick={() => copy(WEBHOOK_TEMPLATE, templateInput as unknown as HTMLInputElement)}>
                              Copy
                            </button>
                          </div>
                          <p class="setup-hint">
                            Only episodes of a series Shokofin has tagged with an AniList or AniDB id are written, only
                            for the Jellyfin user Hikari reads progress for, and progress only ever moves forward.
                          </p>
                        </>
                      );
                    })()}
                  </div>
                </Show>
              </section>
            </Show>
          )}
        </For>

        <div class="setup-actions">
          <button class="btn primary" disabled={busy() || !dirty()} onClick={save}>
            {busy() ? "Saving…" : dirty() ? "Save settings" : "Nothing to save"}
          </button>
          <Show when={dirty()}>
            <button class="btn ghost" disabled={busy()} onClick={() => setDraft({})}>
              Discard changes
            </button>
          </Show>
          <Show when={data().configured}>
            <button class="btn ghost" onClick={() => props.onExit()}>
              <Icon name="compass" size={15} />
              Start browsing
            </button>
          </Show>
        </div>

        <p class="setup-foot">
          A secret is never sent back to the browser, so a field shows the last four characters of what
          is stored. Leave one blank to keep it. Clearing a field hands it back to the environment
          variable, if you have one set.
        </p>
      </div>
    </Loading>
  );
}
