#!/usr/bin/env node

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PORT = 9222;
const WS_URL = `ws://127.0.0.1:${PORT}/session`;
const PROFILE_DIR = path.join(
  process.env.LOCALAPPDATA ??
    process.env.XDG_DATA_HOME ??
    path.join(os.homedir(), ".local", "share"),
  "librewolf-agent",
);
const LOCK_PATH = path.join(PROFILE_DIR, "launch.lock");
const LOCK_STALE_MS = 20_000;
const MAX_LINKS = 100;

// --no-remote keeps the agent profile isolated from any personal LibreWolf instance
const LAUNCH_ARGS = [
  "--profile",
  PROFILE_DIR,
  "--no-remote",
  ...(process.platform === "linux" ? ["--class", "librewolf-agent"] : []),
  "--remote-debugging-port",
  String(PORT),
];

type SearchResult = { url: string; title: string; snippet: string };
type PageResult = { text: string; links: [string, string][] };
type BidiTask = { url: string; expression: string };
type BidiMessage = {
  id?: number;
  type?: string;
  message?: string;
  result?: {
    context?: string;
    type?: string;
    result?: { value?: string };
    exceptionDetails?: { text?: string };
  };
};

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function browser_connect(): Promise<WebSocket | null> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ws: WebSocket | null) => {
      if (settled) return;
      settled = true;
      resolve(ws);
    };
    const ws = new WebSocket(WS_URL);
    ws.onopen = () => done(ws);
    ws.onerror = () => done(null);
    ws.onclose = () => done(null);
  });
}

function browser_find_binary(): string {
  if (process.platform === "win32") {
    const defaultPath = path.join(
      process.env.ProgramFiles ?? "C:\\Program Files",
      "LibreWolf",
      "librewolf.exe",
    );
    const onPath = (process.env.PATH ?? "")
      .split(";")
      .some((dir) => fs.existsSync(path.join(dir, "librewolf.exe")));
    if (!onPath && fs.existsSync(defaultPath)) return defaultPath;
  }
  return "librewolf";
}

function browser_lock_is_stale(): boolean {
  try {
    const age = Date.now() - fs.statSync(LOCK_PATH).mtimeMs;
    if (age > LOCK_STALE_MS) return true;
    const pid = Number(fs.readFileSync(LOCK_PATH, "utf8").trim());
    if (!Number.isInteger(pid) || pid <= 0) return age > 1000;
    try {
      process.kill(pid, 0);
      return false;
    } catch (err: unknown) {
      return (err as NodeJS.ErrnoException).code === "ESRCH";
    }
  } catch {
    return true;
  }
}

async function browser_open(): Promise<WebSocket> {
  const existing = await browser_connect();
  if (existing) return existing;

  fs.mkdirSync(PROFILE_DIR, { recursive: true });

  for (let attempt = 0; attempt < 40; attempt++) {
    let lockFd: number | null = null;
    try {
      lockFd = fs.openSync(LOCK_PATH, "wx");
      fs.writeSync(lockFd, String(process.pid));
      fs.closeSync(lockFd);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      if (browser_lock_is_stale()) {
        fs.rmSync(LOCK_PATH, { force: true });
        continue;
      }
      await sleep(500);
      const ws = await browser_connect();
      if (ws) return ws;
      continue;
    }

    try {
      let ws = await browser_connect();
      if (ws) return ws;

      const bin = browser_find_binary();
      const child = spawn(bin, LAUNCH_ARGS, {
        detached: true,
        stdio: "ignore",
      });
      const spawnError = new Promise<never>((_, reject) => {
        child.once("error", (err: NodeJS.ErrnoException) => {
          reject(
            err.code === "ENOENT"
              ? new Error(
                  `LibreWolf not found (${bin}). Install LibreWolf or add it to PATH.`,
                )
              : err,
          );
        });
      });
      child.unref();

      for (let i = 0; i < 30; i++) {
        await Promise.race([sleep(500), spawnError]);
        ws = await browser_connect();
        if (ws) return ws;
      }
      throw new Error(`LibreWolf did not open port ${PORT}`);
    } finally {
      fs.rmSync(LOCK_PATH, { force: true });
    }
  }

  throw new Error(`Timed out waiting for LibreWolf on port ${PORT}`);
}

async function bidi_eval_tabs(
  ws: WebSocket,
  tasks: BidiTask[],
): Promise<PromiseSettledResult<string>[]> {
  let nextId = 0;
  const pending = new Map<
    number,
    { resolve: (m: BidiMessage) => void; reject: (err: Error) => void }
  >();

  const failPending = (reason: string) => {
    for (const entry of pending.values()) entry.reject(new Error(reason));
    pending.clear();
  };

  ws.onmessage = (event) => {
    const msg: BidiMessage = JSON.parse(String(event.data));
    if (msg.id === undefined) return;
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    entry.resolve(msg);
  };
  ws.onclose = () => failPending("LibreWolf WebSocket closed unexpectedly");
  ws.onerror = () => failPending("LibreWolf WebSocket error");

  const bidi_send = (method: string, params: object): Promise<BidiMessage> =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });

  // Gecko BiDi allows one active session per browser; retry until another CLI call finishes
  let session = await bidi_send("session.new", { capabilities: {} });
  for (let i = 0; i < 100 && session.type === "error"; i++) {
    await sleep(300);
    session = await bidi_send("session.new", { capabilities: {} });
  }
  if (session.type === "error") {
    ws.close();
    throw new Error(`BiDi: ${session.message} (restart LibreWolf)`);
  }

  try {
    return await Promise.allSettled(
      tasks.map(async ({ url, expression }) => {
        const created = await bidi_send("browsingContext.create", {
          type: "tab",
        });
        const context = created.result?.context;
        if (!context) {
          throw new Error(
            `browsingContext.create failed: ${created.message ?? "no context"}`,
          );
        }
        try {
          const nav = await bidi_send("browsingContext.navigate", {
            context,
            url,
            wait: "complete",
          });
          if (nav.type === "error") {
            throw new Error(`navigate failed: ${nav.message}`);
          }
          const evalRes = await bidi_send("script.evaluate", {
            expression,
            target: { context },
            awaitPromise: true,
          });
          if (
            evalRes.type === "error" ||
            evalRes.result?.type === "exception"
          ) {
            throw new Error(
              `eval: ${evalRes.message ?? evalRes.result?.exceptionDetails?.text}`,
            );
          }
          return evalRes.result?.result?.value ?? "";
        } finally {
          await bidi_send("browsingContext.close", { context }).catch(() => {});
        }
      }),
    );
  } finally {
    await bidi_send("session.end", {}).catch(() => {});
    ws.close();
  }
}

const DDG_EXTRACT = `JSON.stringify([...document.querySelectorAll(".result:not(.result--ad)")].map(r => {
  const a = r.querySelector(".result__a");
  return { url: new URL(a?.href ?? "", location.href).searchParams.get("uddg") ?? a?.href ?? "",
           title: a?.innerText ?? "", snippet: r.querySelector(".result__snippet")?.innerText ?? "" };
}))`;

// Firefox's JSON viewer only renders the raw body after its "Raw Data" tab is clicked
const PAGE_EXTRACT = `document.contentType.includes("json")
  ? (async () => {
    document.querySelector(".tabs-menu-item.rawdata a")?.click();
    for (let i = 0; i < 40 && !document.querySelector("pre.data"); i++) await new Promise(r => setTimeout(r, 50));
    return JSON.stringify({ text: document.querySelector("pre.data")?.textContent ?? document.body.innerText, links: [] });
  })()
  : JSON.stringify({
  text: document.body.innerText,
  links: [...new Map([...document.links]
    .filter(a => a.protocol.startsWith("http") && a.innerText.trim())
    .map(a => [a.href.split("#")[0], a.innerText.trim().replace(/\\s+/g, " ")])).entries()]
})`;

async function web_search(query: string, limit: number): Promise<void> {
  const ws = await browser_open();
  const [settled] = await bidi_eval_tabs(ws, [
    {
      url: `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`,
      expression: DDG_EXTRACT,
    },
  ]);
  if (settled.status === "rejected") throw settled.reason;

  const results: SearchResult[] = JSON.parse(settled.value || "[]");
  if (!results.length) {
    console.error("No results — check the LibreWolf window for a CAPTCHA.");
    process.exit(2);
  }
  for (const r of results.slice(0, limit)) {
    console.log(`${r.url}\n  ${r.title}\n  ${r.snippet}\n`);
  }
}

async function web_fetch_pages(urls: string[], max: number): Promise<void> {
  const ws = await browser_open();
  const settledList = await bidi_eval_tabs(
    ws,
    urls.map((url) => ({ url, expression: PAGE_EXTRACT })),
  );

  let hadError = false;
  for (let i = 0; i < urls.length; i++) {
    const url = urls[i];
    const settled = settledList[i];
    if (urls.length > 1) console.log(`=== ${url} ===`);

    if (settled.status === "rejected") {
      hadError = true;
      console.error(`error fetching ${url}: ${settled.reason}`);
      continue;
    }

    const { text, links }: PageResult = JSON.parse(settled.value);
    const body = text.replace(/\n\s*\n+/g, "\n").trim();
    const shownLinks = max ? links.slice(0, MAX_LINKS) : links;
    console.log(
      (max ? body.slice(0, max) : body) +
        (shownLinks.length
          ? "\n\n## Links\n" +
            shownLinks.map(([href, label]) => `${href}  ${label}`).join("\n")
          : ""),
    );
    if (body.length < 200) {
      console.error(
        `hint (${url}): page nearly empty; it may need login. Ask the user to sign in in the agent LibreWolf window, or try another URL.`,
      );
    }
    if (max && body.length > max) {
      console.error(
        `hint (${url}): text truncated at ${max} of ${body.length} chars; pass a larger max, or 0 for all and pipe through rg.`,
      );
    }
    if (shownLinks.length < links.length) {
      console.error(
        `hint (${url}): showing ${shownLinks.length} of ${links.length} links; pass max=0 for all.`,
      );
    }
  }
  if (hadError) process.exit(1);
}

const [cmd, ...rest] = process.argv.slice(2);

if (cmd === "ddgSearch" && rest[0]) {
  const limit = rest[1] !== undefined ? Number(rest[1]) : 8;
  if (!Number.isInteger(limit) || limit <= 0) {
    console.error("error: limit must be a positive integer");
    process.exit(1);
  }
  await web_search(rest[0], limit);
} else if (cmd === "fetchPage" && rest.length >= 1) {
  let max = 20_000;
  let urls = rest;
  if (rest.length >= 2 && /^\d+$/.test(rest[rest.length - 1])) {
    max = Number(rest[rest.length - 1]);
    urls = rest.slice(0, -1);
  }
  await web_fetch_pages(urls, max);
} else {
  console.error(
    "usage: node web.ts ddgSearch <query> [limit=8] | node web.ts fetchPage <url> [url2 ...] [max=20000, 0=all]\n" +
      "ddgSearch: url, title, snippet per result\n" +
      "fetchPage: opens URLs in parallel tabs; visible text (max chars), then '## Links' (url  label, first 100; max=0 for all)",
  );
  process.exit(1);
}
