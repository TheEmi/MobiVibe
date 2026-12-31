// Web Push: tells installed PWAs when an agent finishes or needs permission,
// even with the app closed. Keys and subscriptions live in the config folder.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { generateVAPIDKeys, sendNotification, type PushSubscription } from "web-push";

interface VapidKeys {
  publicKey: string;
  privateKey: string;
}

export interface PushPayload {
  title: string;
  body: string;
  sessionId: string;
  /** Notifications with the same tag replace each other. */
  tag: string;
}

export class Push {
  private readonly keys: VapidKeys;
  private subscriptions: PushSubscription[];
  private readonly subsPath: string;
  private readonly subject: string;

  constructor(configDir: string, subject: string) {
    this.subject = subject;
    const keysPath = join(configDir, "vapid.json");
    if (existsSync(keysPath)) {
      this.keys = JSON.parse(readFileSync(keysPath, "utf8")) as VapidKeys;
    } else {
      this.keys = generateVAPIDKeys();
      writeFileSync(keysPath, JSON.stringify(this.keys), { mode: 0o600 });
    }
    this.subsPath = join(configDir, "push-subscriptions.json");
    this.subscriptions = existsSync(this.subsPath)
      ? (JSON.parse(readFileSync(this.subsPath, "utf8")) as PushSubscription[])
      : [];
  }

  get publicKey(): string {
    return this.keys.publicKey;
  }

  subscribe(subscription: PushSubscription): void {
    if (!subscription?.endpoint?.startsWith("https://") || !subscription.keys?.p256dh || !subscription.keys?.auth) {
      throw new Error("Invalid push subscription");
    }
    this.subscriptions = [...this.subscriptions.filter((s) => s.endpoint !== subscription.endpoint), subscription];
    this.save();
  }

  unsubscribe(endpoint: string): void {
    this.subscriptions = this.subscriptions.filter((s) => s.endpoint !== endpoint);
    this.save();
  }

  async notify(payload: PushPayload): Promise<void> {
    const body = JSON.stringify(payload);
    const gone: string[] = [];
    await Promise.all(
      this.subscriptions.map(async (sub) => {
        try {
          await sendNotification(sub, body, {
            vapidDetails: { subject: this.subject, ...this.keys },
            TTL: 60 * 60,
            urgency: "high",
            topic: payload.tag.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32),
          });
        } catch (error) {
          const status = (error as { statusCode?: number }).statusCode;
          // 404/410: the browser dropped this subscription.
          if (status === 404 || status === 410) gone.push(sub.endpoint);
          else console.error("[push]", status ?? "", (error as Error).message);
        }
      }),
    );
    if (gone.length) {
      this.subscriptions = this.subscriptions.filter((s) => !gone.includes(s.endpoint));
      this.save();
    }
  }

  private save(): void {
    writeFileSync(this.subsPath, JSON.stringify(this.subscriptions, null, 2), { mode: 0o600 });
  }
}
