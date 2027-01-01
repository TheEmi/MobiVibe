// MobiVibe desktop: the web client in a native window, plus a tray icon,
// a global hotkey to bring it up, and close-to-tray. Notifications are sent
// from the page (see web/src/lib/platform.ts); clicks on them land here too.

/** Ctrl+Alt+M on Windows and Linux, Cmd+Alt+M on macOS. */
const HOTKEY = "cmd+alt+m";

let trayIcon: string | undefined;

function tray(app: TinyApp, waiting: number): void {
  app.tray.set({
    icon: trayIcon,
    tooltip: waiting > 0 ? `MobiVibe: ${waiting} waiting for you` : "MobiVibe",
    title: waiting > 0 ? String(waiting) : undefined,
    menu: [
      { id: "show", label: "Show MobiVibe" },
      { separator: true },
      { id: "quit", label: "Quit" },
    ],
  });
}

function bringUp(app: TinyApp): void {
  app.show();
  app.restore();
}

export const api: Record<string, TinyApiHandler> = {
  /** The page reports how many sessions wait for an answer: shown on the tray icon. */
  waiting: async ({ count }: { count: number }, app) => {
    tray(app, Math.max(0, Number(count) || 0));
  },
};

export async function init(app: TinyApp) {
  const { resources } = await app.paths();
  if (resources) trayIcon = `${resources}/tray.png`;
  tray(app, 0);
  // Closing the window keeps MobiVibe in the tray, so notifications keep coming.
  app.setHideOnClose(true);
  if (!(await app.hotkey.register("show", HOTKEY))) console.log(`hotkey ${HOTKEY} is taken or unsupported`);
}

export function onTray(id: string | null, app: TinyApp) {
  if (id === "quit") app.quit();
  else bringUp(app); // "show", or a click on the icon itself
}

export function onHotkey(_id: string, app: TinyApp) {
  bringUp(app);
}

export function onNotificationClick(_id: string, app: TinyApp) {
  bringUp(app); // the page opens the session; see onNotificationOpen in platform.ts
}

/**
 * Links that open a window: live previews get an app window, where the preview's login cookie is
 * first-party; anything else (links in the agent's replies) goes to the browser.
 */
export function onWindowOpen(info: { kind: string; url?: string }) {
  if (info.kind !== "policy") return;
  return info.url?.includes("/__mobivibe/enter?") ? "window" : "external";
}

export function onSecondLaunch(_info: unknown, app: TinyApp) {
  bringUp(app);
}
