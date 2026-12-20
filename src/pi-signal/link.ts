// Links this machine as a secondary device of the Signal account the bridge
// uses. The link request expires after about a minute, so instead of printing
// one QR that is stale by the time it is scanned, this renews the request and
// serves a page that always shows the current code.

import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "./repo.ts";

const repo = repoRoot();
const stateDir = join(repo, ".pi", "signal");
const dataDir = join(stateDir, "signal-cli");
const tmpDir = join(stateDir, "tmp");
const qrFile = join(stateDir, "link-qr.png");
const configFile = join(repo, "src", "pi-signal", "config.json");

const signalCli = process.env.PI_SIGNAL_CLI ?? "signal-cli";
const qrencode = process.env.PI_SIGNAL_QRENCODE ?? "qrencode";
const deviceName = process.env.PI_SIGNAL_DEVICE ?? "pi-signal";
const port = Number(process.env.PI_SIGNAL_QR_PORT ?? "47811");

const PAGE = `<!doctype html>
<meta charset="utf-8">
<title>pi-signal link</title>
<style>
  body { background: #111; color: #eee; font: 15px -apple-system, sans-serif; text-align: center; padding: 24px; }
  h3 { font-weight: 500; margin: 0 0 4px; }
  p { color: #888; margin: 0 0 18px; }
  img { background: #fff; padding: 16px; border-radius: 8px; }
</style>
<h3>Scan with Signal → Settings → Linked devices</h3>
<p>This page renews the code when it expires; scan whatever is on screen.</p>
<img id="q" src="qr.png">
<script>
  setInterval(() => { document.getElementById("q").src = "qr.png?" + Date.now(); }, 1000);
</script>
`;

function childEnv(): NodeJS.ProcessEnv {
  // The JVM extracts libsignal into java.io.tmpdir, which a sandboxed run can
  // redirect here instead of the system temp directory.
  return { ...process.env, _JAVA_OPTIONS: `-Djava.io.tmpdir=${tmpDir}` };
}

function makeQr(uri: string): void {
  const qr = spawnSync(qrencode, ["-s", "10", "-m", "4", "-l", "M", "-o", qrFile, uri], { encoding: "utf8" });
  if (qr.status !== 0) throw new Error(`qrencode failed: ${qr.stderr || qr.stdout || qr.status}`);
}

function linkOnce(): Promise<{ uri: string; success: boolean; output: string }> {
  return new Promise((resolveAttempt) => {
    const child = spawn(signalCli, ["--data-dir", dataDir, "link", "-n", deviceName], {
      env: childEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let uri = "";
    const onData = (chunk: Buffer) => {
      const text = chunk.toString();
      output += text;
      const match = /sgnl:\/\/linkdevice\S+/.exec(output);
      if (match && !uri) {
        uri = match[0];
        try {
          makeQr(uri);
          console.log(`link request issued; open http://localhost:${port}/ and scan the QR`);
        } catch (error) {
          console.error(error instanceof Error ? error.message : String(error));
        }
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("error", (error) => {
      output += String(error);
      resolveAttempt({ uri, success: false, output });
    });
    child.on("exit", (code) => {
      const timedOut = /Link request timed out/i.test(output);
      resolveAttempt({ uri, success: code === 0 && !timedOut, output });
    });
  });
}

function accounts(): unknown {
  const result = spawnSync(signalCli, ["--data-dir", dataDir, "-o", "json", "listAccounts"], {
    env: childEnv(),
    encoding: "utf8",
  });
  const text = (result.stdout ?? "").trim();
  const json = text.slice(text.indexOf("["));
  try {
    return JSON.parse(json);
  } catch {
    return text;
  }
}

async function main(): Promise<void> {
  mkdirSync(tmpDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const server = createServer((request, response) => {
    if (request.url === "/" || request.url?.startsWith("/?")) {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(PAGE);
      return;
    }
    if (request.url?.startsWith("/qr.png")) {
      try {
        const png = readFileSync(qrFile);
        response.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" });
        response.end(png);
        return;
      } catch {
        response.writeHead(503, { "cache-control": "no-store" });
        response.end("no code yet");
        return;
      }
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((ready) => server.listen(port, "127.0.0.1", ready));
  console.log(`QR page: http://localhost:${port}/`);

  let attempt = 0;
  for (;;) {
    attempt += 1;
    const result = await linkOnce();
    if (result.success) {
      const list = accounts();
      writeFileSync(join(stateDir, "linked.json"), JSON.stringify(list, null, 2) + "\n");
      const first = Array.isArray(list) ? (list[0] as { number?: string; aci?: string } | undefined) : undefined;
      if (first?.number && first?.aci && !existsSync(configFile)) {
        writeFileSync(
          configFile,
          JSON.stringify({ account: first.number, aci: first.aci, allow: [first.aci], maxBytes: 52428800 }, null, 2) + "\n",
        );
        console.log(`wrote ${configFile}`);
      }
      console.log(`linked. accounts:\n${JSON.stringify(list, null, 2)}`);
      server.close();
      return;
    }
    if (!/Link request timed out/i.test(result.output)) {
      console.error(result.output.trim());
      server.close();
      process.exitCode = 1;
      return;
    }
    console.log(`link request ${attempt} expired; renewing`);
  }
}

void main();
