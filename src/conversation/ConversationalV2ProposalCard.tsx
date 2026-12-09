import { Check, ShieldAlert, X } from "lucide-react";
import type { ConversationalV2PendingProposalEntry } from "./conversationalV2ChatOrchestrator";

interface ConversationalV2ProposalCardProps {
  entry: ConversationalV2PendingProposalEntry;
  busy?: boolean;
  onConfirm: (proposalId: string, proposalDigest: string) => void;
  onCancel: (proposalId: string) => void;
}

function getProposalScopeLabel(entry: ConversationalV2PendingProposalEntry): string {
  if (entry.proposal.domain === "goal") return "OBIETTIVO PERSONALE";
  if (entry.proposal.domain === "plan") return "PIANO PERSONALE";
  return "DATI PERSONALI";
}

function getProposalHeading(entry: ConversationalV2PendingProposalEntry): string {
  const intent = entry.proposal.intent;
  if (intent === "DELETE_GOAL" || intent === "DELETE_PLAN") {
    return "Conferma richiesta prima dell'eliminazione";
  }
  return "Proposta in attesa di conferma";
}

export function ConversationalV2ProposalCard({
  entry,
  busy = false,
  onConfirm,
  onCancel,
}: ConversationalV2ProposalCardProps) {
  const { proposal, summaryText, originalInput } = entry;
  const scopeLabel = getProposalScopeLabel(entry);
  const heading = getProposalHeading(entry);

  return (
    <div
      className="panel"
      role="region"
      aria-label={`Proposta operativa in attesa di conferma: ${originalInput}`}
      data-proposal-id={proposal.proposalId}
      style={{ marginTop: "0.75rem", marginBottom: "0.75rem" }}
    >
      <div className="panel-head">
        <div>
          <span className="eyebrow">CONFERMA ESPLICITA · {scopeLabel}</span>
          <h3>{heading}</h3>
        </div>
        <span className="panel-icon">
          <ShieldAlert size={18} />
        </span>
      </div>
      <p style={{ marginBottom: "0.5rem" }}>{summaryText}</p>
      <p style={{ fontSize: "0.85rem", opacity: 0.8, marginBottom: "0.75rem" }}>
        Richiesta originale: &ldquo;{originalInput}&rdquo;
      </p>
      <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap" }}>
        <button
          type="button"
          className="primary-btn"
          aria-label={`Conferma proposta: ${originalInput}`}
          onClick={() => onConfirm(proposal.proposalId, proposal.proposalDigest)}
          disabled={busy}
        >
          <Check size={15} /> Conferma
        </button>
        <button
          type="button"
          className="secondary-btn"
          style={{ padding: "11px 15px", fontSize: "11px", borderRadius: "9px" }}
          aria-label={`Annulla proposta: ${originalInput}`}
          onClick={() => onCancel(proposal.proposalId)}
          disabled={busy}
        >
          <X size={15} /> Annulla
        </button>
      </div>
    </div>
  );
}
