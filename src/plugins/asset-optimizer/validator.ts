/**
 * The Khronos glTF validator's word on a file: its counts, and its errors and warnings grouped by
 * code. The files a model names are read by this plugin's own rules, so the validator opens nothing.
 */
import { validateBytes, type ValidatorMessage } from "gltf-validator";
import { isGlbFile, readNamed } from "./model-files.ts";
import { MAX_MODEL_BYTES } from "./gltf-file.ts";

const Severity = { Error: 0, Warning: 1 } as const;
/**
 * The validator stops looking once it has listed this many issues, and a large model can have a
 * harmless one by the ten thousand. It is then asked again without the kinds it has told of, so a
 * fault behind them is still found.
 */
const MAX_ISSUES = 2000;
const MAX_PASSES = 6;
/** How many kinds of issues an answer shows. */
const MAX_KINDS = 12;
/** Remarks, not faults, that a large file has by the thousand: they would crowd the faults out of the list. */
const NOT_SAID = ["UNUSED_OBJECT", "UNUSED_MESH_TANGENT", "UNUSED_MESH_WEIGHTS"] as const;

/** One kind of issue: its code, how often it was found, and the first place. */
export interface IssueKind {
  code: string;
  times: number;
  /** There are more than were counted. */
  orMore?: true;
  first: string;
  where?: string;
}

/** What the validator found; `cut` when it did not look at the whole file even so. */
export interface Validity {
  errors: number;
  warnings: number;
  errorKinds: IssueKind[];
  warningKinds: IssueKind[];
  cut?: true;
}

type KindsBySeverity = Map<number, Map<string, IssueKind>>;

/** One pass's issues added to the kinds; answers the codes it found. */
function count(messages: readonly ValidatorMessage[], isCut: boolean, kinds: KindsBySeverity): string[] {
  const found = new Set<string>();
  for (const { code, message, pointer, severity } of messages) {
    found.add(code);
    const byCode = kinds.get(severity) ?? new Map<string, IssueKind>();
    kinds.set(severity, byCode);
    const known = byCode.get(code);
    if (known) known.times += 1;
    else
      byCode.set(code, {
        code,
        times: 1,
        ...(isCut ? { orMore: true } : {}),
        first: message,
        ...(pointer ? { where: pointer } : {}),
      });
  }
  return [...found];
}

/** The kinds of one severity, the most frequent first. */
const kindsOf = (kinds: KindsBySeverity, severity: number): IssueKind[] =>
  [...(kinds.get(severity)?.values() ?? [])].sort((a, b) => b.times - a.times);

const timesIn = (kinds: readonly IssueKind[]) => kinds.reduce((sum, { times }) => sum + times, 0);

/** Validate a model's bytes; addresses in it count from where `file` is. */
export async function validate(project: string, file: string, bytes: Uint8Array): Promise<Validity> {
  const told: string[] = [...NOT_SAID];
  const kinds: KindsBySeverity = new Map();
  let isCut = true;
  for (let pass = 0; isCut && pass < MAX_PASSES; pass++) {
    const { issues } = await validateBytes(bytes, {
      uri: file,
      format: isGlbFile(file) ? "glb" : "gltf",
      maxIssues: MAX_ISSUES,
      writeTimestamp: false,
      ignoredIssues: told,
      externalResourceFunction: (uri) => readNamed(project, file, uri, MAX_MODEL_BYTES),
    });
    isCut = issues.truncated;
    told.push(...count(issues.messages, isCut, kinds));
  }
  const [errorKinds, warningKinds] = [kindsOf(kinds, Severity.Error), kindsOf(kinds, Severity.Warning)];
  return {
    errors: timesIn(errorKinds),
    warnings: timesIn(warningKinds),
    errorKinds,
    warningKinds,
    ...(isCut ? { cut: true as const } : {}),
  };
}

/** The validator's word cut to what an answer shows: kinds only where there are any. */
export type ShownValidity = Omit<Validity, "errorKinds" | "warningKinds"> & Partial<Validity>;

export const shownValidity = ({ errorKinds, warningKinds, ...counts }: Validity): ShownValidity => ({
  ...counts,
  ...(errorKinds.length ? { errorKinds: errorKinds.slice(0, MAX_KINDS) } : {}),
  ...(warningKinds.length ? { warningKinds: warningKinds.slice(0, MAX_KINDS) } : {}),
});
