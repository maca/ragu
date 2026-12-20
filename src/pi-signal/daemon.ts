// pi-signal: the bridge between a signal-cli daemon and a pi session.
//
// Owns what must outlive a pi process: the allowlist, the inbox on disk, the
// spool for messages that arrive while no session is attached, and the unix
// socket the pi extension connects to. Everything model-shaped happens on the
// other side of that socket.

import { createHash } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer, connect, type Server, type Socket } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  type Attachment,
  type DaemonToExtension,
  type ExtensionToDaemon,
  type InboundMessage,
  type Reply,
} from "./protocol.ts";
import { safeFilename } from "./render.ts";
import { repoRoot } from "./repo.ts";

interface Config {
  account?: string;
  aci?: string;
  allow: string[];
  inbox?: string;
  maxBytes?: number;
  signalCliSocket?: string;
  dataDir?: string;
}

const repo = repoRoot();
const configPath = join(repo, "src", "pi-signal", "config.json");
const config = JSON.parse(readFileSync(configPath, "utf8")) as Config;
const allow = new Set(config.allow ?? []);
const maxBytes = config.maxBytes ?? 50 * 1024 * 1024;
const inbox = resolve(repo, config.inbox ?? ".cache/signal/inbox");
const signalCliSocket = resolve(repo, config.signalCliSocket ?? ".pi/signal/signal-cli.sock");
const signalCliData = resolve(repo, config.dataDir ?? ".pi/signal/signal-cli");

const stateDir = join(repo, ".pi", "signal");
const bridgeSocket = join(stateDir, "bridge.sock");
const spoolFile = join(stateDir, "spool.jsonl");
const routesFile = join(stateDir, "routes.json");
const seenFile = join(stateDir, "seen.json");
const outboxFile = join(stateDir, "outbox.jsonl");

function log(...args: unknown[]): void {
  console.error(new Date().toISOString(), "pi-signal", ...args);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface Spooled {
  to: string;
  frame: InboundMessage;
}

const spool: Spooled[] = existsSync(spoolFile)
  ? readFileSync(spoolFile, "utf8")
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as Spooled)
  : [];

let seen: Record<string, number> = existsSync(seenFile) ? (JSON.parse(readFileSync(seenFile, "utf8")) as Record<string, number>) : {};

const outbox: Reply[] = existsSync(outboxFile)
  ? readFileSync(outboxFile, "utf8")
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as Reply)
  : [];

interface LastInbound {
  ts: number;
  author: string;
  message: string;
}

const lastInbound = new Map<string, LastInbound>();
let lastChat: string | undefined;
const sentTimestamps = new Set<number>();

interface Session {
  socket: Socket;
  id: string;
  name: string;
}

const sessions = new Map<string, Session>();
const socketSession = new Map<Socket, string>();

let routes: Record<string, string> = existsSync(routesFile) ? (JSON.parse(readFileSync(routesFile, "utf8")) as Record<string, string>) : {};

function saveRoutes(): void {
  writeFileSync(routesFile, JSON.stringify(routes) + "\n");
}

function sendTo(socket: Socket, frame: DaemonToExtension): boolean {
  try {
    socket.write(JSON.stringify(frame) + "\n");
    return true;
  } catch {
    return false;
  }
}

function saveSeen(): void {
  writeFileSync(seenFile, JSON.stringify(seen));
}

function writeOutbox(): void {
  writeFileSync(outboxFile, outbox.map((frame) => JSON.stringify(frame)).join("\n") + (outbox.length ? "\n" : ""));
}

class SignalCli {
  private socket: Socket | undefined;
  private buffer = "";
  private nextId = 1;
  private pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private readonly path: string;
  private readonly onEnvelope: (envelope: unknown) => void;

  constructor(path: string, onEnvelope: (envelope: unknown) => void) {
    this.path = path;
    this.onEnvelope = onEnvelope;
  }

  get ready(): boolean {
    return this.socket !== undefined;
  }

  start(): void {
    const conn = connect(this.path);
    conn.setEncoding("utf8");
    conn.on("connect", () => {
      this.socket = conn;
      log(`connected to signal-cli at ${this.path}`);
    });
    conn.on("data", (chunk: string) => this.onData(chunk));
    let dropped = false;
    const drop = () => {
      if (dropped) return;
      dropped = true;
      if (this.socket === conn) this.socket = undefined;
      for (const [, pending] of this.pending) pending.reject(new Error("signal-cli connection lost"));
      this.pending.clear();
      log("signal-cli connection lost, retrying");
      setTimeout(() => this.start(), 3000);
    };
    conn.on("close", drop);
    conn.on("error", () => {});
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let index: number;
    while ((index = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      const id = message.id === undefined ? undefined : String(message.id);
      if (id !== undefined && this.pending.has(id)) {
        const pending = this.pending.get(id)!;
        this.pending.delete(id);
        const error = message.error as { message?: string } | undefined;
        if (error) pending.reject(new Error(error.message ?? JSON.stringify(error)));
        else pending.resolve(message.result);
        continue;
      }
      if (message.method === "receive") {
        const params = (message.params ?? {}) as { envelope?: unknown; result?: { envelope?: unknown } };
        const envelope = params.envelope ?? params.result?.envelope;
        if (envelope) this.onEnvelope(envelope);
      }
    }
  }

  call(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const socket = this.socket;
    if (!socket) return Promise.reject(new Error("signal-cli is not connected"));
    const id = String(this.nextId++);
    const request: Record<string, unknown> = { jsonrpc: "2.0", method, id };
    if (Object.keys(params).length) request.params = params;
    return new Promise((resolveCall, rejectCall) => {
      this.pending.set(id, { resolve: resolveCall, reject: rejectCall });
      socket.write(JSON.stringify(request) + "\n");
    });
  }
}

const signal = new SignalCli(signalCliSocket, (envelope) => void handleEnvelope(envelope));
const signalCliBin = process.env.PI_SIGNAL_CLI ?? "signal-cli";
const signalCliTmp = join(stateDir, "tmp");

// signal-cli is the one thing with the account keys; the daemon starts it if it
// is not already running, so the socket path and account stay in one config.
let signalCliChild: ChildProcess | undefined;

function startSignalCli(): void {
  const args: string[] = ["--data-dir", signalCliData];
  if (config.account) args.push("-a", config.account);
  args.push("daemon", `--socket=${signalCliSocket}`);
  mkdirSync(signalCliTmp, { recursive: true });
  const child = spawn(signalCliBin, args, {
    env: { ...process.env, _JAVA_OPTIONS: `-Djava.io.tmpdir=${signalCliTmp}` },
    stdio: ["ignore", "ignore", "pipe"],
  });
  signalCliChild = child;
  child.stderr?.on("data", (chunk: Buffer) => log(`signal-cli: ${chunk.toString().trim()}`));
  child.on("error", (error) => log(`cannot start signal-cli: ${errorMessage(error)}`));
  child.on("exit", (code) => {
    if (signalCliChild === child) signalCliChild = undefined;
    log(`signal-cli exited (${code ?? "signal"}); restarting in 5s`);
    setTimeout(startSignalCli, 5000);
  });
}

process.on("SIGINT", () => {
  signalCliChild?.kill();
  process.exit(0);
});
process.on("SIGTERM", () => {
  signalCliChild?.kill();
  process.exit(0);
});

interface AttachmentRef {
  id?: string;
  filename?: string;
  contentType?: string;
  size?: number;
}

interface MessageContent {
  timestamp?: number;
  message?: string;
  groupInfo?: unknown;
  attachments?: AttachmentRef[];
  destination?: string;
  destinationNumber?: string;
  destinationUuid?: string;
}

interface Envelope {
  source?: string;
  sourceNumber?: string;
  sourceUuid?: string;
  timestamp?: number;
  dataMessage?: MessageContent;
  syncMessage?: { sentMessage?: MessageContent };
}

async function fetchAttachments(list: AttachmentRef[] | undefined, ts: number, recipient?: string): Promise<Attachment[]> {
  if (!Array.isArray(list) || list.length === 0) return [];
  const day = new Date(ts).toISOString().slice(0, 10);
  const dir = join(inbox, day);
  const out: Attachment[] = [];
  for (const item of list) {
    if (!item.id) continue;
    try {
      const params: Record<string, unknown> = { id: item.id };
      if (config.account) params.account = config.account;
      if (recipient) params.recipient = recipient;
      const result = await signal.call("getAttachment", params);
      const base64 = typeof result === "string" ? result : (result as { data?: unknown } | null)?.data;
      if (typeof base64 !== "string") throw new Error("getAttachment returned no data");
      const bytes = Buffer.from(base64, "base64");
      if (bytes.length > maxBytes) {
        log(`attachment ${item.filename ?? item.id} too large (${bytes.length} bytes), skipped`);
        continue;
      }
      const name = safeFilename(item.filename ?? "attachment");
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      mkdirSync(dir, { recursive: true });
      const path = join(dir, `${sha256.slice(0, 8)}-${name}`);
      if (!existsSync(path)) writeFileSync(path, bytes);
      out.push({ path, name, mime: item.contentType ?? "application/octet-stream", size: bytes.length, sha256 });
    } catch (error) {
      log(`attachment ${item.id} failed: ${errorMessage(error)}`);
    }
  }
  return out;
}

function isSelf(identity: string | undefined, number: string | undefined): boolean {
  if (identity && (identity === config.aci || identity === config.account)) return true;
  return !!number && number === config.account;
}

async function handleEnvelope(raw: unknown): Promise<void> {
  const envelope = raw as Envelope;
  const number = envelope.sourceNumber ?? envelope.source;
  const source = envelope.sourceUuid ?? number;
  const data = envelope.dataMessage;
  const sent = envelope.syncMessage?.sentMessage;

  // A linked device of one's own account never receives "messages to itself"
  // as dataMessage: the Note-to-Self chat arrives as a sync copy of what the
  // phone sent. That is the only channel available without a second number.
  const noteToSelf =
    !data && sent && (isSelf(sent.destinationUuid, sent.destinationNumber) || isSelf(sent.destination, undefined));
  if (!data && !noteToSelf) return;

  const content = data ?? sent!;
  if (content.groupInfo) {
    log("ignoring group message");
    return;
  }

  let chat: string;
  if (noteToSelf) {
    chat = config.aci ?? source ?? config.account ?? "self";
  } else {
    if (!source || !(allow.has(source) || (number && allow.has(number)))) {
      log(`ignoring message from ${source ?? "unknown"}`);
      return;
    }
    chat = source;
  }

  const ts = content.timestamp ?? envelope.timestamp;
  if (typeof ts !== "number") return;
  if (sentTimestamps.has(ts)) return;
  if (seen[chat] !== undefined && ts <= seen[chat]) return;
  seen[chat] = ts;
  saveSeen();
  const recipient = noteToSelf ? config.account : number;
  const frame: InboundMessage = {
    op: "message",
    chat,
    from: noteToSelf ? (config.account ?? chat) : (number ?? chat),
    ts,
    text: typeof content.message === "string" ? content.message : "",
    attachments: await fetchAttachments(content.attachments, ts, recipient),
  };
  if (!frame.text && frame.attachments.length === 0) return;
  handleInbound(frame);
}

function writeSpool(): void {
  writeFileSync(spoolFile, spool.map((entry) => JSON.stringify(entry)).join("\n") + (spool.length ? "\n" : ""));
}

function sessionNames(): string {
  return [...sessions.keys()].join(", ");
}

function sessionByRef(ref: string): string | undefined {
  const names = [...sessions.keys()];
  if (/^\d+$/.test(ref)) {
    const index = Number(ref) - 1;
    return index >= 0 && index < names.length ? names[index] : undefined;
  }
  return sessions.get(ref) ? ref : undefined;
}

function deliver(frame: InboundMessage, to?: string): void {
  lastChat = frame.chat;
  lastInbound.set(frame.chat, { ts: frame.ts, author: frame.chat, message: frame.text });
  const target = to ?? routes[frame.chat];
  if (target && sessions.get(target)) {
    if (sendTo(sessions.get(target)!.socket, frame)) return;
  }
  if (!target && sessions.size === 1) {
    const only = [...sessions.values()][0];
    if (sendTo(only.socket, frame)) return;
  }
  const spoolTo = target ?? "";
  spool.push({ to: spoolTo, frame });
  appendFileSync(spoolFile, JSON.stringify({ to: spoolTo, frame }) + "\n");
  log(`spooled message for ${spoolTo || "(unrouted)"} (${spool.length} pending)`);
  if (!target && sessions.size !== 1) {
    const text = sessions.size
      ? `Several pi sessions are attached (${sessionNames()}). Address one with "name: your message" or "1: your message", or switch with /chat <name|number>.`
      : "No pi session is attached right now; your message is queued.";
    void sendReply({ op: "reply", chat: frame.chat, text });
  }
}

function handleInbound(frame: InboundMessage): void {
  const text = frame.text.trim();
  if (/^\/(sessions|chats)\b/i.test(text)) {
    const current = routes[frame.chat];
    const lines = [`attached pi sessions${sessions.size ? "" : ": (none)"}`];
    let number = 0;
    for (const name of sessions.keys()) {
      number += 1;
      lines.push(`  ${number}. ${name}${name === current ? " [current]" : ""}`);
    }
    if (sessions.size === 1 && !current) lines.push("  (only one attached: it gets every message)");
    if (sessions.size === 0) lines.push("  messages are queued until one attaches");
    void sendReply({ op: "reply", chat: frame.chat, text: lines.join("\n") });
    return;
  }
  const chatCommand = /^\/chat(?:\s+(\S+))?\s*$/i.exec(text);
  if (chatCommand) {
    const ref = chatCommand[1];
    const names = [...sessions.keys()];
    const current = routes[frame.chat];
    if (!ref) {
      const position = current ? names.indexOf(current) + 1 : 0;
      void sendReply({
        op: "reply",
        chat: frame.chat,
        text: current
          ? `Chatting with ${position ? `${position}. ` : ""}${current}.`
          : `No session selected. Attached: ${names.length ? names.map((n, i) => `${i + 1}. ${n}`).join(", ") : "(none)"}`,
      });
      return;
    }
    const name = sessionByRef(ref);
    if (!name) {
      void sendReply({
        op: "reply",
        chat: frame.chat,
        text: `No session ${ref}. Attached: ${names.length ? names.map((n, i) => `${i + 1}. ${n}`).join(", ") : "(none)"}`,
      });
      return;
    }
    routes[frame.chat] = name;
    saveRoutes();
    void sendReply({ op: "reply", chat: frame.chat, text: `Chatting with ${name}.` });
    return;
  }
  let to: string | undefined;
  let body = frame.text;
  const prefixed = /^([\w.-]+):\s+([\s\S]+)$/.exec(text);
  const numbered = /^(\d+):\s+([\s\S]+)$/.exec(text);
  if (prefixed && sessions.get(prefixed[1])) {
    to = prefixed[1];
    body = prefixed[2];
  } else if (numbered) {
    const name = sessionByRef(numbered[1]);
    if (name) {
      to = name;
      body = numbered[2];
    }
  }
  deliver({ ...frame, text: body }, to);
}

function flushSpool(name: string): void {
  const session = sessions.get(name);
  if (!session) return;
  const keep: Spooled[] = [];
  for (const entry of spool) {
    if (entry.to === name || entry.to === "") sendTo(session.socket, entry.frame);
    else keep.push(entry);
  }
  spool.splice(0, spool.length, ...keep);
  writeSpool();
}

function resolveAttachment(file: string): string {
  const expanded = file.startsWith("~") ? join(homedir(), file.slice(1)) : file;
  return resolve(expanded);
}

async function sendReply(frame: Reply): Promise<void> {
  if (!allow.has(frame.chat)) {
    log(`refusing reply to non-allowed chat ${frame.chat}`);
    return;
  }
  const files: string[] = [];
  for (const file of frame.files ?? []) {
    const path = resolveAttachment(file);
    let stat;
    try {
      stat = statSync(path);
    } catch {
      log(`missing attachment ${path}`);
      continue;
    }
    if (!stat.isFile()) {
      log(`not a regular file ${path}`);
      continue;
    }
    if (stat.size > maxBytes) {
      log(`attachment too large ${path} (${stat.size} bytes)`);
      continue;
    }
    files.push(path);
  }
  if (!frame.text.trim() && files.length === 0) return;
  const self = isSelf(frame.chat, undefined);
  const params: Record<string, unknown> = self
    ? { noteToSelf: true, message: frame.text }
    : { recipients: [frame.chat], message: frame.text };
  if (files.length) params.attachments = files;
  if (frame.quote !== undefined) {
    const quoted = lastInbound.get(frame.chat);
    params.quoteTimestamp = frame.quote;
    params.quoteAuthor = quoted?.author ?? frame.chat;
    params.quoteMessage = quoted?.ts === frame.quote ? quoted.message : "";
  }
  try {
    const result = (await signal.call("send", params)) as { timestamp?: number } | undefined;
    if (typeof result?.timestamp === "number") {
      sentTimestamps.add(result.timestamp);
      if (sentTimestamps.size > 200) {
        const oldest = sentTimestamps.values().next().value;
        if (typeof oldest === "number") sentTimestamps.delete(oldest);
      }
    }
  } catch (error) {
    log(`send failed: ${errorMessage(error)}; queueing`);
    outbox.push(frame);
    writeOutbox();
  }
}

async function retryOutbox(): Promise<void> {
  if (!outbox.length || !signal.ready) return;
  const pending = outbox.splice(0);
  writeOutbox();
  for (const frame of pending) await sendReply(frame);
}

function detachSocket(conn: Socket): void {
  const name = socketSession.get(conn);
  if (!name) return;
  socketSession.delete(conn);
  if (sessions.get(name)?.socket === conn) {
    sessions.delete(name);
    log(`session detached: ${name}`);
  }
}

function slug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24)
    .replace(/-+$/, "");
}

function uniqueName(desired: string | undefined, id: string): string {
  const base = slug(desired ?? "") || `pi-${id.slice(0, 6)}`;
  const clash = sessions.get(base);
  return clash && clash.id !== id ? `${base}-${id.slice(0, 4)}` : base;
}

async function handleExtensionFrame(conn: Socket, frame: ExtensionToDaemon): Promise<void> {
  if (frame.op === "hello") {
    const previous = socketSession.get(conn);
    if (previous) {
      sessions.delete(previous);
      socketSession.delete(conn);
    }
    const name = uniqueName(frame.session.name, frame.session.id);
    const stale = sessions.get(name);
    if (stale && stale.socket !== conn) socketSession.delete(stale.socket);
    sessions.set(name, { socket: conn, id: frame.session.id, name });
    socketSession.set(conn, name);
    log(`session attached: ${name} (${frame.session.id}) in ${frame.session.cwd}`);
    const pending = spool.filter((entry) => entry.to === name || entry.to === "").length;
    sendTo(conn, { op: "welcome", pending, chat: lastChat, name });
    flushSpool(name);
    return;
  }
  if (frame.op === "detach") {
    detachSocket(conn);
    conn.end();
    return;
  }
  if (frame.op === "reply") {
    await sendReply(frame);
    return;
  }
  if (frame.op === "typing") {
    if (!allow.has(frame.chat)) return;
    try {
      await signal.call("sendTyping", { recipients: [frame.chat], stop: !!frame.stop });
    } catch (error) {
      log(`sendTyping failed: ${errorMessage(error)}`);
    }
    return;
  }
  if (frame.op === "react") {
    if (!allow.has(frame.chat)) return;
    try {
      await signal.call("sendReaction", {
        recipients: [frame.chat],
        emoji: frame.emoji,
        targetAuthor: frame.chat,
        targetTimestamp: frame.to,
        remove: false,
      });
    } catch (error) {
      log(`sendReaction failed: ${errorMessage(error)}`);
    }
  }
}

mkdirSync(stateDir, { recursive: true });
mkdirSync(dirname(bridgeSocket), { recursive: true });
rmSync(bridgeSocket, { force: true });
if (!allow.size) log(`warning: ${configPath} allows nobody; every message will be ignored`);

const server: Server = createServer((conn) => {
  conn.setEncoding("utf8");
  let buffer = "";
  conn.on("data", (chunk: string) => {
    buffer += chunk;
    let index: number;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let frame: ExtensionToDaemon;
      try {
        frame = JSON.parse(line) as ExtensionToDaemon;
      } catch {
        continue;
      }
      void handleExtensionFrame(conn, frame);
    }
  });
  conn.on("close", () => detachSocket(conn));
  conn.on("error", () => {});
});

server.listen(bridgeSocket, () => {
  chmodSync(bridgeSocket, 0o600);
  log(`listening on ${bridgeSocket}`);
});

signal.start();
if (process.env.PI_SIGNAL_MANAGE_SIGNAL_CLI !== "0") startSignalCli();
setInterval(() => void retryOutbox(), 5000);
