// Git accounts for the agents, from the settings: who commits, signing in to GitHub (or GitHub
// Enterprise) with the GitHub CLI, an SSH key, and HTTPS tokens for self-hosted servers (GitLab,
// Gitea, Forgejo...). Everything lands where git itself looks, in the gateway user's home, so
// every agent and terminal uses it.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { appendFile, readFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import type { GitAccounts, GitHubLogin } from "../../shared/protocol.ts";
import { commandExists } from "./config.ts";

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** A host name, optionally with a port: no scheme, no path, nothing a command line could misread. */
const HOST = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/i;

export class GitAccountsService {
  private login: ChildProcess | null = null;
  private pending: GitHubLogin | null = null;

  private get home(): string {
    return homedir();
  }

  private get sshKey(): string {
    return join(this.home, ".ssh", "id_ed25519");
  }

  async status(): Promise<GitAccounts> {
    const [name, email] = await Promise.all([
      run("git", ["config", "--global", "user.name"]),
      run("git", ["config", "--global", "user.email"]),
    ]);
    const pub = `${this.sshKey}.pub`;
    return {
      name: name.stdout.trim(),
      email: email.stdout.trim(),
      gh: commandExists("gh"),
      github: commandExists("gh") ? await this.githubAccounts() : [],
      githubLogin: this.pending,
      sshKey: existsSync(pub) ? readFileSync(pub, "utf8").trim() : null,
      knownHosts: await this.knownHosts(),
      tokens: await this.tokenHosts(),
    };
  }

  async setIdentity(name: string, email: string): Promise<void> {
    if (name.trim()) await must("git", ["config", "--global", "user.name", name.trim()]);
    if (email.trim()) await must("git", ["config", "--global", "user.email", email.trim()]);
  }

  /** Start a device sign-in; resolves once GitHub's code and page are known. */
  async githubLogin(host = "github.com"): Promise<GitHubLogin> {
    host = checkHost(host || "github.com");
    if (!commandExists("gh")) throw new Error("The GitHub CLI (gh) isn't installed on the server");
    this.login?.kill();
    const child = spawn(
      "gh",
      ["auth", "login", "--hostname", host, "--git-protocol", "https", "--web", "--skip-ssh-key"],
      // No browser on the server: the page opens on your device instead.
      { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GH_BROWSER: "true", BROWSER: "true", GH_PROMPT_DISABLED: "1" } },
    );
    this.login = child;
    let out = "";
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error(tidy(out) || "GitHub didn't answer"));
      }, 20_000);
      const onData = (chunk: Buffer) => {
        out += chunk.toString();
        const code = /code:?\s*\(?([A-Z0-9]{4}-[A-Z0-9]{4})/.exec(out)?.[1];
        const url = /(https:\/\/\S+\/login\/device)/.exec(out)?.[1];
        if (code && url && !this.pending) {
          clearTimeout(timer);
          this.pending = { host, code, url };
          resolve(this.pending);
        }
      };
      child.stdout!.on("data", onData);
      child.stderr!.on("data", onData);
      child.once("exit", (exitCode) => {
        clearTimeout(timer);
        if (this.login === child) {
          this.login = null;
          this.pending = null;
        }
        if (exitCode === 0) {
          // Let git use the login for https remotes.
          void run("gh", ["auth", "setup-git", "--hostname", host]);
          resolve({ host, code: "", url: "" });
        } else reject(new Error(tidy(out) || `gh auth login exited with code ${exitCode}`));
      });
    });
  }

  cancelGithubLogin(): void {
    this.login?.kill();
    this.login = null;
    this.pending = null;
  }

  async githubLogout(host: string, user: string): Promise<void> {
    await must("gh", ["auth", "logout", "--hostname", checkHost(host), "--user", user]);
  }

  /** Make the SSH key the agents use (ed25519, no passphrase), if there isn't one. */
  async createSshKey(): Promise<void> {
    if (existsSync(this.sshKey)) return;
    mkdirSync(join(this.home, ".ssh"), { recursive: true, mode: 0o700 });
    await must("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", `mobivibe@${hostname()}`, "-f", this.sshKey]);
  }

  /**
   * Trust a server's SSH host key, so the first clone doesn't stop at "Host key verification
   * failed" with no one to answer. Returns the fingerprints to compare with the server's.
   */
  async trustHost(input: string): Promise<string[]> {
    const [host, port] = checkHost(input).split(":") as [string, string | undefined];
    const scan = await run("ssh-keyscan", ["-T", "8", ...(port ? ["-p", port] : []), host]);
    const lines = scan.stdout.split("\n").filter((l) => l && !l.startsWith("#"));
    if (!lines.length) throw new Error(`No SSH server answered at ${input}`);
    mkdirSync(join(this.home, ".ssh"), { recursive: true, mode: 0o700 });
    await appendFile(join(this.home, ".ssh", "known_hosts"), lines.join("\n") + "\n", { mode: 0o600 });
    const prints = await run("ssh-keygen", ["-lf", "-"], lines.join("\n"));
    return prints.stdout.trim().split("\n");
  }

  /** Save an HTTPS token for a self-hosted server, in git's own credential store. */
  async addToken(host: string, username: string, token: string): Promise<void> {
    host = checkHost(host);
    if (!username.trim() || /[\n=]/.test(username) || !token || /\s/.test(token)) throw new Error("Give a user name and a token");
    const helper = await run("git", ["config", "--global", "--get-all", "credential.helper"]);
    if (!helper.stdout.trim()) await must("git", ["config", "--global", "credential.helper", "store"]);
    await must("git", ["credential", "approve"], `protocol=https\nhost=${host}\nusername=${username.trim()}\npassword=${token}\n\n`);
  }

  async removeToken(host: string, username: string): Promise<void> {
    host = checkHost(host);
    await run("git", ["credential", "reject"], `protocol=https\nhost=${host}\nusername=${username}\n\n`);
  }

  shutdown(): void {
    this.login?.kill();
  }

  // ---- reading the state ---------------------------------------------------

  private async githubAccounts(): Promise<GitAccounts["github"]> {
    const res = await run("gh", ["auth", "status", "--json", "hosts"]);
    try {
      const hosts = JSON.parse(res.stdout).hosts as Record<string, { login: string; state: string; active: boolean }[]>;
      return Object.entries(hosts).flatMap(([host, list]) =>
        list.map((a) => ({ host, user: a.login, ok: a.state === "success", active: a.active })),
      );
    } catch {
      return [];
    }
  }

  private async knownHosts(): Promise<string[]> {
    try {
      const text = await readFile(join(this.home, ".ssh", "known_hosts"), "utf8");
      const names = new Set<string>();
      for (const line of text.split("\n")) {
        const first = line.split(" ")[0];
        if (first && !first.startsWith("|") && !first.startsWith("#")) for (const n of first.split(",")) names.add(n);
      }
      return [...names];
    } catch {
      return [];
    }
  }

  /** Hosts with a token in ~/.git-credentials (the store helper's file): host and user, never the token. */
  private async tokenHosts(): Promise<GitAccounts["tokens"]> {
    try {
      const text = await readFile(join(this.home, ".git-credentials"), "utf8");
      return text
        .split("\n")
        .map((line) => {
          try {
            const url = new URL(line.trim());
            return { host: url.host, user: decodeURIComponent(url.username) };
          } catch {
            return null;
          }
        })
        .filter((t): t is { host: string; user: string } => !!t);
    } catch {
      return [];
    }
  }
}

function checkHost(host: string): string {
  const h = host.trim().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  if (!HOST.test(h)) throw new Error(`Not a server name: ${host}`);
  return h;
}

function tidy(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "").trim();
}

async function must(cmd: string, args: string[], input?: string): Promise<void> {
  const res = await run(cmd, args, input);
  if (res.code !== 0) throw new Error(tidy(res.stderr || res.stdout) || `${cmd} ${args[0]} failed`);
}

function run(cmd: string, args: string[], input?: string): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"], timeout: 20_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString()));
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
    child.once("error", (e) => resolve({ code: -1, stdout, stderr: e.message }));
    child.once("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input ?? "");
  });
}
