import { spawn, type ChildProcess } from "node:child_process";
import { Readable, Writable } from "node:stream";
import {
  client,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  type ClientConnection,
  type ClientContext,
  type InitializeResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
} from "@agentclientprotocol/sdk";
import { childEnv, commandExists, type HarnessDef } from "./config.ts";
import type { HarnessInfo } from "../../shared/protocol.ts";

/** What a harness reports back to whoever owns its sessions. */
export interface HarnessEvents {
  onUpdate(harnessId: string, notification: SessionNotification): void;
  onPermission(
    harnessId: string,
    request: RequestPermissionRequest,
    signal: AbortSignal,
  ): Promise<RequestPermissionResponse>;
  onExit(harnessId: string, reason: string): void;
}

interface Running {
  child: ChildProcess;
  connection: ClientConnection;
  init: InitializeResponse;
}

/** JSON-RPC error code ACP uses when the agent wants `authenticate` first. */
const AUTH_REQUIRED = -32000;

/**
 * One ACP agent process (e.g. `omp acp`), started on first use and shared by
 * all of that harness's sessions. If it exits, the next request starts it again.
 */
export class Harness {
  readonly def: HarnessDef;
  private readonly events: HarnessEvents;
  private running: Running | null = null;
  private starting: Promise<Running> | null = null;
  private authenticated = false;

  constructor(def: HarnessDef, events: HarnessEvents) {
    this.def = def;
    this.events = events;
  }

  get id(): string {
    return this.def.id;
  }

  info(): HarnessInfo {
    const caps = this.running?.init.agentCapabilities;
    return {
      id: this.def.id,
      name: this.def.name,
      available: commandExists(this.def.command),
      running: this.running !== null,
      // Before the first start we don't know; assume yes and let the request fail.
      canLoad: caps ? Boolean(caps.loadSession) : true,
      canList: caps ? Boolean(caps.sessionCapabilities?.list) : true,
      canLogin: this.def.login?.[0] !== undefined && commandExists(this.def.login[0]),
      liveSessions: 0, // filled in by the hub
    };
  }

  /** The agent connection, starting the process if needed. */
  async agent(): Promise<{ agent: ClientContext; init: InitializeResponse }> {
    const running = this.running ?? (await (this.starting ??= this.start()));
    return { agent: running.connection.agent, init: running.init };
  }

  /**
   * Send a request, calling `authenticate` once and retrying if the agent says
   * it needs authentication (omp, for example, offers "use local credentials").
   */
  async request<T>(op: (agent: ClientContext) => Promise<T>): Promise<T> {
    const { agent, init } = await this.agent();
    try {
      return await op(agent);
    } catch (error) {
      const method = init.authMethods?.[0];
      if (!this.authenticated && method && (error as { code?: number }).code === AUTH_REQUIRED) {
        await agent.request(methods.agent.authenticate, { methodId: method.id });
        this.authenticated = true;
        return await op(agent);
      }
      throw error;
    }
  }

  get isRunning(): boolean {
    return this.running !== null;
  }

  stop(): void {
    this.running?.child.kill("SIGTERM");
  }

  private async start(): Promise<Running> {
    try {
      if (!commandExists(this.def.command)) {
        throw new Error(`${this.def.command} was not found on the server's PATH`);
      }
      const child = spawn(this.def.command, this.def.args, {
        stdio: ["pipe", "pipe", "pipe"],
        env: childEnv(this.def.env),
      });
      const prefix = `[${this.def.id}]`;
      child.stderr!.setEncoding("utf8");
      child.stderr!.on("data", (chunk: string) => {
        for (const line of chunk.split("\n")) if (line.trim()) console.error(prefix, line);
      });

      const app = client({ name: "mobivibe" })
        .onNotification(methods.client.session.update, ({ params }) => {
          this.events.onUpdate(this.def.id, params);
        })
        .onRequest(methods.client.session.requestPermission, ({ params, signal }) =>
          this.events.onPermission(this.def.id, params, signal),
        );

      const stream = ndJsonStream(
        Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>,
        Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>,
      );
      const connection = app.connect(stream);

      const exited = new Promise<string>((resolve) => {
        child.once("error", (error) => resolve(error.message));
        child.once("exit", (code, signal) => resolve(`exited with ${signal ?? `code ${code}`}`));
      });
      void exited.then((reason) => {
        connection.close(new Error(reason));
        if (this.running?.child === child) {
          this.running = null;
          this.authenticated = false;
          console.error(prefix, reason);
          this.events.onExit(this.def.id, reason);
        }
      });

      let init: InitializeResponse;
      try {
        init = await Promise.race([
          connection.agent.request(methods.agent.initialize, {
            protocolVersion: PROTOCOL_VERSION,
            clientInfo: { name: "mobivibe", version: "0.1.0" },
            // The agent uses its own file and shell tools on the server; we provide none.
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          }),
          exited.then((reason) => Promise.reject(new Error(`${this.def.command} ${reason} during startup`))),
        ]);
      } catch (error) {
        child.kill("SIGTERM");
        throw error;
      }

      console.log(prefix, `started ${init.agentInfo?.name ?? this.def.command} ${init.agentInfo?.version ?? ""}`.trim());
      this.running = { child, connection, init };
      return this.running;
    } finally {
      this.starting = null;
    }
  }
}
