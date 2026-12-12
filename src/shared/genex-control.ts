/**
 * Genex control: a local channel through which the person's own tools (Claude Code in a terminal)
 * read the chats and builds and write in a chat as the person would. Off unless Settings turns it
 * on. Every value here is a wire value: the client (`scripts/genex-control.mjs`) speaks the other
 * end, so never rename one.
 */

/** The protocol version the address file and every response carry. */
export const GENEX_CONTROL_VERSION = 1;

/** The address file's name in the app's data folder: where the channel listens and its key. */
export const GENEX_CONTROL_FILE = "genex-control.json";

/** The largest request line the channel reads. */
export const GENEX_CONTROL_MAX_REQUEST_BYTES = 64 * 1024;

/** The longest message the channel sends into a chat. */
export const GENEX_CONTROL_MAX_TEXT = 16 * 1024;

/** The most chat lines one `read` returns. */
export const GENEX_CONTROL_MAX_LINES = 200;

/** What a request asks for. */
export const GenexControlOp = {
  /** The chats, newest first, and the builds Genex knows of. */
  Status: "status",
  /** A chat's latest lines: the person's messages and the lead's words. */
  Read: "read",
  /** Write in a chat as the person. */
  Send: "send",
  /** Stop what a chat is doing, as its Stop button does. */
  Stop: "stop",
  /** A chat's newest build: its workers and what each is doing. */
  Workers: "workers",
} as const;
export type GenexControlOp = (typeof GenexControlOp)[keyof typeof GenexControlOp];

/** Why a request was refused: a response's `error.code`. */
export const GenexControlError = {
  /** The request did not carry this launch's key. */
  Unauthorized: "unauthorized",
  /** Not one line of JSON in the request's shape, or too long. */
  InvalidRequest: "invalid-request",
  /** No chat by that id. */
  NoChat: "no-chat",
  /** The operation ran and failed. */
  Failed: "failed",
} as const;
export type GenexControlError = (typeof GenexControlError)[keyof typeof GenexControlError];

/** What the address file holds. */
export interface GenexControlAddress {
  version: number;
  /** The named pipe (Windows) or socket path the channel listens on. */
  pipe: string;
  /** This launch's key: a request without it is refused. */
  token: string;
  pid: number;
}

/** One line of a chat, as `read` returns it. */
export interface GenexControlLine {
  at: string;
  /** who said it: the person, or the chat's lead */
  who: "person" | "lead";
  text: string;
}

/** A worker of a build, as `workers` returns it. */
export interface GenexControlWorker {
  id: string;
  title: string;
  state: string;
  /** its latest call, by its tool's name and what it is on; null when none is in the log's tail */
  doing: { tool: string; on: string | null; running: boolean; at: string } | null;
}
