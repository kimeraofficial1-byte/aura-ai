import { useMemo, useRef, useState, type ChangeEvent } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  Database,
  Download,
  FileUp,
  HardDrive,
  Settings2,
  ShieldCheck,
  Trash2,
  Upload,
} from "lucide-react";
import {
  DataExportManager,
  DataImportManager,
  type DataRepository,
  type OperationalExportResult,
  type OperationalImportPreview,
} from "../persistence/dataManagement";
import type {
  BootProtectionGateStatus,
  IntegrityReport,
  OperationalDataSnapshot,
} from "../persistence/types";

interface AuraDataCenterProps {
  repository: DataRepository;
  snapshot: OperationalDataSnapshot;
  consent: boolean;
  bootRecoveryCompleted: boolean;
  bootGateStatus: BootProtectionGateStatus;
  onRefreshFromRepository: () => void;
  onImportCompleted?: (
    mode: "merge" | "overwrite",
    savedSnapshot: OperationalDataSnapshot
  ) => void;
  onOpenAiMemorySettings: () => void;
  onExportAiMemory: () => void;
  onDeleteOperationalData: () => void;
}

function isGateStatusBlocking(status: BootProtectionGateStatus): boolean {
  return (
    status === "protection_unknown" ||
    status === "protection_unavailable" ||
    status === "protection_corrupted" ||
    status === "blocked_by_tombstone" ||
    status === "blocked_by_guard"
  );
}

function getDigestStatusLabel(
  status?: OperationalImportPreview["digestStatus"]
): string {
  switch (status) {
    case "verified":
      return "SHA-256 verificato";
    case "missing_legacy":
      return "Assente (backup formato precedente)";
    case "unavailable":
      return "SHA-256 non verificabile (Web Crypto assente)";
    case "mismatch":
      return "SHA-256 NON corrispondente";
    case "invalid_format":
      return "Formato digest non valido";
    default:
      return "Non presente";
  }
}

export function AuraDataCenter({
  repository,
  snapshot,
  consent,
  bootRecoveryCompleted,
  bootGateStatus,
  onRefreshFromRepository,
  onImportCompleted,
  onOpenAiMemorySettings,
  onExportAiMemory,
  onDeleteOperationalData,
}: AuraDataCenterProps) {
  const exportManager = useMemo(() => new DataExportManager(), []);
  const importManager = useMemo(() => new DataImportManager(), []);
  const storageStatus = useMemo(() => repository.getStorageStatus(), [repository]);
  const exportTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [integrityReport, setIntegrityReport] = useState<IntegrityReport | null>(null);
  const [exportResult, setExportResult] = useState<OperationalExportResult | null>(null);
  const [exportBusy, setExportBusy] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [copyStatus, setCopyStatus] = useState<{
    variant: "success" | "error";
    message: string;
  } | null>(null);
  const [downloadStatus, setDownloadStatus] = useState<{
    variant: "info" | "error";
    message: string;
  } | null>(null);

  const [importText, setImportText] = useState("");
  const [importFileName, setImportFileName] = useState<string | null>(null);
  const [showImportBox, setShowImportBox] = useState(false);
  const [importMode, setImportMode] = useState<"merge" | "overwrite">("merge");
  const [overwriteConfirmed, setOverwriteConfirmed] = useState(false);
  const [importBusy, setImportBusy] = useState(false);
  const [importPreview, setImportPreview] = useState<OperationalImportPreview | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [importNotice, setImportNotice] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const gateBlocked = isGateStatusBlocking(bootGateStatus);
  const operationsBlocked = !bootRecoveryCompleted || gateBlocked || !storageStatus.available;
  const blockedReason = !bootRecoveryCompleted
    ? "Verifica iniziale dell'archivio (boot recovery) non ancora completata."
    : !storageStatus.available
    ? "Archivio locale non disponibile su questo dispositivo."
    : gateBlocked
    ? `Operazioni di backup e ripristino bloccate dallo stato di protezione (${bootGateStatus}).`
    : null;

  function triggerDownloadFromJson(json: string): boolean {
    try {
      const blob = new Blob([json], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `aura-dati-operativi-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      return true;
    } catch {
      return false;
    }
  }

  async function handleExportOperational() {
    setExportError(null);
    setCopyStatus(null);
    setDownloadStatus(null);

    if (operationsBlocked) {
      setExportResult(null);
      setExportError(blockedReason ?? "Esportazione temporaneamente bloccata.");
      return;
    }

    setExportBusy(true);
    try {
      const result = await exportManager.exportOperationalWithIntegrity(repository, {
        bootRecoveryCompleted,
      });
      if (!result.ok || !result.json) {
        setExportResult(null);
        setExportError(result.error ?? "Impossibile generare il backup operativo.");
        return;
      }
      setExportResult(result);
    } catch (error) {
      setExportResult(null);
      setExportError(
        error instanceof Error
          ? error.message
          : "Errore imprevisto durante la generazione del backup."
      );
    } finally {
      setExportBusy(false);
    }
  }

  function handleDownloadExportFile() {
    if (!exportResult?.ok || !exportResult.json) return;
    const triggered = triggerDownloadFromJson(exportResult.json);
    if (triggered) {
      setDownloadStatus({
        variant: "info",
        message:
          "Download avviato. Su Android WebView verifica la cartella Download: se il file non compare, usa 'Copia JSON' o seleziona manualmente il testo qui sotto.",
      });
    } else {
      setDownloadStatus({
        variant: "error",
        message:
          "Download file non supportato in questo ambiente. Usa 'Copia JSON' o la selezione manuale dal campo di testo.",
      });
    }
  }

  async function handleCopyExportJson() {
    if (!exportResult?.ok || !exportResult.json) return;
    setCopyStatus(null);
    if (
      typeof navigator === "undefined" ||
      !navigator.clipboard ||
      typeof navigator.clipboard.writeText !== "function"
    ) {
      exportTextareaRef.current?.focus();
      exportTextareaRef.current?.select();
      setCopyStatus({
        variant: "error",
        message:
          "Appunti non disponibili in questo ambiente. Il testo è stato selezionato: copialo manualmente.",
      });
      return;
    }
    try {
      await navigator.clipboard.writeText(exportResult.json);
      setCopyStatus({
        variant: "success",
        message: "JSON copiato negli appunti. Salvalo subito fuori dalla sandbox dell'app.",
      });
    } catch {
      exportTextareaRef.current?.focus();
      exportTextareaRef.current?.select();
      setCopyStatus({
        variant: "error",
        message:
          "Copia automatica negata o fallita. Il testo è stato selezionato: copialo manualmente.",
      });
    }
  }

  function handleSelectAllExportJson() {
    exportTextareaRef.current?.focus();
    exportTextareaRef.current?.select();
  }

  function handleFileSelected(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    setImportPreview(null);
    setImportError(null);
    setImportNotice(null);
    setOverwriteConfirmed(false);
    if (!file) {
      setImportFileName(null);
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      setImportFileName(null);
      setImportError("Il file selezionato supera la dimensione massima consentita (5 MB).");
      event.target.value = "";
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        setImportText(reader.result);
        setImportFileName(file.name);
        setImportError(null);
      } else {
        setImportFileName(null);
        setImportError("Impossibile leggere il contenuto testuale del file selezionato.");
      }
    };
    reader.onerror = () => {
      setImportFileName(null);
      setImportError("Errore durante la lettura del file JSON selezionato.");
    };
    reader.readAsText(file, "utf-8");
  }

  async function handlePreviewImport() {
    setImportError(null);
    setImportNotice(null);
    setOverwriteConfirmed(false);

    if (operationsBlocked) {
      setImportPreview(null);
      setImportError(blockedReason ?? "Importazione temporaneamente bloccata.");
      return;
    }

    setImportBusy(true);
    try {
      const preview = await importManager.previewImportWithIntegrity(importText, snapshot);
      setImportPreview(preview);
      if (!preview.valid) {
        setImportError(preview.error ?? "Backup non valido o incompatibile.");
      }
    } catch (error) {
      setImportPreview(null);
      setImportError(
        error instanceof Error
          ? error.message
          : "Errore imprevisto durante la verifica del backup."
      );
    } finally {
      setImportBusy(false);
    }
  }

  function handleConfirmImport() {
    if (!importPreview || !importPreview.valid) return;
    setImportError(null);
    setImportNotice(null);

    if (operationsBlocked) {
      setImportError(blockedReason ?? "Importazione temporaneamente bloccata.");
      return;
    }
    if (importMode === "overwrite" && !overwriteConfirmed) {
      setImportError("Conferma esplicitamente la casella di sovrascrittura prima di procedere.");
      return;
    }

    try {
      const saved = importManager.applyImport(repository, importPreview, {
        mode: importMode,
        confirmed: importMode === "overwrite" ? overwriteConfirmed : true,
        bootRecoveryCompleted,
      });
      if (onImportCompleted) {
        onImportCompleted(importMode, saved);
      } else {
        onRefreshFromRepository();
      }
      setImportPreview(null);
      setImportText("");
      setImportFileName(null);
      setOverwriteConfirmed(false);
      setShowImportBox(false);
      if (fileInputRef.current) {
        fileInputRef.current.value = "";
      }
      setImportNotice(
        importMode === "merge"
          ? `Unione completata (esistenti preservati): ora hai ${saved.growthGoals.length} obiettivi, ${saved.plans.length} piani e ${saved.missions.length} missioni.`
          : `Sovrascrittura confermata completata: ora hai ${saved.growthGoals.length} obiettivi, ${saved.plans.length} piani e ${saved.missions.length} missioni. Il riferimento operativo recente precedente è stato azzerato.`
      );
    } catch (error) {
      setImportNotice(null);
      setImportError(
        error instanceof Error
          ? error.message
          : "Impossibile completare l'importazione. I dati esistenti non sono stati alterati."
      );
    }
  }

  return (
    <section className="content" aria-label="AURA Data Center">
      <div className="page-heading">
        <span className="eyebrow">AURA DATA CENTER / LOCAL-FIRST</span>
        <h1>Gestione dati e privacy.</h1>
        <p>
          I dati operativi (piani, missioni, obiettivi) restano salvati localmente su questo dispositivo e sono rigorosamente separati dalla memoria personale AI.
        </p>
      </div>

      {/* Metriche stato storage */}
      <div className="grid three">
        <div className="metric-card">
          <div className="metric-top">
            <span>STATO STORAGE</span>
            <HardDrive size={17} />
          </div>
          <div className="metric-value text-value">
            {storageStatus.available ? "Attivo" : "Sessione"}
          </div>
          <span className="metric-caption">
            {storageStatus.adapterName}
            {storageStatus.indexedDbSupported ? " + IndexedDB" : ""} · Schema v{storageStatus.schemaVersion}
          </span>
        </div>

        <div className="metric-card">
          <div className="metric-top">
            <span>DATI OPERATIVI SALVATI</span>
            <Database size={17} />
          </div>
          <div className="metric-value">
            {snapshot.plans.length + snapshot.missions.length + snapshot.growthGoals.length}
          </div>
          <span className="metric-caption">
            {snapshot.plans.length} piani · {snapshot.missions.length} missioni · {snapshot.growthGoals.length} obiettivi
          </span>
        </div>

        <div className="metric-card">
          <div className="metric-top">
            <span>MEMORIA PERSONALE AI</span>
            <ShieldCheck size={17} />
          </div>
          <div className="metric-value text-value">
            {consent ? "Consenso attivo" : "Disattivata"}
          </div>
          <span className="metric-caption">
            Ultimo salvataggio: {new Date(snapshot.updatedAt).toLocaleString("it-IT")}
          </span>
        </div>
      </div>

      {operationsBlocked && blockedReason && (
        <div
          className="memory-warning"
          role="alert"
          style={{ display: "flex", alignItems: "center", gap: "8px", marginBottom: "12px" }}
        >
          <AlertTriangle size={16} />
          <span>{blockedReason}</span>
        </div>
      )}

      {/* Azioni principali */}
      <div className="panel" style={{ display: "grid", gap: "12px" }}>
        <div className="panel-head">
          <div>
            <span className="eyebrow">OPERAZIONI LOCALI</span>
            <h2>Controllo completo dei tuoi dati</h2>
          </div>
        </div>

        <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
          <button
            type="button"
            className="primary-btn"
            disabled={operationsBlocked || exportBusy}
            onClick={() => void handleExportOperational()}
          >
            <Download size={15} /> {exportBusy ? "Preparazione backup..." : "Esporta dati operativi"}
          </button>

          <button
            type="button"
            className="mood"
            disabled={operationsBlocked}
            onClick={() => {
              setShowImportBox((prev) => !prev);
              setImportPreview(null);
              setImportError(null);
              setOverwriteConfirmed(false);
            }}
          >
            <Upload size={15} /> Importa dati
          </button>

          <button
            type="button"
            className="mood"
            onClick={() => setIntegrityReport(repository.verifyIntegrity())}
          >
            <CheckCircle2 size={15} /> Verifica integrità
          </button>

          <button type="button" className="mood" onClick={onOpenAiMemorySettings}>
            <Settings2 size={15} /> Gestisci memoria AI
          </button>

          {consent && (
            <button type="button" className="mood" onClick={onExportAiMemory}>
              <Download size={15} /> Esporta memoria AI
            </button>
          )}

          {confirmDelete ? (
            <button
              type="button"
              className="mood"
              style={{ borderColor: "#ef4444", color: "#ef4444" }}
              onClick={() => {
                onDeleteOperationalData();
                setExportResult(null);
                setConfirmDelete(false);
              }}
            >
              Conferma eliminazione dati operativi
            </button>
          ) : (
            <button
              type="button"
              className="mood"
              onClick={() => setConfirmDelete(true)}
            >
              <Trash2 size={15} /> Elimina dati operativi
            </button>
          )}
        </div>

        {exportError && (
          <p role="alert" style={{ margin: 0, fontSize: "13px", color: "#f87171" }}>
            {exportError}
          </p>
        )}

        {importNotice && (
          <p role="status" style={{ margin: 0, fontSize: "13px", color: "#34d399" }}>
            {importNotice}
          </p>
        )}

        {/* Pannello esportazione affidabile (anche per Android WebView) */}
        {exportResult?.ok && exportResult.json && (
          <div
            style={{
              display: "grid",
              gap: "10px",
              padding: "12px",
              borderRadius: "10px",
              background: "rgba(255,255,255,0.04)",
              border: "1px solid rgba(52,211,153,0.3)",
            }}
          >
            <div style={{ display: "grid", gap: "4px", fontSize: "13px" }}>
              <strong>
                Backup operativo pronto (Schema v{exportResult.schemaVersion})
              </strong>
              <span>
                Contenuto esportato: <strong>{exportResult.counts.growthGoals}</strong> obiettivi ·{" "}
                <strong>{exportResult.counts.plans}</strong> piani ·{" "}
                <strong>{exportResult.counts.missions}</strong> missioni.
              </span>
              <span>
                Integrità:{" "}
                {exportResult.digestStatus === "computed"
                  ? `SHA-256 calcolato (${exportResult.integrityDigest?.slice(0, 12)}…)`
                  : "Digest SHA-256 non disponibile su questo ambiente"}
              </span>
              {exportResult.warning && (
                <span style={{ color: "#fbbf24" }}>{exportResult.warning}</span>
              )}
            </div>

            <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
              <button
                type="button"
                className="primary-btn"
                onClick={() => void handleCopyExportJson()}
              >
                <Copy size={15} /> Copia JSON
              </button>
              <button
                type="button"
                className="mood"
                onClick={handleSelectAllExportJson}
              >
                Seleziona tutto
              </button>
              <button
                type="button"
                className="mood"
                onClick={handleDownloadExportFile}
              >
                <Download size={15} /> Scarica file .json
              </button>
              <button
                type="button"
                className="mood"
                onClick={() => {
                  setExportResult(null);
                  setCopyStatus(null);
                  setDownloadStatus(null);
                }}
              >
                Chiudi
              </button>
            </div>

            {copyStatus && (
              <p
                role={copyStatus.variant === "success" ? "status" : "alert"}
                style={{
                  margin: 0,
                  fontSize: "13px",
                  color: copyStatus.variant === "success" ? "#34d399" : "#fbbf24",
                }}
              >
                {copyStatus.message}
              </p>
            )}

            {downloadStatus && (
              <p
                role={downloadStatus.variant === "info" ? "status" : "alert"}
                style={{
                  margin: 0,
                  fontSize: "13px",
                  color: downloadStatus.variant === "info" ? "#93c5fd" : "#fbbf24",
                }}
              >
                {downloadStatus.message}
              </p>
            )}

            <label className="field-label" htmlFor="aura-export-json">
              Anteprima JSON di backup (sola lettura, selezionabile manualmente)
            </label>
            <textarea
              ref={exportTextareaRef}
              id="aura-export-json"
              readOnly
              rows={7}
              value={exportResult.json}
              onFocus={(e) => e.currentTarget.select()}
              style={{
                padding: "10px",
                borderRadius: "8px",
                border: "1px solid rgba(255,255,255,0.14)",
                background: "rgba(0,0,0,0.25)",
                color: "inherit",
                fontFamily: "monospace",
                fontSize: "12px",
              }}
            />
          </div>
        )}

        {/* Risultato verifica integrità */}
        {integrityReport && (
          <div
            style={{
              padding: "10px 12px",
              borderRadius: "10px",
              background: "rgba(255,255,255,0.04)",
              border: "1px solid rgba(255,255,255,0.1)",
              fontSize: "13px",
            }}
          >
            <strong>
              Integrità: {integrityReport.valid ? "OK" : "Anomalie rilevate"}
            </strong>{" "}
            · {integrityReport.validRecords}/{integrityReport.totalRecords} record validi (Schema v
            {integrityReport.schemaVersion})
            {integrityReport.issues.length > 0 && (
              <ul style={{ margin: "6px 0 0", paddingLeft: "18px" }}>
                {integrityReport.issues.map((issue, i) => (
                  <li key={i}>{issue}</li>
                ))}
              </ul>
            )}
          </div>
        )}

        {/* Importazione con file picker, incolla manuale, anteprima SHA-256 e conferma */}
        {showImportBox && (
          <div
            style={{
              display: "grid",
              gap: "10px",
              padding: "12px",
              borderRadius: "10px",
              background: "rgba(255,255,255,0.04)",
            }}
          >
            <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", alignItems: "center" }}>
              <input
                ref={fileInputRef}
                type="file"
                accept=".json,application/json"
                id="aura-import-file"
                onChange={handleFileSelected}
                style={{ display: "none" }}
              />
              <button
                type="button"
                className="mood"
                onClick={() => fileInputRef.current?.click()}
              >
                <FileUp size={15} /> Seleziona file .json
              </button>
              {importFileName && (
                <span style={{ fontSize: "12px", opacity: 0.85 }}>
                  File caricato: {importFileName}
                </span>
              )}
            </div>

            <label className="field-label" htmlFor="aura-import-json">
              Oppure incolla il JSON esportato dei dati operativi
            </label>
            <textarea
              id="aura-import-json"
              rows={5}
              value={importText}
              onChange={(e) => {
                setImportText(e.target.value);
                setImportPreview(null);
                setImportError(null);
                setOverwriteConfirmed(false);
              }}
              placeholder='{"exportType":"aura_operational_data", ...}'
              style={{
                padding: "10px",
                borderRadius: "8px",
                border: "1px solid rgba(255,255,255,0.14)",
                background: "rgba(0,0,0,0.2)",
                color: "inherit",
                fontFamily: "monospace",
                fontSize: "12px",
              }}
            />

            <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
              <button
                type="button"
                className="primary-btn"
                disabled={!importText.trim() || importBusy || operationsBlocked}
                onClick={() => void handlePreviewImport()}
              >
                {importBusy ? "Verifica in corso..." : "Anteprima importazione"}
              </button>
              <button
                type="button"
                className="mood"
                onClick={() => {
                  setShowImportBox(false);
                  setImportPreview(null);
                  setImportError(null);
                  setImportText("");
                  setImportFileName(null);
                  setOverwriteConfirmed(false);
                }}
              >
                Annulla
              </button>
            </div>

            {importError && (
              <p role="alert" style={{ margin: 0, fontSize: "13px", color: "#f87171" }}>
                {importError}
              </p>
            )}

            {importPreview && importPreview.valid && (
              <div
                style={{
                  padding: "12px",
                  borderRadius: "8px",
                  border: "1px solid rgba(255,255,255,0.14)",
                  fontSize: "13px",
                  display: "grid",
                  gap: "8px",
                }}
              >
                <strong>Anteprima verificata (Schema v{importPreview.schemaVersion})</strong>
                <span>
                  In ingresso: <strong>{importPreview.incomingGoals}</strong> obiettivi,{" "}
                  <strong>{importPreview.incomingPlans}</strong> piani,{" "}
                  <strong>{importPreview.incomingMissions}</strong> missioni.
                </span>
                <span>
                  Duplicati rilevati:{" "}
                  {importPreview.duplicateGoalIds.length +
                    importPreview.duplicatePlanIds.length +
                    importPreview.duplicateMissionIds.length}{" "}
                  ({importPreview.duplicateGoalIds.length} obiettivi ·{" "}
                  {importPreview.duplicatePlanIds.length} piani ·{" "}
                  {importPreview.duplicateMissionIds.length} missioni)
                </span>
                <span>
                  Integrità backup: <strong>{getDigestStatusLabel(importPreview.digestStatus)}</strong>
                </span>
                {importPreview.warnings && importPreview.warnings.length > 0 && (
                  <ul style={{ margin: 0, paddingLeft: "18px", color: "#fbbf24" }}>
                    {importPreview.warnings.map((w, i) => (
                      <li key={i}>{w}</li>
                    ))}
                  </ul>
                )}

                <div style={{ display: "grid", gap: "6px" }}>
                  <label style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                    <input
                      type="radio"
                      name="aura-import-mode"
                      checked={importMode === "merge"}
                      onChange={() => {
                        setImportMode("merge");
                        setOverwriteConfirmed(false);
                      }}
                    />
                    <span>
                      <strong>Unione (MERGE)</strong> — preserva i record e le preferenze già presenti in caso di ID duplicato.
                    </span>
                  </label>
                  <label style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                    <input
                      type="radio"
                      name="aura-import-mode"
                      checked={importMode === "overwrite"}
                      onChange={() => {
                        setImportMode("overwrite");
                        setOverwriteConfirmed(false);
                      }}
                    />
                    <span>
                      <strong>Sovrascrittura (OVERWRITE)</strong> — sostituisce i dati operativi attuali con il backup.
                    </span>
                  </label>
                </div>

                {importMode === "overwrite" && (
                  <label
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: "8px",
                      color: "#fbbf24",
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={overwriteConfirmed}
                      onChange={(e) => setOverwriteConfirmed(e.target.checked)}
                    />
                    <span>
                      Confermo esplicitamente di voler sostituire tutti i dati operativi locali con questo backup.
                    </span>
                  </label>
                )}

                <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", marginTop: "4px" }}>
                  <button
                    type="button"
                    className="primary-btn"
                    disabled={
                      operationsBlocked ||
                      (importMode === "overwrite" && !overwriteConfirmed)
                    }
                    onClick={handleConfirmImport}
                  >
                    {importMode === "merge"
                      ? "Conferma unione (mantieni esistenti)"
                      : "Conferma sovrascrittura"}
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      <div className="disclaimer">
        <ShieldCheck size={17} />
        <span>
          Separazione privacy: il salvataggio locale dei piani e delle missioni non autorizza mai Gemini a utilizzarli come memoria personale AI senza il tuo consenso esplicito. Il backup operativo non include credenziali, API key o memoria AI.
        </span>
      </div>
    </section>
  );
}
