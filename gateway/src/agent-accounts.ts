// Who each agent is signed in as, and how much of its subscription is left: asked of the agents'
// own CLIs (`omp usage`, `opencode auth list`) with the same environment the agents get, so keys
// from the settings count. Never returns a credential, only provider names and account labels.
import { spawn } from "node:child_process";
import type { AgentAccounts } from "../../shared/protocol.ts";
import { childEnv, commandExists } from "./config.ts";

/** Answers are kept this long: omp asks the providers, which rate-limit usage queries. */
const FRESH_MS = 60_000;

export class AgentAccountsService {
  private cache = new Map<string, AgentAccounts>();
  private pending = new Map<string, Promise<AgentAccounts>>();

  /** The answer for each agent it knows how to ask; `refresh` skips the cache. */
  async all(harnessIds: string[], refresh = false): Promise<AgentAccounts[]> {
    return Promise.all(harnessIds.filter((id) => ASK[id] && commandExists(id)).map((id) => this.get(id, refresh)));
  }

  /** After a sign-in or a key change. */
  forget(): void {
    this.cache.clear();
  }

  private get(harnessId: string, refresh: boolean): Promise<AgentAccounts> {
    const cached = this.cache.get(harnessId);
    if (cached && !refresh && Date.now() - cached.checkedAt < FRESH_MS) return Promise.resolve(cached);
    const running = this.pending.get(harnessId);
    if (running) return running;
    const job = ASK[harnessId]!()
      .catch((error: Error) => empty(harnessId, error.message))
      .then((answer) => {
        this.cache.set(harnessId, answer);
        this.pending.delete(harnessId);
        return answer;
      });
    this.pending.set(harnessId, job);
    return job;
  }
}

const ASK: Record<string, () => Promise<AgentAccounts>> = {
  async omp() {
    const out = empty("omp");
    const [accounts, usage] = await Promise.all([
      json(["omp", "usage", "accounts", "--json"]),
      json(["omp", "usage", "--json"]),
    ]);
    for (const a of (accounts?.accounts ?? []) as { provider: string; identityKey: string | null; orgName?: string }[]) {
      out.accounts.push({ provider: a.provider, label: a.orgName || a.identityKey || "signed in", kind: "login" });
    }
    for (const report of (usage?.reports ?? []) as Report[]) {
      out.plan ??= typeof report.metadata?.subscriptionPlan === "string" ? report.metadata.subscriptionPlan : null;
      for (const limit of report.limits ?? []) {
        out.limits.push({
          provider: report.provider,
          account: limit.scope?.accountId ?? null,
          label: limit.window?.label ? `${limit.label} · ${limit.window.label}` : limit.label,
          used: usedFraction(limit.amount),
          resetsAt: limit.window?.resetsAt ?? null,
          status: limit.status ?? "unknown",
        });
      }
    }
    // Keys from the settings, which omp reads from the environment.
    for (const [name, provider] of KEY_PROVIDERS) if (childEnv()[name]) out.accounts.push({ provider, label: name, kind: "key" });
    if (!accounts && !usage) out.error = "omp didn't answer";
    return out;
  },

  async opencode() {
    const out = empty("opencode");
    // --standalone: a private server with this environment, not a background one started elsewhere.
    const list = (await json(["opencode", "auth", "list", "--format", "json", "--standalone"])) as
      | { id: string; name: string; connections: ({ type: "credential"; label: string } | { type: "env"; name: string })[] }[]
      | null;
    if (!list) return { ...out, error: "opencode didn't answer" };
    for (const integration of list) {
      for (const c of integration.connections) {
        out.accounts.push(
          c.type === "env"
            ? { provider: integration.name, label: c.name, kind: "key" }
            : { provider: integration.name, label: c.label || "signed in", kind: "login" },
        );
      }
    }
    return out;
  },
};

const KEY_PROVIDERS: [string, string][] = [
  ["ANTHROPIC_API_KEY", "anthropic"],
  ["OPENAI_API_KEY", "openai"],
  ["GEMINI_API_KEY", "google"],
  ["GOOGLE_API_KEY", "google"],
  ["OPENROUTER_API_KEY", "openrouter"],
  ["GROQ_API_KEY", "groq"],
  ["XAI_API_KEY", "xai"],
  ["MISTRAL_API_KEY", "mistral"],
  ["DEEPSEEK_API_KEY", "deepseek"],
];

interface Report {
  provider: string;
  metadata?: Record<string, unknown>;
  limits?: {
    label: string;
    scope?: { accountId?: string };
    window?: { label?: string; resetsAt?: number };
    amount: { used?: number; limit?: number; usedFraction?: number; remainingFraction?: number; unit?: string };
    status?: "ok" | "warning" | "exhausted" | "unknown";
  }[];
}

/** As omp works it out itself. */
function usedFraction(a: NonNullable<Report["limits"]>[number]["amount"]): number | null {
  if (a.usedFraction !== undefined) return a.usedFraction;
  if (a.used !== undefined && a.limit) return a.used / a.limit;
  if (a.unit === "percent" && a.used !== undefined) return a.used / 100;
  if (a.remainingFraction !== undefined) return Math.max(0, 1 - a.remainingFraction);
  return null;
}

function empty(harnessId: string, error: string | null = null): AgentAccounts {
  return { harnessId, accounts: [], limits: [], plan: null, error, checkedAt: Date.now() };
}

/** Run a CLI and parse its JSON output; null if it fails. */
function json([cmd, ...args]: string[]): Promise<any> {
  return new Promise((resolve) => {
    const child = spawn(cmd!, args, { stdio: ["ignore", "pipe", "ignore"], env: childEnv(), timeout: 45_000 });
    let out = "";
    child.stdout.on("data", (c: Buffer) => (out += c.toString()));
    child.once("error", () => resolve(null));
    child.once("close", () => {
      try {
        resolve(JSON.parse(out.slice(out.search(/[[{]/))));
      } catch {
        resolve(null);
      }
    });
  });
}
