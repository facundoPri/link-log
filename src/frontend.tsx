import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Root } from "./Root";
import { startEarlyReads, wasSignedIn } from "./api";
import { settingsRoute } from "./lib/settings-route";
import { firstReads } from "./linkList";

// Locally, cookies and Better Auth's trusted origin are bound to 127.0.0.1 (scripts/ports.ts); move localhost visits there.
if (window.location.hostname === "localhost")
  window.location.replace(window.location.href.replace("//localhost", "//127.0.0.1"));

// A signed-in visit to the library, alone or under Settings, reads its first page and the library alongside the session check, not after it.
if ((window.location.pathname === "/" || settingsRoute(window.location)) && wasSignedIn()) startEarlyReads(firstReads());

const elem = document.getElementById("root")!;
const root = import.meta.hot
  ? (import.meta.hot.data.root ??= createRoot(elem))
  : createRoot(elem);
root.render(
  <StrictMode>
    <Root />
  </StrictMode>,
);
