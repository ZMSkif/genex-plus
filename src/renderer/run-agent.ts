/**
 * One agent of a run in a line: the model it runs on, how full its context is and how many times
 * it was compacted (`RunSummary.agents`). What is not known is left out, never shown as nothing.
 */
import { EngineId } from "../shared/providers.ts";
import type { RunAgent, RunSummary } from "../shared/run-summary.ts";
import { modelNameOfId } from "./model-lineup.ts";
import { RUN_AGENT_WORDS as WORDS } from "./words.ts";

/** The engines that report each compaction: for any other, none on record is not none. */
const REPORTS_COMPACTIONS: ReadonlySet<string | null> = new Set([
  EngineId.ClaudeCode,
  EngineId.Codex,
  EngineId.Grok,
  EngineId.Ollama,
]);

/** How full the agent's context is, in whole percent; null while unknown. */
function contextPercent({ promptTokens, contextWindow }: RunAgent): number | null {
  if (promptTokens === null || !contextWindow) return null;
  return Math.min(100, Math.round((promptTokens / contextWindow) * 100));
}

/** "Opus 5.5 · context 43% · compactions: 2", or null for an agent nothing is known of. */
export function agentLine(agent: RunAgent): string | null {
  const percent = contextPercent(agent);
  const counted = agent.compactions > 0 || REPORTS_COMPACTIONS.has(agent.engine);
  const parts = [
    agent.model ? modelNameOfId(agent.engine ?? "", agent.model) : null,
    percent === null ? null : WORDS.context(percent),
    counted ? WORDS.compactions(agent.compactions) : null,
  ];
  return parts.filter(Boolean).join(" · ") || null;
}

/** The newest agent among `ids` (a part's workers, or the lead) that reported its context. */
export function agentOf(summary: RunSummary | null, ids: readonly string[]): RunAgent | undefined {
  return summary?.agents?.filter((agent) => ids.includes(agent.id)).at(-1);
}
