// Which screen of Settings holds which fields. Kept apart from the components so the addresses can
// be checked without a browser.

export type SettingsPage = {
  id: string;
  title: string;
  blurb: string;
  /** The server's field group, which is also the name its connection test goes by. */
  group: string;
  /** Limits the page to these fields of the group, for a group that is split over two pages. */
  only?: string[];
  /** Fields from other groups that belong here too. */
  also?: string[];
  testable?: boolean;
  required?: boolean;
  /** Which key in the health/enabled map says this one is live. */
  enabledKey?: string;
};

export type SettingsTab = { id: string; title: string; pages: SettingsPage[] };

const service = (id: string, title: string, blurb: string, extra: Partial<SettingsPage> = {}): SettingsPage => ({
  id,
  title,
  blurb,
  group: id,
  testable: true,
  enabledKey: id,
  ...extra
});

// Services are in the order a first run wants them: the required one, then the ones that add most.
export const SETTINGS_TABS: SettingsTab[] = [
  {
    id: "services",
    title: "Services",
    pages: [
      service("jellyseerr", "Jellyseerr", "The only service Hikari needs. It resolves titles and creates requests.", {
        required: true
      }),
      service("sonarr", "Sonarr", "Library badges, episode counts and the download queue."),
      service("jellyfin", "Jellyfin", "Watch progress and what to play next."),
      service("shoko", "Shoko", "True episode counts from AniDB, and which episodes are missing."),
      service("radarr", "Radarr", "Library badges for movies."),
      service("qbittorrent", "qBittorrent", "The torrent activity view.", {
        group: "qbit",
        enabledKey: "qbit",
        also: ["animeRoot"]
      })
    ]
  },
  {
    id: "anilist",
    title: "AniList",
    pages: [
      service("account", "Account", "Optional. Adds your own list status and progress.", {
        group: "anilist",
        enabledKey: "anilistList",
        only: ["anilist.token", "anilist.allowWrites"]
      }),
      {
        id: "sync",
        title: "Sync from Jellyfin",
        blurb: "Moves your list forward when you finish an episode in Jellyfin.",
        group: "anilist",
        only: ["anilist.scrobble"]
      }
    ]
  },
  {
    id: "access",
    title: "Access",
    pages: [
      {
        id: "login",
        title: "Login",
        blurb: "Require a Jellyfin username and password before Hikari will show anything.",
        group: "auth"
      },
      {
        id: "token",
        title: "API token",
        blurb: "For callers that cannot sign in: the Jellyfin and Sonarr webhooks, the Homepage widget and your own scripts.",
        group: "token"
      }
    ]
  },
  {
    id: "automation",
    title: "Automation",
    pages: [
      {
        id: "linking",
        title: "Automatic linking",
        blurb: "Keeps Shoko's episode links in step with Sonarr.",
        group: "autolink"
      },
      {
        id: "ai",
        title: "AI assistant",
        blurb:
          "Optional, free. When titles and dates score two AniDB series the same for a new season, a free model picks one or none. Only titles, dates and episode counts are sent, and only then.",
        group: "ai"
      }
    ]
  }
];

/** The page an address means, falling back to the first of its tab, then the first of all. */
export function findSettingsPage(tabId?: string, pageId?: string): { tab: SettingsTab; page: SettingsPage } {
  const tab = SETTINGS_TABS.find(item => item.id === tabId) ?? SETTINGS_TABS[0];
  return { tab, page: tab.pages.find(item => item.id === pageId) ?? tab.pages[0] };
}

export const settingsPath = (tab: SettingsTab, page: SettingsPage) => `/settings/${tab.id}/${page.id}`;

type Keyed = { key: string; group: string };

/** Whether a field is shown on a page. */
export const onPage = (page: SettingsPage, field: Keyed) =>
  page.also?.includes(field.key) || (field.group === page.group && (!page.only || page.only.includes(field.key)));
