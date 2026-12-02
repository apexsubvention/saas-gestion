import type { SupabaseClient } from "@supabase/supabase-js";
import { grantProjectsService } from "@/server/services/grantProjects.service";
import { grantAgreementsService } from "@/server/services/grantAgreements.service";
import { resolveProjectTotalCost } from "@/features/billing/projectTotal";

// Coût total du projet connu pour un dossier (fiche du dossier, sinon subvention ÷ taux) -- voir
// src/features/billing/projectTotal.ts. null si inconnu ou en cas d'erreur (jamais bloquant).
export async function loadKnownProjectTotalCost(supabase: SupabaseClient, grantProjectId: string): Promise<number | null> {
  try {
    const [project, agreements] = await Promise.all([
      grantProjectsService(supabase).get(grantProjectId),
      grantAgreementsService(supabase).listByProject(grantProjectId),
    ]);
    if (!project) return null;
    return resolveProjectTotalCost(project as any, (agreements[0] as any) ?? null);
  } catch {
    return null;
  }
}
