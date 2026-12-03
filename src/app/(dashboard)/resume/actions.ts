"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { requireOrgContext } from "@/lib/permissions";
import { formatCaughtError } from "@/lib/errors";

const KINDS = new Set(["claim", "ddr", "deposit", "new_dossier", "billing_plan"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Jade : « Suivi fait » -- retire un élément du Suivi 30 jours du Résumé (table follow_up_done, 0085).
export async function markFollowUpDoneAction(kind: string, refId: string): Promise<{ error: string | null }> {
  const ctx = await requireOrgContext();
  if (!KINDS.has(kind) || !UUID.test(refId)) return { error: "Élément de suivi invalide." };
  const supabase = await createClient();
  try {
    // follow_up_done (0085) n'est pas dans les types générés.
    const { error } = await (supabase as any)
      .from("follow_up_done")
      .upsert(
        { organization_id: ctx.organizationId, kind, ref_id: refId, done_by: ctx.organizationUserId },
        { onConflict: "organization_id,kind,ref_id", ignoreDuplicates: true }
      );
    if (error) {
      if (/follow_up_done/.test(error.message ?? "")) return { error: "La case « Suivi fait » n'est pas encore activée : la mise à jour 0085 doit être passée dans Supabase." };
      throw error;
    }
  } catch (e) {
    return { error: formatCaughtError(e) };
  }
  revalidatePath("/resume");
  return { error: null };
}
