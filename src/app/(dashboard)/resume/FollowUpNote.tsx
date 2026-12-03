"use client";

import { useState, useTransition } from "react";
import { saveFollowUpNoteAction } from "./actions";

// Jade : note personnelle sous une ligne du Suivi 30 jours. Enregistrée quand on quitte le champ.
export function FollowUpNote({ kind, refId, initialNote }: { kind: string; refId: string; initialNote: string }) {
  const [note, setNote] = useState(initialNote);
  const [saved, setSaved] = useState(initialNote);
  const [isPending, startTransition] = useTransition();
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);

  function save() {
    if (note.trim() === saved.trim()) return;
    setStatus(null);
    startTransition(async () => {
      const result = await saveFollowUpNoteAction(kind, refId, note);
      if (result.error) {
        setStatus({ ok: false, text: result.error });
      } else {
        setSaved(note);
        setStatus({ ok: true, text: "Note enregistrée" });
      }
    });
  }

  return (
    <div className="px-4 pb-2.5 pl-10">
      <textarea
        value={note}
        onChange={(e) => setNote(e.target.value)}
        onBlur={save}
        rows={note.includes("\n") || note.length > 60 ? 2 : 1}
        placeholder="Ajouter une note…"
        maxLength={4000}
        className="w-full resize-y rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-xs text-slate-700 placeholder:text-slate-400 focus:border-indigo-300 focus:bg-white focus:outline-none"
      />
      {(isPending || status) && (
        <p className={`mt-0.5 text-[11px] ${isPending ? "text-slate-400" : status?.ok ? "text-emerald-700" : "text-red-600"}`}>
          {isPending ? "Enregistrement…" : status?.text}
        </p>
      )}
    </div>
  );
}
