import { render } from "@solidjs/web";
import { App } from "./components/App.tsx";
import { boot } from "./lib/store.ts";
import "./styles.css";

boot();
render(() => <App />, document.getElementById("root")!);

if ("serviceWorker" in navigator && import.meta.env.PROD) {
  void navigator.serviceWorker.register("/sw.js");
}
