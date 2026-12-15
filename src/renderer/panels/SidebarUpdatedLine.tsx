/**
 * "Updated to 0.2.1412" with What's new, at the foot of the sidebar after the app updated itself:
 * the terms line's shape. What's new opens the version's release page; that press or the cross
 * answers the line, and it stays away until the next version.
 */
import type { JSX } from "react";
import { browserStorage } from "../storage.ts";
import { useUpdate } from "../state/hooks.ts";
import { studio } from "../state/studio.ts";
import { updatedVersion } from "../state/update.ts";
import { Icon } from "../ui/icons.tsx";
import { releaseNotesUrl, versionAnswered } from "../updated-version.ts";
import { UPDATE_WORDS } from "../words.ts";

/** The line, or nothing once the running version has been answered. */
export function SidebarUpdatedLine(): JSX.Element | null {
  const version = useUpdate((s) => s.updatedTo);
  if (!version) return null;
  const answer = (): void => {
    versionAnswered(version, browserStorage());
    studio().update.setState((state) => updatedVersion(state, null), true);
  };
  const open = (): void => {
    void window.studio.openUrl(releaseNotesUrl(version));
    answer();
  };
  return (
    <div className="genex-terms-line" data-updated-to={version}>
      <span className="genex-terms-line-label">
        <span className="min-w-0 flex-1 truncate" title={UPDATE_WORDS.updatedTo(version)}>
          {UPDATE_WORDS.updatedTo(version)}
        </span>
      </span>
      <button type="button" className="plugin-updates-run" onClick={open} data-updated-whats-new>
        {UPDATE_WORDS.whatsNew}
      </button>
      <button
        type="button"
        className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-[7px] text-ink-3 hover:bg-control-hover hover:text-ink"
        aria-label={UPDATE_WORDS.dismiss}
        onClick={answer}
        data-updated-dismiss
      >
        <Icon name="close" size={12} />
      </button>
    </div>
  );
}
