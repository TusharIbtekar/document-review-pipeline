import { StrictMode, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { DocumentList } from "./DocumentList";
import { DocumentPage } from "./DocumentPage";
import { parseRoute } from "./logic";
import "./styles.css";

function subscribe(onChange: () => void) {
  addEventListener("hashchange", onChange);
  return () => removeEventListener("hashchange", onChange);
}

function App() {
  const route = parseRoute(useSyncExternalStore(subscribe, () => location.hash));
  return route.name === "document" ? (
    <DocumentPage key={`${route.id}:${route.version ?? ""}`} id={route.id} version={route.version} />
  ) : (
    <DocumentList />
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
