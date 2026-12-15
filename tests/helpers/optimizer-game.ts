/** A game with a Godot project and the plugin's tools on it, as Genex hands them a call. */
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Activate, PluginContext, PluginHost } from "../../src/plugin-sdk/index.d.ts";
import { activate as fromSource } from "../../src/plugins/asset-optimizer/backend.ts";
import { tmpDir } from "./tmp.ts";

/** What one model became, as the tests read it. */
export interface Row {
  file: string;
  result: string | null;
  use: string;
  before: Record<string, number>;
  after: Record<string, number>;
  overBudget: Array<{ what: string }>;
  notes: string[];
  check: {
    passed: boolean;
    problems?: string[];
    kept: string[];
    shape: { error: number; limit: number };
    motion: { move: number; shapes: number; limit: number } | null;
  };
  validator: { before: { errors: number }; after: { errors: number } };
}

/** An answer of either tool. */
export interface Answer {
  profile: string | null;
  // biome-ignore lint/suspicious/noExplicitAny: an analysis is read field by field, whatever its tool answers
  models: any[];
  refused: Array<{ file: string; refused: string; why: string }>;
  advice: string[];
  notes: string[];
  next?: Record<string, string>;
}

/** A game folder holding a Godot project with `files`, and a call into the plugin. */
export async function optimizerGame(files: Record<string, Uint8Array>, activate: Activate = fromSource) {
  const directory = await tmpDir("optimizer-game");
  const write = async (name: string, bytes: Uint8Array | string) => {
    await mkdir(path.dirname(path.join(directory, name)), { recursive: true });
    await writeFile(path.join(directory, name), bytes);
  };
  await write("project.godot", "config_version=5\n");
  for (const [name, bytes] of Object.entries(files)) await write(name, bytes);
  const kept = new Map<string, unknown>();
  const host = async (service: string, args: { id: string; value?: unknown }) => {
    if (service === "jobs.write") return kept.set(args.id, structuredClone(args.value)) && true;
    if (service === "jobs.read") return kept.get(args.id) ?? null;
    throw new Error(`no ${service} here`);
  };
  const plugin = await activate({ host: host as PluginHost } as never);
  const contextOf = (signal = new AbortController().signal) =>
    ({ directory, host, signal, project: { id: "game" } }) as unknown as PluginContext;
  return {
    directory,
    write,
    path: (name: string) => path.join(directory, name),
    read: (name: string) => readFile(path.join(directory, name)),
    digest: async (name: string) =>
      createHash("sha256")
        .update(await readFile(path.join(directory, name)))
        .digest("hex"),
    tool: (name: string, args: Record<string, unknown>, signal?: AbortSignal) =>
      plugin.tool?.(name, args as never, contextOf(signal)) as Promise<Answer>,
    action: (name: string, args: Record<string, unknown>) =>
      // biome-ignore lint/suspicious/noExplicitAny: the page's answer is read field by field
      plugin.action?.(name, args as never, contextOf()) as Promise<any>,
  };
}
