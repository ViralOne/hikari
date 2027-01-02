import { createEffect, createSignal, onSettled, Show } from "solid-js";
import type { AnimeDetail } from "../../api";
import { formatLabel, seasonLabel, statusLabel } from "../../format";
import { local } from "../../img";

/** Artwork, titles, and the facts that need no integration to be true. */
export function WindowHeader(props: { anime: AnimeDetail }) {
  return (
    <header
      class="win-hero"
      style={{ "background-image": `url("${local(props.anime.banner || props.anime.cover)}")` }}
    >
      <h2>{props.anime.title.display}</h2>
      <Show when={props.anime.title.romaji && props.anime.title.romaji !== props.anime.title.display}>
        <div class="win-alt">{props.anime.title.romaji}</div>
      </Show>
      <div class="win-meta">
        <span>{props.anime.season || props.anime.seasonYear ? seasonLabel(props.anime.season, props.anime.seasonYear) : statusLabel(props.anime.status)}</span>
        <span>{formatLabel(props.anime.format)}</span>
        <Show when={props.anime.studio}>{studio => <span>{studio()}</span>}</Show>
        <Show when={props.anime.genres.length > 0}><span>{props.anime.genres.slice(0, 4).join(", ")}</span></Show>
        <Show when={props.anime.score}>{score => <span>{score()}% on AniList</span>}</Show>
      </div>
      <Show when={props.anime.synopsis}>{synopsis => <Synopsis text={synopsis()} />}</Show>
    </header>
  );
}

/** Two lines, and "more" only when there is more. */
function Synopsis(props: { text: string }) {
  const [open, setOpen] = createSignal(false);
  const [clipped, setClipped] = createSignal(false);
  let paragraph: HTMLParagraphElement | undefined;

  const measure = () => {
    if (paragraph && !open()) setClipped(paragraph.scrollHeight > paragraph.clientHeight + 2);
  };
  onSettled(() => {
    measure();
    const observer = new ResizeObserver(measure);
    if (paragraph) observer.observe(paragraph);
    return () => observer.disconnect();
  });
  // The window is reused when you switch season, so a description opened on one must not stay open.
  createEffect(
    () => props.text,
    () => {
      setOpen(false);
      queueMicrotask(measure);
    }
  );

  return (
    <div class={["win-synopsis", { open: open() }]}>
      <p ref={element => (paragraph = element)}>{props.text}</p>
      <Show when={clipped() || open()}>
        <button
          onClick={() => setOpen(value => !value)}
          aria-expanded={open() ? "true" : "false"}
          aria-label={open() ? "Shorten description" : "Read full description"}
        >
          {open() ? "less" : "more"}
        </button>
      </Show>
    </div>
  );
}
