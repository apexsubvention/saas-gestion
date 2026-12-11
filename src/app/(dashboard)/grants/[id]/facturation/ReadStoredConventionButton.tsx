"use client";

import { useState, useTransition } from "react";
import { analyzeStoredConventionAction, type BillingActionResult } from "./actions";

// Jade : « Lire cette convention » -- utilise une convention déjà téléversée dans le dossier.
export function ReadStoredConventionButton({ grantProjectId, documentId, filename }: { grantProjectId: string; documentId: string; filename: string }) {
  const [isPending, startTransition] = useTransition();
  const [result, setResult] = useState<BillingActionResult | null>(null);

  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <span className="text-neutral-700">{filename}</span>
      <button
        type="button"
        disabled={isPending}
        onClick={() => {
          if (!confirm("Ceci remplace la liste actuelle des activités par ce qui est lu dans cette convention. Continuer ?")) return;
          setResult(null);
          startTransition(async () => setResult(await analyzeStoredConventionAction(grantProjectId, documentId)));
        }}
        className="rounded-md bg-neutral-900 px-3 py-1.5 text-xs font-medium text-white disabled:opacity-50"
      >
        {isPending ? "Lecture… (jusqu'à 1 minute)" : "Lire cette convention"}
      </button>
      {result?.error && <span className="text-xs text-red-600">{result.error}</span>}
      {result?.ok && <span className="text-xs text-emerald-700">{result.info ?? "Fait ✓"}</span>}
    </div>
  );
}
