import { For } from "solid-js";
import type { JSX } from "@solidjs/web";

/** The underlined tabs at the top of a page that has more than one screen. Each is a real address. */
export function Tabs(props: { label: string; items: { title: string; href: string; current: boolean; badge?: () => JSX.Element }[] }) {
  return (
    <nav class="tabs" aria-label={props.label}>
      <For each={props.items} keyed={item => item.href}>
        {item => (
          <a href={item().href} aria-current={item().current ? "page" : undefined}>
            {item().title}
            {item().badge?.()}
          </a>
        )}
      </For>
    </nav>
  );
}
