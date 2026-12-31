// What the client is running in, and the native features each offers.
//   web      a browser tab or installed PWA: notifications come by Web Push from the gateway
//   desktop  the TinyJS app: native notifications, tray, badge, global hotkey
//   native   the Capacitor app on Android/iOS: local notifications while it runs
import type { Connection } from "./api.ts";

/** The TinyJS page API, as far as this app uses it. */
interface TinyPage {
  notify(
    title: string,
    body?: string,
    opts?: { id?: string; actions?: { id: string; title: string; destructive?: boolean }[] },
  ): Promise<boolean>;
  app: {
    onNotificationClick(fn: (id: string) => void): () => void;
    onNotificationAction(fn: (action: { id: string; action: string; reply: string }) => void): () => void;
    badge(text: string): Promise<void>;
  };
  api: {
    call(name: string, params?: unknown): Promise<unknown>;
    on(event: string, fn: (data: unknown) => void): () => void;
  };
}

declare global {
  // eslint-disable-next-line no-var
  var tiny: TinyPage | undefined;
  // eslint-disable-next-line no-var
  var Capacitor: { isNativePlatform?: () => boolean; getPlatform?: () => string } | undefined;
}

export type PlatformKind = "web" | "desktop" | "native";

export const platformKind: PlatformKind = globalThis.tiny
  ? "desktop"
  : globalThis.Capacitor?.isNativePlatform?.()
    ? "native"
    : "web";

/** Whether the page itself came from the gateway, so "" works as the server URL. */
export const servedByGateway = platformKind === "web" && location.protocol.startsWith("http");

// ---- local notifications (desktop and native) -------------------------------

let nativeNotificationId = 1;

/** A button on a notification, e.g. "Allow" on a permission request. */
export interface NotifyAction {
  id: string;
  title: string;
  destructive?: boolean;
}

export async function notifyLocal(title: string, body: string, sessionId: string, actions: NotifyAction[] = []): Promise<void> {
  if (platformKind === "desktop") {
    await globalThis.tiny!.notify(title, body, { id: sessionId, actions });
  } else if (platformKind === "native") {
    const { LocalNotifications } = await import("@capacitor/local-notifications");
    const permission = await LocalNotifications.checkPermissions();
    if (permission.display !== "granted") return;
    await LocalNotifications.schedule({
      notifications: [{ id: nativeNotificationId++, title, body, extra: { sessionId } }],
    });
  }
}

/** Call `open` with the session a notification is about when the user taps it. */
export async function onNotificationOpen(open: (sessionId: string) => void): Promise<void> {
  if (platformKind === "desktop") {
    globalThis.tiny!.app.onNotificationClick((id) => id && open(id));
  } else if (platformKind === "native") {
    const { LocalNotifications } = await import("@capacitor/local-notifications");
    await LocalNotifications.addListener("localNotificationActionPerformed", (action) => {
      const sessionId = (action.notification.extra as { sessionId?: string } | undefined)?.sessionId;
      if (sessionId) open(sessionId);
    });
  } else if ("serviceWorker" in navigator) {
    // The service worker tells an open tab which session a push was about.
    navigator.serviceWorker.addEventListener("message", (event) => {
      const data = event.data as { type?: string; sessionId?: string };
      if (data?.type === "open-session" && data.sessionId) open(data.sessionId);
    });
  }
}

/**
 * Android's back button: `back` returns true if it went somewhere in the app;
 * otherwise the app goes to the background, as Android users expect.
 */
export async function onBackButton(back: () => boolean): Promise<void> {
  if (platformKind !== "native") return;
  const { App } = await import("@capacitor/app");
  await App.addListener("backButton", () => {
    if (!back()) void App.minimizeApp();
  });
}

/** Call `run` with the session and action id when a notification button is pressed (desktop). */
export function onNotificationAction(run: (sessionId: string, actionId: string) => void): void {
  if (platformKind === "desktop") globalThis.tiny!.app.onNotificationAction(({ id, action }) => run(id, action));
}

/** Sessions that need you: on the dock/taskbar badge and the tray icon (desktop only). */
export function setBadge(count: number): void {
  if (platformKind !== "desktop") return;
  void globalThis.tiny!.app.badge(count > 0 ? String(count) : "");
  void globalThis.tiny!.api.call("waiting", { count });
}

// ---- notification permission -------------------------------------------------

export type NotifyState = "unsupported" | "denied" | "off" | "on";

export async function notifyState(conn: Connection): Promise<NotifyState> {
  if (platformKind === "desktop") return "on"; // native notifications need no opt-in on desktop
  if (platformKind === "native") {
    const { LocalNotifications } = await import("@capacitor/local-notifications");
    const { display } = await LocalNotifications.checkPermissions();
    return display === "granted" ? "on" : display === "denied" ? "denied" : "off";
  }
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !window.isSecureContext) return "unsupported";
  if (Notification.permission === "denied") return "denied";
  const registration = await navigator.serviceWorker.getRegistration();
  const subscription = await registration?.pushManager.getSubscription();
  return subscription && conn ? "on" : "off";
}

/** Ask for permission and turn notifications on. */
export async function enableNotifications(conn: Connection): Promise<NotifyState> {
  if (platformKind === "desktop") return "on";
  if (platformKind === "native") {
    const { LocalNotifications } = await import("@capacitor/local-notifications");
    const { display } = await LocalNotifications.requestPermissions();
    return display === "granted" ? "on" : "denied";
  }
  if ((await Notification.requestPermission()) !== "granted") return "denied";
  const registration = await navigator.serviceWorker.ready;
  const { publicKey } = (await (await authedFetch(conn, "/api/push/key")).json()) as { publicKey: string };
  const subscription =
    (await registration.pushManager.getSubscription()) ??
    (await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: base64UrlToBytes(publicKey) }));
  await authedFetch(conn, "/api/push/subscribe", { subscription: subscription.toJSON() });
  return "on";
}

export async function disableNotifications(conn: Connection): Promise<NotifyState> {
  if (platformKind !== "web") return notifyState(conn);
  const registration = await navigator.serviceWorker.getRegistration();
  const subscription = await registration?.pushManager.getSubscription();
  if (subscription) {
    await authedFetch(conn, "/api/push/unsubscribe", { endpoint: subscription.endpoint }).catch(() => {});
    await subscription.unsubscribe();
  }
  return "off";
}

function authedFetch(conn: Connection, path: string, body?: unknown): Promise<Response> {
  return fetch(conn.baseUrl.replace(/\/$/, "") + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { Authorization: `Bearer ${conn.token}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function base64UrlToBytes(base64Url: string): Uint8Array<ArrayBuffer> {
  const base64 = base64Url.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(base64Url.length / 4) * 4, "=");
  const binary = atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
