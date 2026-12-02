import { Component, type ErrorInfo, type ReactNode } from "react";
import { AlertCircle, Home, RotateCcw } from "lucide-react";

export type ErrorBoundaryScope = "global" | "section";

export interface AppErrorBoundaryProps {
  children: ReactNode;
  scope?: ErrorBoundaryScope;
  sectionTitle?: string;
  fallbackTitle?: string;
  fallbackDescription?: string;
  resetKeys?: ReadonlyArray<unknown>;
  onReset?: () => void;
  onNavigateOverview?: () => void;
  onError?: (error: Error, errorInfo: ErrorInfo) => void;
}

interface AppErrorBoundaryState {
  hasError: boolean;
  errorName: string | null;
  retryCount: number;
}

function areResetKeysEqual(
  prevKeys?: ReadonlyArray<unknown>,
  nextKeys?: ReadonlyArray<unknown>
): boolean {
  if (prevKeys === nextKeys) return true;
  if (!prevKeys || !nextKeys) return false;
  if (prevKeys.length !== nextKeys.length) return false;
  for (let i = 0; i < prevKeys.length; i += 1) {
    if (!Object.is(prevKeys[i], nextKeys[i])) return false;
  }
  return true;
}

function extractSafeComponentHint(componentStack?: string | null): string {
  if (typeof componentStack !== "string" || !componentStack.trim()) {
    return "unknown";
  }
  const firstLine = componentStack
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return "unknown";
  return firstLine.slice(0, 90);
}

function sanitizeErrorName(error: unknown): string {
  if (error && typeof error === "object" && typeof (error as { name?: unknown }).name === "string") {
    const raw = (error as { name: string }).name.trim();
    if (raw.length > 0) return raw.slice(0, 48);
  }
  return "Error";
}

export class AppErrorBoundary extends Component<
  AppErrorBoundaryProps,
  AppErrorBoundaryState
> {
  state: AppErrorBoundaryState = {
    hasError: false,
    errorName: null,
    retryCount: 0,
  };

  static getDerivedStateFromError(error: Error): Partial<AppErrorBoundaryState> {
    return {
      hasError: true,
      errorName: sanitizeErrorName(error),
    };
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
    const scope = this.props.scope ?? "section";
    const safeErrorName = sanitizeErrorName(error);
    const safeComponent = extractSafeComponentHint(errorInfo?.componentStack);
    const safeSection = this.props.sectionTitle
      ? this.props.sectionTitle.slice(0, 48)
      : undefined;

    console.error("[AURA ErrorBoundary]", {
      scope,
      ...(safeSection ? { section: safeSection } : {}),
      errorName: safeErrorName,
      component: safeComponent,
    });

    this.props.onError?.(error, errorInfo);
  }

  componentDidUpdate(prevProps: AppErrorBoundaryProps): void {
    if (
      this.state.hasError &&
      !areResetKeysEqual(prevProps.resetKeys, this.props.resetKeys)
    ) {
      this.setState({
        hasError: false,
        errorName: null,
      });
    }
  }

  private handleRetry = (): void => {
    this.setState((prev) => ({
      hasError: false,
      errorName: null,
      retryCount: prev.retryCount + 1,
    }));
    this.props.onReset?.();
  };

  private handleReloadPage = (): void => {
    try {
      if (typeof window !== "undefined" && window.location) {
        window.location.reload();
      }
    } catch {
      this.handleRetry();
    }
  };

  render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const scope = this.props.scope ?? "section";
    const isGlobal = scope === "global";
    const sectionLabel = this.props.sectionTitle?.trim();

    const title =
      this.props.fallbackTitle ??
      (isGlobal
        ? "Si è verificato un problema imprevisto"
        : sectionLabel
          ? `Sezione "${sectionLabel}" temporaneamente non disponibile`
          : "Sezione temporaneamente non disponibile");

    const description =
      this.props.fallbackDescription ??
      (isGlobal
        ? "L'interfaccia di AURA ha interrotto il rendering per proteggere la sessione. I dati personali non sono stati alterati e puoi riprovare subito."
        : "Questa area ha incontrato un errore di visualizzazione isolato. Il resto di AURA continua a funzionare normalmente.");

    if (isGlobal) {
      return (
        <div
          role="alert"
          aria-live="assertive"
          style={{
            minHeight: "100vh",
            display: "grid",
            placeItems: "center",
            padding: "24px",
            background: "#07111f",
            color: "#e9f3ff",
            fontFamily: "'DM Sans', system-ui, sans-serif",
          }}
        >
          <div
            className="panel"
            style={{
              width: "min(540px, 100%)",
              padding: "28px",
              borderRadius: "15px",
              border: "1px solid rgba(125,181,220,.22)",
              background: "linear-gradient(145deg, rgba(16,36,56,.96), rgba(10,25,41,.98))",
            }}
          >
            <div className="panel-head" style={{ marginBottom: "16px" }}>
              <div>
                <span className="eyebrow">
                  PROTEZIONE INTERFACCIA
                  {this.state.errorName ? ` · ${this.state.errorName}` : ""}
                </span>
                <h1
                  style={{
                    font: "600 22px/1.25 'Space Grotesk', system-ui, sans-serif",
                    margin: "8px 0 0",
                    color: "#e9f3ff",
                  }}
                >
                  {title}
                </h1>
              </div>
              <span
                className="panel-icon"
                aria-hidden="true"
                style={{
                  borderColor: "rgba(238,130,144,.32)",
                  background: "rgba(114,45,64,.24)",
                  color: "#ee8290",
                }}
              >
                <AlertCircle size={20} />
              </span>
            </div>

            <p
              style={{
                fontSize: "14px",
                lineHeight: 1.65,
                color: "#b4c6d6",
                margin: "0 0 20px",
              }}
            >
              {description}
            </p>

            <div style={{ display: "flex", flexWrap: "wrap", gap: "10px" }}>
              <button
                type="button"
                className="primary-btn"
                onClick={this.handleRetry}
              >
                <RotateCcw size={15} /> Ripristina interfaccia
              </button>
              <button
                type="button"
                className="secondary-btn"
                onClick={this.handleReloadPage}
              >
                Ricarica pagina
              </button>
            </div>
          </div>
        </div>
      );
    }

    return (
      <section className="content" role="alert" aria-live="polite">
        <div className="panel">
          <div className="panel-head">
            <div>
              <span className="eyebrow">
                ISOLAMENTO SEZIONE
                {this.state.errorName ? ` · ${this.state.errorName}` : ""}
              </span>
              <h2>{title}</h2>
            </div>
            <span
              className="panel-icon"
              aria-hidden="true"
              style={{
                borderColor: "rgba(238,130,144,.32)",
                background: "rgba(114,45,64,.24)",
                color: "#ee8290",
              }}
            >
              <AlertCircle size={19} />
            </span>
          </div>
          <p className="talk-copy" style={{ maxWidth: "60ch", marginBottom: "18px" }}>
            {description}
          </p>
          <div style={{ display: "flex", flexWrap: "wrap", gap: "10px" }}>
            <button
              type="button"
              className="primary-btn"
              onClick={this.handleRetry}
            >
              <RotateCcw size={15} /> Riprova
            </button>
            {this.props.onNavigateOverview && (
              <button
                type="button"
                className="secondary-btn"
                onClick={() => {
                  this.handleRetry();
                  this.props.onNavigateOverview?.();
                }}
              >
                <Home size={15} /> Torna alla panoramica
              </button>
            )}
          </div>
        </div>
      </section>
    );
  }
}
