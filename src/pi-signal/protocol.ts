// Frames on the unix socket between the pi extension and the pi-signal daemon.
// One JSON object per line, in both directions.

import { join } from "node:path";

export function sockPath(cwd: string): string {
  return join(cwd, ".pi", "signal", "bridge.sock");
}

export interface Attachment {
  path: string;
  name: string;
  mime: string;
  size: number;
  sha256: string;
}

export interface SessionInfo {
  id: string;
  file: string | undefined;
  name: string | undefined;
  cwd: string;
  model: string;
  thinking: string;
}

export type ExtensionToDaemon =
  | { op: "hello"; session: SessionInfo }
  | { op: "reply"; chat: string; text: string; files?: string[]; quote?: number }
  | { op: "typing"; chat: string; stop?: boolean }
  | { op: "react"; chat: string; to: number; emoji: string }
  | { op: "detach" };

export type DaemonToExtension =
  | { op: "welcome"; pending: number; chat?: string; name?: string }
  | { op: "message"; chat: string; from: string; ts: number; text: string; attachments: Attachment[] };

export type InboundMessage = Extract<DaemonToExtension, { op: "message" }>;
export type Reply = Extract<ExtensionToDaemon, { op: "reply" }>;
