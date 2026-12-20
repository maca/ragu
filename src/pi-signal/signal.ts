// Signal bridge extension: attaches this pi session to a Signal chat.
//
// The pi-signal daemon owns signal-cli, the allowlist and the inbox; this file
// only translates between the socket frames and the session: inbound messages
// become user prompts, replies leave at agent_settled, and /commands map onto
// pi commands and RPC-only capabilities (compact, new session, model).

import { Type } from "typebox";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { connect, type Socket } from "node:net";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { sockPath, type DaemonToExtension, type ExtensionToDaemon, type InboundMessage, type SessionInfo } from "./protocol.ts";
import { planReply, splitMessage, toSignal } from "./render.ts";

const RECONNECT_MS = 3000;
const MAX_INLINE_IMAGE = 8 * 1024 * 1024;
const IMAGE_MIME = /^image\//;
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const BRIDGE_COMMANDS = ["help", "name", "compact", "stop", "status", "model", "think", "new", "attach", "ingest", "detach"];

function expandPath(path: string, cwd: string): string {
  let value = path.trim();
  if (value === "~") value = homedir();
  else if (value.startsWith("~/")) value = join(homedir(), value.slice(2));
  return resolve(cwd, value);
}

function fileError(path: string): string | undefined {
  let stat;
  try {
    stat = statSync(path);
  } catch {
    return `No such file: ${path}`;
  }
  return stat.isFile() ? undefined : `Not a regular file: ${path}`;
}

function assistantText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (block): block is { type: "text"; text: string } =>
        typeof block === "object" &&
        block !== null &&
        (block as { type?: unknown }).type === "text" &&
        typeof (block as { text?: unknown }).text === "string",
    )
    .map((block) => block.text)
    .join("");
}

export default function (pi: ExtensionAPI): void {
  let cwd = "";
  let socket: Socket | undefined;
  let connected = false;
  let closed = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let latestCtx: ExtensionContext | undefined;
  let chat: string | undefined;
  let assignedName: string | undefined;
  let lastUserTs: number | undefined;
  let replyBuf: string[] = [];
  let toolCalls: string[] = [];

  function activityLine(): string | undefined {
    if (toolCalls.length === 0) return undefined;
    const counts = new Map<string, number>();
    for (const name of toolCalls) counts.set(name, (counts.get(name) ?? 0) + 1);
    const parts = [...counts].map(([name, count]) => (count > 1 ? `${name} ×${count}` : name));
    return `🛠 ${parts.join(" · ")}`;
  }

  function sessionInfo(ctx: ExtensionContext): SessionInfo {
    return {
      id: ctx.sessionManager.getSessionId(),
      file: ctx.sessionManager.getSessionFile(),
      name: ctx.sessionManager.getSessionName(),
      cwd: ctx.cwd,
      model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "",
      thinking: ctx.thinkingLevel ?? pi.getThinkingLevel(),
    };
  }

  function write(frame: ExtensionToDaemon): boolean {
    if (!socket || !connected) return false;
    try {
      socket.write(JSON.stringify(frame) + "\n");
      return true;
    } catch {
      return false;
    }
  }

  function reply(text: string): void {
    if (!chat) return;
    for (const part of splitMessage(toSignal(text))) write({ op: "reply", chat, text: part });
  }

  function sendReplyParts(text: string): void {
    if (!chat) return;
    for (const part of planReply(text)) {
      if (part.kind === "text") {
        for (const chunk of splitMessage(part.text)) {
          write({ op: "reply", chat, text: chunk, quote: lastUserTs });
        }
        continue;
      }
      const dir = join(cwd, ".cache", "signal", "out");
      mkdirSync(dir, { recursive: true });
      const path = join(dir, `${Date.now()}-${part.name}`);
      writeFileSync(path, part.content);
      write({ op: "reply", chat, text: `📎 ${part.name}`, files: [path], quote: lastUserTs });
    }
  }

  function scheduleReconnect(): void {
    if (closed || reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      connectDaemon();
    }, RECONNECT_MS);
  }

  function connectDaemon(): void {
    if (closed || !cwd || socket || !latestCtx) return;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
    const conn = connect(sockPath(cwd));
    conn.setEncoding("utf8");
    socket = conn;
    connected = false;
    let buffer = "";
    conn.on("connect", () => {
      connected = true;
      write({ op: "hello", session: sessionInfo(latestCtx!) });
    });
    conn.on("data", (chunk: string) => {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        let frame: DaemonToExtension;
        try {
          frame = JSON.parse(line) as DaemonToExtension;
        } catch {
          continue;
        }
        void handleFrame(frame);
      }
    });
    conn.on("close", () => {
      if (socket === conn) {
        socket = undefined;
        connected = false;
      }
      scheduleReconnect();
    });
    conn.on("error", () => {});
  }

  function detach(): void {
    write({ op: "detach" });
    closed = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
    socket?.end();
    socket = undefined;
    connected = false;
  }

  function inboundContent(frame: InboundMessage): string | (TextContent | ImageContent)[] | undefined {
    const images: ImageContent[] = [];
    const notes: string[] = [];
    for (const attachment of frame.attachments) {
      notes.push(`- ${attachment.path} (${attachment.name}, ${attachment.mime}, ${attachment.size} bytes)`);
      if (IMAGE_MIME.test(attachment.mime) && attachment.size <= MAX_INLINE_IMAGE && existsSync(attachment.path)) {
        try {
          const data = readFileSync(attachment.path).toString("base64");
          images.push({ type: "image", data, mimeType: attachment.mime });
        } catch {
          // the path in the notes still tells the model where it is
        }
      }
    }
    let text = frame.text;
    if (notes.length) text += `${text ? "\n\n" : ""}Attached files:\n${notes.join("\n")}`;
    if (!text.trim() && images.length === 0) return undefined;
    if (images.length === 0) return text;
    const blocks: (TextContent | ImageContent)[] = [];
    if (text.trim()) blocks.push({ type: "text", text });
    blocks.push(...images);
    return blocks;
  }

  async function handleFrame(frame: DaemonToExtension): Promise<void> {
    if (frame.op === "welcome") {
      if (frame.chat) chat = frame.chat;
      if (frame.name) assignedName = frame.name;
      return;
    }
    if (frame.op !== "message") return;
    chat = frame.chat;
    lastUserTs = frame.ts;
    write({ op: "react", chat, to: frame.ts, emoji: "👀" });
    if (frame.text.startsWith("/")) {
      dispatchCommand(frame.text);
      return;
    }
    const content = inboundContent(frame);
    if (content === undefined) return;
    const streaming = latestCtx ? !latestCtx.isIdle() : false;
    pi.sendUserMessage(content, streaming ? { deliverAs: "followUp" } : undefined);
  }

  function dispatchCommand(raw: string): void {
    const body = raw.trim().slice(1);
    const match = /^(\S+)\s*(.*)$/s.exec(body);
    const name = (match?.[1] ?? "").toLowerCase();
    const args = match?.[2]?.trim() ?? "";
    if (!name) return;
    if (BRIDGE_COMMANDS.includes(name)) {
      pi.sendUserMessage(`/signal ${name}${args ? ` ${args}` : ""}`, { expandPromptTemplates: true });
      return;
    }
    const known = pi
      .getCommands()
      .some((command) => command.name.toLowerCase() === name || command.name.toLowerCase() === `skill:${name}`);
    if (known) {
      pi.sendUserMessage(raw, { expandPromptTemplates: true });
      return;
    }
    reply(`Unknown command /${name}. Try /help.`);
  }

  function helpText(): string {
    const lines = [
      "Signal commands:",
      "  /compact [focus]  compact the context",
      "  /stop             abort the current run",
      "  /status           session, model, context usage",
      "  /model [name]     list or switch model",
      "  /think <level>    set thinking level",
      "  /new              start a new session",
      "  /attach <path>    send a file to this chat",
      "  /ingest <path>    file into ragu and ingest",
      "  /detach           stop bridging this session",
      "  /name <name>      rename this session's chat",
      "  /sessions         list attached pi sessions",
      "  /chat <name|n>    switch which session answers",
      "  <name|n>: question  address one session for one message",
    ];
    const commands = pi.getCommands();
    if (commands.length) {
      lines.push("pi commands:");
      for (const command of commands) {
        const first = (command.description ?? "").split("\n")[0].trim();
        const short = first.length > 70 ? `${first.slice(0, 69)}…` : first;
        lines.push(`  /${command.name}${short ? ` — ${short}` : ""}`);
      }
    }
    return lines.join("\n");
  }

  function statusText(ctx: ExtensionCommandContext): string {
    const info = sessionInfo(ctx);
    const usage = ctx.getContextUsage();
    return [
      `session ${assignedName ?? info.name ?? info.id}`,
      `model ${info.model || "(none)"} (thinking ${info.thinking})`,
      `cwd ${info.cwd}`,
      usage
        ? `context ${usage.tokens ?? "?"} / ${usage.contextWindow} tokens (${usage.percent ?? "?"}%)`
        : "context unknown",
      `chat ${chat ?? "(none)"}`,
    ].join("\n");
  }

  function compact(ctx: ExtensionCommandContext, focus: string, say: (text: string) => void): void {
    ctx.compact({
      customInstructions: focus || undefined,
      onComplete: (result) => {
        const after = result.estimatedTokensAfter ?? "?";
        say(`Context compacted: ${result.tokensBefore} → ${after} tokens`);
      },
      onError: (error) => say(`Compaction failed: ${error.message}`),
    });
  }

  function think(arg: string, say: (text: string) => void): void {
    const level = arg.trim().toLowerCase();
    if (!level) {
      say(`Thinking level: ${pi.getThinkingLevel()}`);
      return;
    }
    if (!THINKING_LEVELS.includes(level as (typeof THINKING_LEVELS)[number])) {
      say(`Thinking level must be one of ${THINKING_LEVELS.join(", ")}`);
      return;
    }
    pi.setThinkingLevel(level as (typeof THINKING_LEVELS)[number]);
    say(`Thinking level: ${pi.getThinkingLevel()}`);
  }

  async function model(ctx: ExtensionCommandContext, arg: string, say: (text: string) => void): Promise<void> {
    const available = ctx.scopedModels.length
      ? ctx.scopedModels.map((scoped) => scoped.model)
      : ctx.modelRegistry.getAvailable();
    if (!arg) {
      const current = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "(none)";
      const list = available.map((entry) => `${entry.provider}/${entry.id}`);
      say(`Model: ${current}\nAvailable:\n${list.join("\n")}`);
      return;
    }
    const needle = arg.toLowerCase();
    const matches = available.filter((entry) => `${entry.provider}/${entry.id}`.toLowerCase().includes(needle));
    if (matches.length === 0) {
      say(`No model matches "${arg}"`);
      return;
    }
    if (matches.length > 1) {
      say(`Matches:\n${matches.map((entry) => `${entry.provider}/${entry.id}`).join("\n")}`);
      return;
    }
    const chosen = matches[0];
    const ok = await pi.setModel(chosen);
    say(ok ? `Model: ${chosen.provider}/${chosen.id}` : `Cannot switch to ${chosen.provider}/${chosen.id} (no auth)`);
  }

  async function newSession(ctx: ExtensionCommandContext, say: (text: string) => void): Promise<void> {
    say("Starting a new session.");
    const result = await ctx.newSession();
    if (result.cancelled) say("Cancelled.");
  }

  function attachOut(ctx: ExtensionCommandContext, arg: string, say: (text: string) => void): void {
    if (!arg) {
      say("Usage: /attach <path>");
      return;
    }
    if (!chat) {
      say("No Signal chat attached yet — send a message from Signal first.");
      return;
    }
    const path = expandPath(arg, ctx.cwd);
    const bad = fileError(path);
    if (bad) {
      say(bad);
      return;
    }
    write({ op: "reply", chat, text: "", files: [path] });
  }

  async function ingest(ctx: ExtensionCommandContext, arg: string, say: (text: string) => void): Promise<void> {
    if (!arg) {
      say("Usage: /ingest <path>");
      return;
    }
    const source = expandPath(arg, ctx.cwd);
    const bad = fileError(source);
    if (bad) {
      say(bad);
      return;
    }
    let root = "";
    try {
      root =
        readFileSync(join(ctx.cwd, "roots"), "utf8")
          .split("\n")
          .map((line) => line.trim())
          .find((line) => line && !line.startsWith("#")) ?? "";
    } catch {
      // reported below
    }
    if (!root) {
      say(`No roots file with a folder in ${ctx.cwd}`);
      return;
    }
    const dest = join(root, basename(source));
    if (dest !== source) copyFileSync(source, dest);
    say(`Filed as ${dest}; ingesting…`);
    const result = await pi.exec("ragu", ["ingest"], { timeout: 300_000 });
    if (result.code === 0) {
      const tail = result.stdout.trim().split("\n").slice(-3).join("\n");
      say(tail ? `Ingested.\n${tail}` : "Ingested.");
    } else {
      say(`ragu ingest failed: ${(result.stderr || result.stdout).trim()}`);
    }
  }

  function renameSession(ctx: ExtensionCommandContext, arg: string, say: (text: string) => void): void {
    const name = arg.trim();
    if (!name) {
      say(`This session is ${assignedName ?? sessionInfo(ctx).name ?? sessionInfo(ctx).id}`);
      return;
    }
    pi.setSessionName(name);
    if (latestCtx) write({ op: "hello", session: sessionInfo(latestCtx) });
    say(`Renamed to ${name}.`);
  }

  pi.registerCommand("signal", {
    description:
      "Signal bridge: status, compact [focus], stop, model [name], think [level], new, attach <path>, ingest <path>, detach, help",
    handler: async (args, ctx) => {
      const [name = "", ...rest] = args.trim().split(/\s+/);
      const arg = rest.join(" ");
      const say = (text: string): void => {
        if (chat) reply(text);
        else ctx.ui.notify(text, "info");
      };
      switch (name.toLowerCase()) {
        case "help":
          say(helpText());
          return;
        case "status":
          say(statusText(ctx));
          return;
        case "name":
          renameSession(ctx, arg, say);
          return;
        case "compact":
          compact(ctx, arg, say);
          return;
        case "stop":
          ctx.abort();
          say("Aborted.");
          return;
        case "think":
          think(arg, say);
          return;
        case "model":
          await model(ctx, arg, say);
          return;
        case "new":
          await newSession(ctx, say);
          return;
        case "attach":
          attachOut(ctx, arg, say);
          return;
        case "ingest":
          await ingest(ctx, arg, say);
          return;
        case "detach":
          say("Detached.");
          detach();
          return;
        default:
          say(helpText());
      }
    },
  });

  pi.registerTool({
    name: "signal_send",
    label: "Send via Signal",
    description: "Attach files to the Signal chat this session is bridged to.",
    promptSnippet: "Send files to the Signal chat the session is bridged to",
    promptGuidelines: [
      "Use signal_send when the user asks you to send them a file over Signal; pass absolute paths or paths relative to the working directory.",
    ],
    parameters: Type.Object({
      files: Type.Array(Type.String(), { description: "File paths to attach" }),
      caption: Type.Optional(Type.String({ description: "Message to accompany the files" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (!chat) throw new Error("No Signal chat attached yet — send a message from Signal first.");
      if (params.files.length === 0) throw new Error("No files given.");
      const paths: string[] = [];
      for (const file of params.files) {
        const path = expandPath(file, ctx.cwd);
        const bad = fileError(path);
        if (bad) throw new Error(bad);
        paths.push(path);
      }
      if (!write({ op: "reply", chat, text: params.caption ?? "", files: paths })) {
        throw new Error("Signal daemon is not connected.");
      }
      const names = paths.map((path) => basename(path)).join(", ");
      return {
        content: [{ type: "text", text: `Sent ${paths.length} file(s) over Signal: ${names}` }],
        details: undefined,
      };
    },
  });

  pi.on("session_start", (_event, ctx) => {
    latestCtx = ctx;
    cwd = ctx.cwd;
    closed = false;
    replyBuf = [];
    chat = undefined;
    connectDaemon();
  });

  pi.on("session_shutdown", () => {
    closed = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
    socket?.end();
    socket = undefined;
    connected = false;
  });

  pi.on("message_end", (event, ctx) => {
    latestCtx = ctx;
    const message = event.message as { role?: string; content?: unknown; stopReason?: string; errorMessage?: string };
    if (message.role !== "assistant") return;
    const text = assistantText(message.content);
    if (text.trim()) replyBuf.push(text);
    else if (message.stopReason === "aborted") replyBuf.push("Aborted.");
    else if (message.stopReason === "error") replyBuf.push(`Error: ${message.errorMessage ?? "unknown"}`);
  });

  pi.on("agent_start", (_event, ctx) => {
    latestCtx = ctx;
    toolCalls = [];
    if (chat) write({ op: "typing", chat });
  });

  pi.on("tool_execution_start", (event) => {
    toolCalls.push(event.toolName);
  });

  pi.on("agent_settled", (_event, ctx) => {
    latestCtx = ctx;
    if (chat) write({ op: "typing", chat, stop: true });
    const activity = activityLine();
    const text = replyBuf.join("\n\n").trim();
    replyBuf = [];
    toolCalls = [];
    if (!chat) return;
    if (activity) write({ op: "reply", chat, text: activity });
    if (text) sendReplyParts(text);
  });

  pi.on("session_compact", (event, ctx) => {
    latestCtx = ctx;
    if (event.reason !== "manual" && chat) reply(`Context compacted (${event.reason}).`);
  });
}
