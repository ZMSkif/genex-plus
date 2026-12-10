/** Plugins this build is still making, each as a row marked Coming soon: named, not installable. */
import type { JSX } from "react";
import { PluginIcon } from "../../ui/PluginIcon.tsx";
import { PLUGINS_WORDS } from "../../words.ts";
import { Section } from "./rows.tsx";

const WORDS = PLUGINS_WORDS.comingSoon;

/** What is on the way: a name, what it will do, and a key for its `data-plugin-soon` hook. */
const COMING: ReadonlyArray<{ id: string; name: string; description: string }> = [
  { id: "meshy", name: "Meshy", description: WORDS.meshy },
];

/** The Coming soon section, its rows filtered by the page's search. */
export function ComingSoon({ matches }: { matches: (...texts: string[]) => boolean }): JSX.Element | null {
  const shown = COMING.filter((p) => matches(p.name, p.description));
  if (shown.length === 0) return null;
  return (
    <Section title={WORDS.title} hooks={{ "data-plugins-coming": "" }}>
      {shown.map((p) => (
        <div key={p.id} className="extension-row" data-plugin-soon={p.id}>
          <div className="extension-open extension-static">
            <PluginIcon name={p.name} />
            <span className="extension-copy">
              <span className="extension-name">{p.name}</span>
              <span className="extension-description">{p.description}</span>
            </span>
          </div>
          <span className="marketplace-badge">{PLUGINS_WORDS.marketplace.soon}</span>
        </div>
      ))}
    </Section>
  );
}
