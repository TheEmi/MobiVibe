import assert from "tjs:assert";

// Drives the real desktop app. Needs a gateway with the mock agent:
//   MOBIVIBE_MOCK=1 MOBIVIBE_PORT=8799 MOBIVIBE_TOKEN=testtoken-0123456789abcdef npm start
//   cd desktop && tinyjs test
const SERVER = tjs.env.MOBIVIBE_TEST_SERVER ?? "http://127.0.0.1:8799";
const TOKEN = tjs.env.MOBIVIBE_TEST_TOKEN ?? "testtoken-0123456789abcdef";
const SNAPSHOTS = tjs.env.MOBIVIBE_TEST_SNAPSHOTS ?? null;

test("connects, runs a session and answers a permission", { timeout: 90000 }, async ({ launch }) => {
  const app = await launch();
  const win = await app.window();

  // The desktop app is not served by a gateway, so the server URL is required.
  assert.equal(await win.eval(() => typeof globalThis.tiny), "object");
  await win.waitFor("Connect to the gateway");
  await win.type('input[inputmode="url"]', SERVER);
  await win.type('input[type="password"]', TOKEN);
  await win.click("text=Connect");
  await win.waitFor({ selector: ".link.online", timeout: 10000 });

  // Start a session with the mock agent in the gateway's default folder.
  await win.click(".home-actions .btn.primary");
  await win.waitFor({ selector: ".picker-item" });
  await win.select(".modal select", "mock");
  await win.click(".modal .btn.primary.wide");
  await win.waitFor({ selector: ".tabs" });

  await win.type(".composer textarea", "hello from the desktop app");
  await win.click(".send");
  await win.waitFor({ selector: ".perm.waiting", timeout: 15000 });
  if (SNAPSHOTS) await win.snapshot(`${SNAPSHOTS}/desktop-permission.png`);
  await win.click(".perm .btn-allow");
  await win.waitFor({ selector: ".working", gone: true, timeout: 15000 });
  await win.waitFor("Done. I changed");

  // Backend pieces: the tray count API, tray menu and hotkey must not throw.
  await app.call("waiting", { count: 2 });
  await app.tray("show");
  await app.hotkey("show");

  // Terminal works inside WebKitGTK too.
  await win.click("text=Terminal");
  await win.waitFor({ selector: ".xterm-screen", timeout: 10000 });
  if (SNAPSHOTS) await win.snapshot(`${SNAPSHOTS}/desktop-terminal.png`);

  const errors = (await app.log()).filter((l) => /error|uncaught/i.test(l.text ?? String(l)));
  assert.equal(errors.length, 0, errors.map((l) => l.text ?? String(l)).join("\n"));
  await app.quit();
});
