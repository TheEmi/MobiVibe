import { render } from "@solidjs/web";
import { App } from "./components/App.tsx";
import { platformKind } from "./lib/platform.ts";
import { boot } from "./lib/store.ts";
import "./styles.css";

boot();
render(() => <App />, document.getElementById("root")!);

if ("serviceWorker" in navigator && import.meta.env.PROD && platformKind === "web") {
  void navigator.serviceWorker.register("/sw.js");
}
