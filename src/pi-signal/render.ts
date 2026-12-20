// Turning an assistant's Markdown into Signal messages: Signal shows text as
// typed, so the markers are stripped, and a reply longer than one message is
// split at paragraphs, then lines, then spaces.

export const MESSAGE_LIMIT = 4000;

export function toSignal(markdown: string): string {
  const out: string[] = [];
  let fenced = false;
  for (let line of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    if (/^\s*```/.test(line)) {
      fenced = !fenced;
      out.push("```");
      continue;
    }
    if (fenced) {
      out.push(line);
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      out.push("───");
      continue;
    }
    const heading = /^\s*#{1,6}\s+(.*)$/.exec(line);
    if (heading) {
      out.push(`**${heading[1].trim()}**`);
      continue;
    }
    line = line.replace(/^\s*>\s?/, "");
    line = line.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_match, alt: string, url: string) => alt || url);
    line = line.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_match, label: string, url: string) =>
      label === url ? label : `${label} (${url})`,
    );
    out.push(line);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

// A fenced block wider than this wraps inside a Signal bubble on a phone; it
// goes out as an attachment instead, where the client never rewraps it.
export const INLINE_CODE_WIDTH = 42;
export const INLINE_CODE_LINES = 24;

export type ReplyPart =
  | { kind: "text"; text: string }
  | { kind: "file"; name: string; content: string };

const CODE_EXTENSIONS: Record<string, string> = {
  ts: "ts",
  typescript: "ts",
  tsx: "tsx",
  js: "js",
  javascript: "js",
  jsx: "jsx",
  py: "py",
  python: "py",
  sh: "sh",
  bash: "sh",
  zsh: "sh",
  shell: "sh",
  json: "json",
  yaml: "yml",
  yml: "yml",
  diff: "diff",
  patch: "diff",
  md: "md",
  markdown: "md",
  html: "html",
  css: "css",
  sql: "sql",
  go: "go",
  rs: "rs",
  rust: "rs",
  nix: "nix",
  toml: "toml",
  xml: "xml",
  csv: "csv",
};

function codeExtension(lang: string): string {
  return CODE_EXTENSIONS[lang.toLowerCase()] ?? "txt";
}

function tooWide(code: string, width: number, maxLines: number): boolean {
  const lines = code.split("\n");
  if (lines.length > maxLines) return true;
  return lines.some((line) => line.length > width);
}

export function planReply(
  markdown: string,
  width = INLINE_CODE_WIDTH,
  maxLines = INLINE_CODE_LINES,
): ReplyPart[] {
  const parts: ReplyPart[] = [];
  const prose: string[] = [];
  const flushProse = () => {
    const text = toSignal(prose.join("\n"));
    prose.length = 0;
    if (text) parts.push({ kind: "text", text });
  };
  let fenced = false;
  let lang = "";
  let code: string[] = [];
  let blockNumber = 0;
  for (const line of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    const fence = /^\s*```(.*)$/.exec(line);
    if (fence && !fenced) {
      fenced = true;
      lang = fence[1].trim().split(/\s+/)[0] ?? "";
      code = [];
      continue;
    }
    if (fence && fenced) {
      const content = code.join("\n");
      if (tooWide(content, width, maxLines)) {
        flushProse();
        blockNumber += 1;
        parts.push({ kind: "file", name: `code-${blockNumber}.${codeExtension(lang)}`, content: `${content}\n` });
      } else {
        prose.push("```", ...code, "```");
      }
      fenced = false;
      code = [];
      continue;
    }
    if (fenced) code.push(line);
    else prose.push(line);
  }
  if (fenced) prose.push("```", ...code, "```");
  flushProse();
  return parts;
}

export function splitMessage(text: string, limit = MESSAGE_LIMIT): string[] {
  if (text.length <= limit) return [text];
  const chunks: string[] = [];
  let current = "";
  const flush = () => {
    if (current.trim()) chunks.push(current.trim());
    current = "";
  };
  for (const block of text.split(/\n{2,}/)) {
    const candidate = current ? `${current}\n\n${block}` : block;
    if (candidate.length <= limit) {
      current = candidate;
      continue;
    }
    flush();
    if (block.length <= limit) {
      current = block;
      continue;
    }
    chunks.push(...wrapBlock(block, limit));
  }
  flush();
  if (chunks.length <= 1) return chunks.length ? chunks : [""];
  return chunks.map((chunk, index) => `(${index + 1}/${chunks.length})\n${chunk}`);
}

function wrapBlock(block: string, limit: number): string[] {
  const pieces: string[] = [];
  let current = "";
  for (const line of block.split("\n")) {
    const candidate = current ? `${current}\n${line}` : line;
    if (candidate.length <= limit) {
      current = candidate;
      continue;
    }
    if (current) {
      pieces.push(current);
      current = "";
    }
    let rest = line;
    while (rest.length > limit) {
      let cut = rest.lastIndexOf(" ", limit);
      if (cut <= 0) cut = limit;
      pieces.push(rest.slice(0, cut));
      rest = rest.slice(cut).replace(/^ /, "");
    }
    current = rest;
  }
  if (current) pieces.push(current);
  return pieces;
}

export function safeFilename(name: string): string {
  const base = (name.split(/[/\\]/).pop() ?? "").replace(/[\u0000-\u001f\u007f]/g, "").replace(/^\.+/, "").trim();
  const cleaned = base.replace(/[\\/:*?"<>|]/g, "_").slice(0, 120).trim();
  return cleaned || "attachment";
}
