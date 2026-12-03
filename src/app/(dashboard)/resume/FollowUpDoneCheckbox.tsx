"use client";

import { useState, useTransition } from "react";
import { markFollowUpDoneAction } from "./actions";

// Case « Suivi fait » d'une ligne du Suivi 30 jours : la ligne disparaît une fois cochée.
export function FollowUpDoneCheckbox({ kind, refId }: { kind: string; refId: string }) {
  const [isPending, startTransition] = useTransition();
  const [checked, setChecked] = useState(false);
  const [error, setError] = useState<string | null>(null);

  return (
    <span className="flex shrink-0 items-center">
      <input
        type="checkbox"
        title="Suivi fait"
        aria-label="Suivi fait"
        checked={checked}
        disabled={isPending || checked}
        onChange={() => {
          setChecked(true);
          setError(null);
          startTransition(async () => {
            const result = await markFollowUpDoneAction(kind, refId);
            if (result.error) {
              setChecked(false);
              setError(result.error);
            }
          });
        }}
        className="h-4 w-4 cursor-pointer rounded border-slate-300 text-indigo-600 disabled:cursor-default"
      />
      {error && <span className="ml-1 max-w-[10rem] text-[11px] text-red-600">{error}</span>}
    </span>
  );
}
