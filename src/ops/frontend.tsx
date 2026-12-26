import "../index.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { navigate, usePath } from "../navigation";
import { createOpsClient } from "./api";
import { OpsPage } from "./OpsPage";

const client = createOpsClient();

function Ops() {
  return <OpsPage path={usePath()} onNavigate={navigate} />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={client}>
      <Ops />
    </QueryClientProvider>
  </StrictMode>,
);
