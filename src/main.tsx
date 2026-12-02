import React, { useEffect } from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { AppErrorBoundary } from "./components/AppErrorBoundary";
import "./styles.css";

let activeGlobalHandlersCleanup: (() => void) | null = null;

function extractSafeGlobalErrorName(reason: unknown): string {
  if (
    reason &&
    typeof reason === "object" &&
    typeof (reason as { name?: unknown }).name === "string"
  ) {
    const name = (reason as { name: string }).name.trim();
    if (name.length > 0) return name.slice(0, 48);
  }
  return "UnknownError";
}

function attachGlobalErrorListeners(): () => void {
  if (activeGlobalHandlersCleanup) {
    activeGlobalHandlersCleanup();
    activeGlobalHandlersCleanup = null;
  }
  if (typeof window === "undefined") {
    return () => {};
  }

  const onWindowError = (event: ErrorEvent) => {
    const errorName = extractSafeGlobalErrorName(event.error);
    console.error("[AURA GlobalError]", {
      type: "error",
      errorName,
    });
  };

  const onUnhandledRejection = (event: PromiseRejectionEvent) => {
    const errorName = extractSafeGlobalErrorName(event.reason);
    console.error("[AURA GlobalError]", {
      type: "unhandledrejection",
      errorName,
    });
  };

  window.addEventListener("error", onWindowError);
  window.addEventListener("unhandledrejection", onUnhandledRejection);

  const cleanup = () => {
    window.removeEventListener("error", onWindowError);
    window.removeEventListener("unhandledrejection", onUnhandledRejection);
    if (activeGlobalHandlersCleanup === cleanup) {
      activeGlobalHandlersCleanup = null;
    }
  };

  activeGlobalHandlersCleanup = cleanup;
  return cleanup;
}

function RootRuntimeShell() {
  useEffect(() => {
    return attachGlobalErrorListeners();
  }, []);

  return (
    <AppErrorBoundary scope="global">
      <App />
    </AppErrorBoundary>
  );
}

const rootElement = document.getElementById("root");
if (rootElement) {
  ReactDOM.createRoot(rootElement).render(
    <React.StrictMode>
      <RootRuntimeShell />
    </React.StrictMode>
  );
}

