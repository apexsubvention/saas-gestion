"use client";

// Jade (0083) : téléverser l'entente de service signée entre Apex et le client. Même action
// que le formulaire de l'onglet Documents (uploadDocumentAction), mais la catégorie est fixée
// à "service_agreement" -- pas de liste déroulante, pour éviter de la classer par erreur
// comme « Convention » (qui est la convention avec le bailleur de fonds).
import { useFormState, useFormStatus } from "react-dom";
import { uploadDocumentAction, type UploadDocumentFormState } from "./actions";
import { FileInput } from "@/components/forms/FileInput";

function SubmitButton({ hasAgreement }: { hasAgreement: boolean }) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" disabled={pending} className="rounded-md bg-neutral-900 px-3 py-2 text-sm font-medium text-white disabled:opacity-50">
      {pending ? "Envoi..." : hasAgreement ? "Ajouter une nouvelle version" : "Téléverser l'entente"}
    </button>
  );
}

export function ServiceAgreementForm({ clientId, hasAgreement }: { clientId: string; hasAgreement: boolean }) {
  const action = uploadDocumentAction.bind(null, clientId);
  const initialState: UploadDocumentFormState = { error: null };
  const [state, formAction] = useFormState(action, initialState);

  return (
    <form action={formAction} className="flex flex-wrap items-end gap-3">
      <input type="hidden" name="category" value="service_agreement" />
      <div className="space-y-1">
        <label className="text-sm font-medium text-neutral-700">Entente signée (PDF)</label>
        <FileInput name="file" required accept=".pdf,image/*" className="text-sm" />
      </div>
      <SubmitButton hasAgreement={hasAgreement} />
      {state.error && <p className="w-full text-sm text-red-600">{state.error}</p>}
    </form>
  );
}
