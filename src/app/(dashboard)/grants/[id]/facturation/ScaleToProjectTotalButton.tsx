"use client";

import { useFormState, useFormStatus } from "react-dom";
import { scaleBillingLineItemsToProjectTotalAction, type BillingActionResult } from "./actions";

const initialState: BillingActionResult = { error: null };

function SubmitButton({ label }: { label: string }) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" disabled={pending} className="rounded-md bg-amber-600 px-3 py-1.5 text-xs font-medium text-white disabled:opacity-50">
      {pending ? "Ajustement…" : label}
    </button>
  );
}

export function ScaleToProjectTotalButton({ grantProjectId, label }: { grantProjectId: string; label: string }) {
  const [state, formAction] = useFormState(scaleBillingLineItemsToProjectTotalAction.bind(null, grantProjectId), initialState);
  return (
    <form action={formAction} className="flex flex-wrap items-center gap-2">
      <SubmitButton label={label} />
      {state.error && <span className="text-xs text-red-600">{state.error}</span>}
      {state.ok && <span className="text-xs text-emerald-700">{state.info ?? "Fait ✓"}</span>}
    </form>
  );
}
