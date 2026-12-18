import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { applyIosLayout, mockChrome } from "./chrome";
import { initNative, isNative } from "./native";
import "./styles.css";
import "./ios.css";

// The iPhone app gets its own layout, under native Liquid Glass bars.
applyIosLayout(isNative || mockChrome());

void initNative().then(() =>
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  ),
);

// The service worker only makes the app installable and keeps the app shell
// for a quick start; calendar data always comes from the server.
if ("serviceWorker" in navigator && import.meta.env.PROD && !isNative) {
  window.addEventListener("load", () => void navigator.serviceWorker.register("/sw.js").catch(() => {}));
}
