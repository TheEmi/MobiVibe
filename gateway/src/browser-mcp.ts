// Browser tools for the agents, as an MCP server on stdio: the gateway hands it to every session,
// so an agent can open the app it's building in a headless Chromium, click through it, check what
// it shows, and keep screenshots and videos of it. Captures land in the session's captures folder
// (the gateway shows them in the chat); screenshots also go back to the agent, so it sees the page.
//
//   node browser-mcp.ts --dir <captures folder> [--chromium <path>]
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hostname, networkInterfaces } from "node:os";
import { createInterface } from "node:readline";
import puppeteer, { type Browser, type Page } from "puppeteer-core";

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const DIR = arg("dir");
const CHROMIUM = arg("chromium") ?? process.env.MOBIVIBE_CHROMIUM ?? "chromium";
/** ask = only when the user asks for one; auto = when the agent thinks it helps (Settings → Agents). */
const MODE = arg("mode") === "auto" ? "auto" : "ask";
/** local = only pages on this machine (dev servers); any = any website too (Settings → Agents). */
const SITES = arg("sites") === "any" ? "any" : "local";
const WHEN =
  MODE === "ask"
    ? "Only use this when the user asks for a screenshot, a video or a browser test of the app. Don't use it on your own to check your work. "
    : "Use it when seeing the page really helps (a UI change you can't check otherwise, a flow to test), not after every small change: each screenshot adds to the conversation's size and cost. ";
/** The longest side of the images the agent gets back (the saved files keep full size). */
const AGENT_PX = 1024;
if (!DIR) {
  console.error("usage: browser-mcp.ts --dir <captures folder>");
  process.exit(2);
}

/** What a capture's sidecar file says; the gateway reads these. */
interface CaptureMeta {
  id: string;
  kind: "screenshot" | "video";
  title: string;
  url: string;
  /** Files of this capture, in the captures folder: the video or screenshot, then any more shots. */
  files: string[];
  steps: { step: string; ok: boolean; note?: string }[];
  passed: boolean;
  consoleErrors: string[];
  at: string;
}

type Step =
  | { goto: string }
  | { click: string }
  | { type: string; into?: string }
  | { press: string }
  | { wait: number }
  | { waitFor: string }
  | { scroll: number }
  | { expect: string }
  | { expectNot: string }
  | { screenshot: string };

const STEPS_SCHEMA = {
  type: "array",
  description:
    'Steps to run in order, each an object with one key: {"click": target}, {"type": "text", "into": target}, ' +
    '{"press": "Enter"}, {"wait": ms}, {"waitFor": target}, {"scroll": pixels}, {"goto": url}, ' +
    '{"expect": target} (fails the run if missing), {"expectNot": target}, {"screenshot": "label"}. ' +
    'A target is a CSS selector or "text=Visible text".',
  items: { type: "object" },
};

const COMMON = {
  url: {
    type: "string",
    description:
      "Page to open, e.g. http://localhost:5173 (the dev server on this machine)" +
      (SITES === "local" ? ". Only pages on this machine can be opened." : ""),
  },
  steps: STEPS_SCHEMA,
  title: { type: "string", description: "What this shows, e.g. 'Login form with a wrong password' (shown to the user)" },
  device: { type: "string", enum: ["desktop", "phone"], description: "Window size: desktop 1280×800 (default) or phone 390×844" },
};

const TOOLS = [
  {
    name: "browser_screenshot",
    description:
      WHEN +
      "Open a page in a headless browser, optionally run steps (click, type, expect...), and take a screenshot. " +
      "Use it to check UI you built, and to show the user. You get the screenshot back, plus each step's result, " +
      "console errors and failed requests. The user sees it in the chat.",
    inputSchema: {
      type: "object",
      properties: { ...COMMON, fullPage: { type: "boolean", description: "The whole page, not only the window" } },
      required: ["url"],
    },
  },
  {
    name: "browser_record",
    description:
      WHEN +
      "Record a video of using a page in a headless browser: open it, run the steps at a watchable pace, and save an " +
      "MP4 the user can watch in the chat, like a test run. Use it to demonstrate or test a flow (sign up, checkout...). " +
      "Any failing step or expect is reported. You get the final screenshot back.",
    inputSchema: { type: "object", properties: COMMON, required: ["url", "steps"] },
  },
];

// ---- MCP over stdio (newline-delimited JSON-RPC) ----------------------------

const send = (msg: unknown) => process.stdout.write(JSON.stringify(msg) + "\n");

createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  let msg: { id?: number | string; method?: string; params?: any };
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  void handle(msg).then(
    (result) => msg.id !== undefined && result !== undefined && send({ jsonrpc: "2.0", id: msg.id, result }),
    (error: Error) => msg.id !== undefined && send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: error.message } }),
  );
});

async function handle(msg: { id?: number | string; method?: string; params?: any }): Promise<unknown> {
  switch (msg.method) {
    case "initialize":
      return {
        protocolVersion: msg.params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "mobivibe-browser", version: "1.0.0" },
      };
    case "tools/list":
      return { tools: TOOLS };
    case "tools/call":
      return callTool(msg.params?.name, msg.params?.arguments ?? {}).catch((error: Error) => ({
        content: [{ type: "text", text: `The browser failed: ${error.message}` }],
        isError: true,
      }));
    case "ping":
      return {};
    default:
      if (msg.id === undefined) return undefined; // a notification
      throw new Error(`Unknown method ${msg.method}`);
  }
}

// ---- the tools ---------------------------------------------------------------

let browser: Browser | null = null;

async function getBrowser(): Promise<Browser> {
  if (browser?.connected) return browser;
  const args = ["--disable-dev-shm-usage", "--hide-scrollbars", "--mute-audio"];
  try {
    browser = await puppeteer.launch({ executablePath: CHROMIUM, headless: true, args });
  } catch {
    // Chromium's sandbox needs user namespaces (or not running as root): without them, run unsandboxed.
    browser = await puppeteer.launch({ executablePath: CHROMIUM, headless: true, args: ["--no-sandbox", ...args] });
  }
  return browser;
}

// ---- which pages may be opened ---------------------------------------------

/** This machine's own addresses: dev servers print their network address too. */
function ownAddresses(): Set<string> {
  const out = new Set(["localhost", "0.0.0.0", "::1", "::", hostname().toLowerCase()]);
  for (const list of Object.values(networkInterfaces())) for (const i of list ?? []) out.add(i.address.toLowerCase());
  return out;
}
const OWN = ownAddresses();

/** Cloud metadata services and other link-local addresses: never, whatever the setting. */
function forbiddenHost(host: string): boolean {
  return (
    /^169\.254\./.test(host) ||
    /^fe80:/i.test(host) ||
    /^fd00:ec2::/i.test(host) ||
    host === "metadata.google.internal" ||
    host === "metadata"
  );
}

function localHost(host: string): boolean {
  return OWN.has(host) || host.endsWith(".localhost") || /^127\./.test(host);
}

/** Why a page may not be opened, or null when it may. */
function refuse(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return `not a URL: ${url}`;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return `only http:// and https:// pages can be opened, not ${parsed.protocol}`;
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (forbiddenHost(host)) return `${host} can't be opened`;
  if (SITES === "local" && !localHost(host)) {
    return `only pages on this machine can be opened (${host} isn't); the user can allow other sites in MobiVibe's settings`;
  }
  return null;
}

/** Enforce the rules on everything the page loads and every navigation it makes (links, redirects). */
async function guard(page: Page, blocked: string[]): Promise<void> {
  await page.setRequestInterception(true);
  page.on("request", (req) => {
    const url = req.url();
    if (/^(data|blob):/.test(url)) return void req.continue();
    let why: string | null;
    if (req.isNavigationRequest()) why = refuse(url);
    else {
      // What a page loads (scripts, fonts, APIs) may come from anywhere, except local files and metadata services.
      try {
        const u = new URL(url);
        why = !/^(https?|wss?):$/.test(u.protocol) ? `${u.protocol} isn't allowed` : forbiddenHost(u.hostname.replace(/^\[|\]$/g, "")) ? "blocked" : null;
      } catch {
        why = "not a URL";
      }
    }
    if (why) {
      blocked.push(`${why}: ${url.slice(0, 200)}`);
      void req.abort("blockedbyclient");
    } else void req.continue();
  });
}

async function callTool(name: string, args: Record<string, unknown>) {
  if (name !== "browser_screenshot" && name !== "browser_record") throw new Error(`Unknown tool ${name}`);
  const url = String(args.url ?? "");
  const no = refuse(url);
  if (no) throw new Error(no);
  const steps = Array.isArray(args.steps) ? (args.steps as Step[]) : [];
  const phone = args.device === "phone";
  const record = name === "browser_record";
  const id = `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
  mkdirSync(DIR!, { recursive: true });

  const meta: CaptureMeta = {
    id,
    kind: record ? "video" : "screenshot",
    title: String(args.title ?? "") || url,
    url,
    files: [],
    steps: [],
    passed: true,
    consoleErrors: [],
    at: new Date().toISOString(),
  };
  const shots: Shot[] = [];

  const page = await (await getBrowser()).newPage();
  // Blocked loads are reported with the page's errors, so the agent sees why.
  await guard(page, meta.consoleErrors);
  try {
    await page.setViewport(
      phone ? { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true } : { width: 1280, height: 800 },
    );
    page.on("console", (m) => m.type() === "error" && meta.consoleErrors.push(m.text().slice(0, 500)));
    page.on("pageerror", (e) => meta.consoleErrors.push(String((e as Error).message ?? e).slice(0, 500)));
    page.on("requestfailed", (r) => meta.consoleErrors.push(`${r.failure()?.errorText ?? "failed"}: ${r.url()}`.slice(0, 500)));
    page.on("response", (r) => r.status() >= 400 && meta.consoleErrors.push(`HTTP ${r.status()}: ${r.url()}`.slice(0, 500)));

    let recorder: Awaited<ReturnType<Page["screencast"]>> | null = null;
    const raw = join(DIR!, `${id}.rec.webm`);
    if (record) recorder = await page.screencast({ path: raw as `${string}.webm`, format: "webm" });
    const pace = () => (record ? sleep(600) : Promise.resolve());

    try {
      await page.goto(url, { waitUntil: "networkidle2", timeout: 30_000 });
      meta.steps.push({ step: `open ${url}`, ok: true });
    } catch (error) {
      meta.steps.push({ step: `open ${url}`, ok: false, note: (error as Error).message });
      meta.passed = false;
    }
    await pace();

    for (const step of meta.passed ? steps : []) {
      const label = describe(step);
      try {
        const note = await runStep(page, step, shots);
        meta.steps.push({ step: label, ok: true, ...(note ? { note } : {}) });
      } catch (error) {
        meta.steps.push({ step: label, ok: false, note: (error as Error).message.split("\n")[0] });
        meta.passed = false;
        break;
      }
      await pace();
    }

    const final = await grab(page, "final", args.fullPage === true && !record);
    if (recorder) {
      await sleep(400);
      await recorder.stop();
      meta.files.push(await toMp4(raw, id));
    }
    const shotName = `${id}.png`;
    writeFileSync(join(DIR!, shotName), final.png);
    meta.files.push(shotName);
    shots.forEach((s, i) => {
      const file = `${id}-${i + 1}.png`;
      writeFileSync(join(DIR!, file), s.png);
      meta.files.push(file);
    });
    shots.push(final);
  } finally {
    await page.close().catch(() => {});
  }
  // Browsers ask for /favicon.ico whether or not the app has one: not an error worth reporting.
  meta.consoleErrors = [...new Set(meta.consoleErrors)]
    // "Failed to load resource" repeats an HTTP line above, which has the address.
    .filter((e) => !/favicon\.ico$/.test(e) && !e.startsWith("Failed to load resource"))
    .slice(0, 30);
  // The sidecar last: the gateway shows a capture once it appears.
  writeFileSync(join(DIR!, `${id}.json`), JSON.stringify(meta, null, 2));

  const report = [
    `${record ? "Recorded a video" : "Took a screenshot"} of ${url}${meta.passed ? "" : " — a step FAILED"}. The user can see it in the chat.`,
    ...meta.steps.map((s, i) => `${i + 1}. ${s.ok ? "ok" : "FAILED"}  ${s.step}${s.note ? ` — ${s.note}` : ""}`),
    meta.consoleErrors.length ? `Console errors and failed requests:\n${meta.consoleErrors.map((e) => `- ${e}`).join("\n")}` : "No console errors.",
  ].join("\n");
  return {
    content: [
      { type: "text", text: report },
      // The agent sees the page, small (images cost tokens for the rest of the conversation): the
      // last two shots it asked for, and the final one.
      ...shots.slice(-3).map((s) => ({ type: "image", data: s.small, mimeType: s.mime })),
    ],
    isError: !meta.passed,
  };
}

/**
 * Chromium records VP9, which phones (iPhones above all) don't all play: make an H.264 MP4 of it.
 * Keeps the WebM if ffmpeg can't.
 */
async function toMp4(raw: string, id: string): Promise<string> {
  const mp4 = join(DIR!, `${id}.mp4`);
  const ok = await new Promise<boolean>((resolve) => {
    const ff = spawn("ffmpeg", ["-v", "error", "-y", "-i", raw, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "veryfast", "-crf", "26", "-movflags", "+faststart", "-vf", "scale=w='min(iw,1280)':h='min(ih,1280)':force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2", mp4], { stdio: "ignore" });
    ff.once("error", () => resolve(false));
    ff.once("close", (code) => resolve(code === 0));
  });
  if (ok) {
    rmSync(raw, { force: true });
    return `${id}.mp4`;
  }
  renameSync(raw, join(DIR!, `${id}.webm`));
  return `${id}.webm`;
}

/** `text=Sign in` → Puppeteer's text selector; anything else is CSS. */
function target(t: string): string {
  return t.startsWith("text=") ? `::-p-text(${t.slice(5)})` : t;
}

interface Shot {
  label: string;
  /** Full size, saved for the user. */
  png: Uint8Array;
  /** A small copy (base64), for the agent. */
  small: string;
  mime: string;
}

/** A screenshot at full size for the user, and a small one for the agent. */
async function grab(page: Page, label: string, fullPage = false): Promise<Shot> {
  const png = (await page.screenshot({ type: "png", fullPage })) as Uint8Array;
  return { label, png, ...(await shrink(png)) };
}

/** The agent's copy: a JPEG at most AGENT_PX on its longest side (ffmpeg), or the PNG without it. */
function shrink(png: Uint8Array): Promise<{ small: string; mime: string }> {
  return new Promise((resolve) => {
    const fallback = { small: Buffer.from(png).toString("base64"), mime: "image/png" };
    const ff = spawn(
      "ffmpeg",
      ["-v", "error", "-f", "png_pipe", "-i", "pipe:0", "-vf", `scale=${AGENT_PX}:${AGENT_PX}:force_original_aspect_ratio=decrease`, "-q:v", "5", "-f", "mjpeg", "pipe:1"],
      { stdio: ["pipe", "pipe", "ignore"] },
    );
    const out: Buffer[] = [];
    ff.stdout.on("data", (c: Buffer) => out.push(c));
    ff.once("error", () => resolve(fallback));
    ff.once("close", (code) => resolve(code === 0 && out.length ? { small: Buffer.concat(out).toString("base64"), mime: "image/jpeg" } : fallback));
    ff.stdin.on("error", () => {});
    ff.stdin.end(png);
  });
}

async function runStep(page: Page, step: Step, shots: Shot[]): Promise<string | void> {
  if ("goto" in step) {
    const no = refuse(String(step.goto));
    if (no) throw new Error(no);
    await page.goto(step.goto, { waitUntil: "networkidle2", timeout: 30_000 });
  } else if ("click" in step) {
    const el = await page.waitForSelector(target(step.click), { visible: true, timeout: 5000 });
    await el!.click();
    await settle(page);
  } else if ("type" in step) {
    if (step.into) await (await page.waitForSelector(target(step.into), { visible: true, timeout: 5000 }))!.click();
    await page.keyboard.type(String(step.type), { delay: 25 });
  } else if ("press" in step) {
    await page.keyboard.press(step.press as Parameters<Page["keyboard"]["press"]>[0]);
    await settle(page);
  } else if ("wait" in step) {
    await sleep(Math.min(Number(step.wait) || 0, 15_000));
  } else if ("waitFor" in step) {
    await page.waitForSelector(target(step.waitFor), { visible: true, timeout: 10_000 });
  } else if ("scroll" in step) {
    await page.evaluate((y) => window.scrollBy({ top: y, behavior: "instant" as ScrollBehavior }), Number(step.scroll) || 0);
  } else if ("expect" in step) {
    const el = await page.waitForSelector(target(step.expect), { visible: true, timeout: 5000 }).catch(() => null);
    if (!el) throw new Error(`expected ${step.expect}, not on the page`);
  } else if ("expectNot" in step) {
    if (await page.$(target(step.expectNot))) throw new Error(`${step.expectNot} is on the page`);
  } else if ("screenshot" in step) {
    shots.push(await grab(page, String(step.screenshot)));
  } else {
    throw new Error(`unknown step ${JSON.stringify(step)}`);
  }
}

/** After a click or key: let navigation or rendering finish, briefly. */
async function settle(page: Page): Promise<void> {
  await Promise.race([page.waitForNetworkIdle({ idleTime: 300, timeout: 3000 }).catch(() => {}), sleep(3000)]);
}

function describe(step: Step): string {
  const [key, value] = Object.entries(step)[0] ?? ["?", ""];
  if (key === "type") return `type "${value}"${(step as { into?: string }).into ? ` into ${(step as { into?: string }).into}` : ""}`;
  return `${key} ${typeof value === "string" ? value : JSON.stringify(value)}`;
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

process.stdin.on("end", () => void browser?.close().finally(() => process.exit(0)));
