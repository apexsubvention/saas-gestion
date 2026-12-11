"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { requireOrgContext } from "@/lib/permissions";
import { formatCaughtError } from "@/lib/errors";
import { grantProjectsService } from "@/server/services/grantProjects.service";
import { grantAgreementsService } from "@/server/services/grantAgreements.service";
import { billingLineItemsService } from "@/server/services/billingLineItems.service";
import { billingInstallmentsService } from "@/server/services/billingInstallments.service";
import { logDossierEvent } from "@/server/services/audit";
import { analyzeConventionActivities } from "@/features/billing/analyzeConventionActivities";
import { analyzableMime, invoiceAnalysisAvailable, MAX_INVOICE_BYTES } from "@/features/invoices/analyzeInvoice";
import { SITEGROW_LEVEL_LABELS } from "@/features/billing/sitegrowPackages";
import { loadKnownProjectTotalCost } from "@/server/services/projectTotalCost.service";
import { scaleToProjectTotal } from "@/features/billing/projectTotal";

export type BillingActionResult = { error: string | null; ok?: boolean; info?: string | null };

type BillingContext = {
  supabase: Awaited<ReturnType<typeof createClient>>;
  project: any;
  clientName: string;
  programName: string;
  projectStart: string | null;
  projectEnd: string | null;
};

// Union discriminée par `ok` -- même précaution que src/app/(dashboard)/grants/[id]/ddr/actions.ts
// (loadDdrContext) : plus fiable qu'un `"error" in context` pour que TypeScript distingue
// correctement les deux branches.
type BillingContextResult = { ok: true; context: BillingContext } | { ok: false; error: string };

async function loadBillingContext(grantProjectId: string): Promise<BillingContextResult> {
  const supabase = await createClient();
  const project: any = await grantProjectsService(supabase).get(grantProjectId);
  if (!project) return { ok: false, error: "Dossier introuvable." };
  const agreements = await grantAgreementsService(supabase).listByProject(grantProjectId);
  const agreement = agreements[0] ?? null;
  const projectStart = agreement?.project_start ?? project.official_start_date ?? null;
  const projectEnd = agreement?.project_end ?? project.official_end_date ?? null;
  return {
    ok: true,
    context: {
      supabase,
      project,
      clientName: project.clients?.name ?? "Client",
      programName: project.grant_programs?.name ?? "Programme",
      projectStart,
      projectEnd,
    },
  };
}

function refresh(grantProjectId: string) {
  revalidatePath(`/grants/${grantProjectId}/facturation`);
  revalidatePath(`/grants/${grantProjectId}`);
}

// Téléversement de la convention : lecture par l'IA des activités/postes budgétaires acceptés et de
// leur montant, qui REMPLACENT la liste actuelle (à valider/corriger ensuite -- rien n'est utilisé
// pour générer les versements tant que l'utilisateur n'a pas revu cette liste).
export async function analyzeBillingConventionAction(grantProjectId: string, _prev: BillingActionResult, formData: FormData): Promise<BillingActionResult> {
  const ctx = await requireOrgContext();
  const file = formData.get("file");
  if (!(file instanceof File) || file.size === 0) return { error: "Choisis un fichier (PDF ou image) à téléverser." };
  if (!invoiceAnalysisAvailable()) return { error: "La lecture automatique n'est pas configurée (ANTHROPIC_API_KEY)." };
  const mime = analyzableMime(file.name);
  if (!mime) return { error: "Seuls les PDF et images peuvent être lus automatiquement." };
  if (file.size > MAX_INVOICE_BYTES) return { error: "Fichier trop volumineux pour la lecture automatique (4 Mo maximum)." };

  const supabase = await createClient();
  try {
    const activities = await analyzeConventionActivities(
      { bytes: await file.arrayBuffer(), mime },
      { knownProjectTotalCost: await loadKnownProjectTotalCost(supabase, grantProjectId) }
    );
    if (activities.length === 0) return { error: "Convention lue, mais aucune activité ou montant exploitable n'a été trouvé -- ajoute-les à la main ci-dessous." };
    await billingLineItemsService(supabase).replaceAll(
      ctx.organizationId,
      grantProjectId,
      activities.map((a) => ({
        label: a.label,
        description: a.description,
        amount: a.amount ?? 0,
        hours: a.hours,
        // Jade : un salaire interne n'est jamais facturé -- décoché d'office, raison « Salaire interne ».
        included_in_billing: !a.is_salary,
        exclusion_reason: a.is_salary ? ("internal_salary" as const) : null,
      })),
      "ai"
    );
    await logDossierEvent(supabase, ctx, {
      grant_project_id: grantProjectId,
      kind: "billing_activities_extracted",
      title: `${activities.length} activité(s) extraite(s) de la convention pour l'aide à la facturation`,
      source: "ai",
    });
    refresh(grantProjectId);
    return { error: null, ok: true, info: `${activities.length} activité(s)/poste(s) détecté(s) -- vérifie et corrige la liste ci-dessous avant de générer les versements.` };
  } catch (e) {
    return { error: formatCaughtError(e) };
  }
}

// Édition en bloc de la liste des activités/postes budgétaires acceptés (ajout, retrait, correction
// d'un montant extrait automatiquement, ou saisie entièrement manuelle).
export async function saveBillingLineItemsAction(grantProjectId: string, _prev: BillingActionResult, formData: FormData): Promise<BillingActionResult> {
  const ctx = await requireOrgContext();
  const supabase = await createClient();
  try {
    const count = Number(formData.get("item_count") ?? 0);
    const items: { label: string; description: string | null; amount: number; hours: number | null; included_in_billing: boolean; exclusion_reason: "internal_salary" | "redistribute_supplier" | "new_supplier" | null; supplier_id: string | null; subsidy_rate: number | null }[] = [];
    for (let i = 0; i < count; i++) {
      const label = String(formData.get(`item_label_${i}`) ?? "").trim();
      if (!label) continue;
      const description = textOrNull(formData.get(`item_description_${i}`), 2000);
      const amount = numberOrZero(formData.get(`item_amount_${i}`));
      const hours = numberOrNull(formData.get(`item_hours_${i}`));
      const included = formData.get(`item_included_${i}`) !== "false"; // par défaut true si absent
      const reasonRaw = String(formData.get(`item_exclusion_reason_${i}`) ?? "");
      const reason = reasonRaw === "internal_salary" || reasonRaw === "redistribute_supplier" || reasonRaw === "new_supplier" ? reasonRaw : null;
      const supplierId = String(formData.get(`item_supplier_id_${i}`) ?? "").trim() || null;
      // Taux d'aide spécifique (0061) : saisi en % (0-100) dans le formulaire, converti en fraction ici.
      const ratePercent = numberOrNull(formData.get(`item_subsidy_rate_${i}`));
      const subsidyRate = ratePercent != null ? Math.round((ratePercent / 100) * 10000) / 10000 : null;
      items.push({ label, description, amount, hours, included_in_billing: included, exclusion_reason: reason, supplier_id: supplierId, subsidy_rate: subsidyRate });
    }
    await billingLineItemsService(supabase).replaceAll(ctx.organizationId, grantProjectId, items, "manual");
    refresh(grantProjectId);
    return { error: null, ok: true };
  } catch (e) {
    return { error: formatCaughtError(e) };
  }
}

const countSchema = z.coerce.number().int().min(1, "Au moins 1 versement.").max(36, "36 versements maximum en un lot.");

// Génération initiale du calendrier complet de versements (refuse si des versements existent déjà).
export async function generateBillingScheduleAction(grantProjectId: string, _prev: BillingActionResult, formData: FormData): Promise<BillingActionResult> {
  const ctx = await requireOrgContext();
  const parsedCount = countSchema.safeParse(formData.get("count"));
  if (!parsedCount.success) return { error: parsedCount.error.issues[0]?.message ?? "Nombre de versements invalide." };
  const count = parsedCount.data;

  const result = await loadBillingContext(grantProjectId);
  if (!result.ok) return { error: result.error };
  const context = result.context;
  if (!context.projectStart || !context.projectEnd) return { error: "Les dates de début et de fin du projet doivent être connues (entente ou dossier) avant de générer les versements." };

  try {
    await billingInstallmentsService(context.supabase).generateSchedule({
      organizationId: ctx.organizationId,
      grantProjectId,
      clientName: context.clientName,
      programName: context.programName,
      projectName: context.project.name,
      projectStart: context.projectStart,
      projectEnd: context.projectEnd,
      count,
    });
    await logDossierEvent(context.supabase, ctx, {
      grant_project_id: grantProjectId,
      kind: "billing_schedule_generated",
      title: `Calendrier de ${count} versement(s) de facturation généré`,
      source: "ai",
    });
    refresh(grantProjectId);
    return { error: null, ok: true };
  } catch (e) {
    return { error: formatCaughtError(e) };
  }
}

// Jade : clients enfants de Sitegrow -- calendrier selon le forfait signé (ou le forfait supérieur) :
// factures mensuelles au prix du forfait, solde sur la dernière. Voir src/features/billing/sitegrowPackages.ts.
const sitegrowSchema = z.object({
  level: z.enum(["essentiel", "optimisation", "domination"]),
  tier: z.coerce.number().refine((n) => n === 3 || n === 6 || n === 12, "Engagement invalide."),
  monthly_price: z.coerce.number().min(0).max(100_000).optional(),
});

export async function generateSitegrowScheduleAction(grantProjectId: string, _prev: BillingActionResult, formData: FormData): Promise<BillingActionResult> {
  const ctx = await requireOrgContext();
  const parsed = sitegrowSchema.safeParse({
    level: formData.get("level"),
    tier: formData.get("tier"),
    monthly_price: formData.get("monthly_price") || undefined,
  });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Forfait invalide." };

  const result = await loadBillingContext(grantProjectId);
  if (!result.ok) return { error: result.error };
  const context = result.context;
  if (!context.projectStart || !context.projectEnd) return { error: "Les dates de début et de fin du projet doivent être connues (entente ou dossier) avant de générer les versements." };

  try {
    await billingInstallmentsService(context.supabase).generateSitegrowSchedule({
      organizationId: ctx.organizationId,
      grantProjectId,
      clientName: context.clientName,
      programName: context.programName,
      projectName: context.project.name,
      projectStart: context.projectStart,
      projectEnd: context.projectEnd,
      level: parsed.data.level,
      tier: parsed.data.tier as 3 | 6 | 12,
      monthlyPrice: parsed.data.monthly_price || undefined,
    });
    await logDossierEvent(context.supabase, ctx, {
      grant_project_id: grantProjectId,
      kind: "billing_schedule_generated",
      title: `Calendrier de facturation généré selon le forfait Sitegrow (${SITEGROW_LEVEL_LABELS[parsed.data.level]}, versements mensuels + solde à la fin)`,
      source: "manual",
    });
    refresh(grantProjectId);
    return { error: null, ok: true };
  } catch (e) {
    return { error: formatCaughtError(e) };
  }
}

// Ajuste le nombre de versements RESTANTS (le client ne facture pas à chaque période prévue) : les
// versements déjà marqués « facturé » sont préservés, le reste est régénéré à partir de la date suivante.
export async function regenerateBillingRemainingAction(grantProjectId: string, _prev: BillingActionResult, formData: FormData): Promise<BillingActionResult> {
  const ctx = await requireOrgContext();
  const parsedCount = countSchema.safeParse(formData.get("count"));
  if (!parsedCount.success) return { error: parsedCount.error.issues[0]?.message ?? "Nombre de versements invalide." };
  const count = parsedCount.data;

  const result = await loadBillingContext(grantProjectId);
  if (!result.ok) return { error: result.error };
  const context = result.context;
  if (!context.projectEnd) return { error: "La date de fin du projet doit être connue (entente ou dossier)." };

  try {
    await billingInstallmentsService(context.supabase).regenerateRemaining({
      organizationId: ctx.organizationId,
      grantProjectId,
      clientName: context.clientName,
      programName: context.programName,
      projectName: context.project.name,
      projectEnd: context.projectEnd,
      newRemainingCount: count,
    });
    await logDossierEvent(context.supabase, ctx, {
      grant_project_id: grantProjectId,
      kind: "billing_schedule_adjusted",
      title: `Calendrier des versements restants ajusté (${count} restant(s))`,
      source: "manual",
    });
    refresh(grantProjectId);
    return { error: null, ok: true };
  } catch (e) {
    return { error: formatCaughtError(e) };
  }
}

// Édition d'un versement : texte de facture et montant restent librement modifiables, y compris ce
// qui a été rédigé/réparti automatiquement.
export async function updateBillingInstallmentAction(grantProjectId: string, installmentId: string, _prev: BillingActionResult, formData: FormData): Promise<BillingActionResult> {
  const ctx = await requireOrgContext();
  const supabase = await createClient();
  try {
    await billingInstallmentsService(supabase).update(installmentId, {
      invoice_description: textOrNull(formData.get("invoice_description"), 4000),
      amount: numberOrZero(formData.get("amount")),
    });
    // Jade : une modification du plan de facturation remet le dossier dans le Suivi 30 jours.
    await logDossierEvent(supabase, ctx, { grant_project_id: grantProjectId, kind: "billing_installment_updated", title: "Versement de facturation modifié", source: "manual" });
    refresh(grantProjectId);
    return { error: null, ok: true };
  } catch (e) {
    return { error: formatCaughtError(e) };
  }
}

// Marque/démarque un versement comme réellement facturé -- un versement « submitted » est préservé
// tel quel par « Ajuster les versements restants » (voir billingInstallments.service.ts).
export async function setBillingInstallmentStatusAction(grantProjectId: string, installmentId: string, status: "draft" | "submitted"): Promise<BillingActionResult> {
  await requireOrgContext();
  const supabase = await createClient();
  try {
    await billingInstallmentsService(supabase).update(installmentId, { status });
    refresh(grantProjectId);
    return { error: null, ok: true };
  } catch (e) {
    return { error: formatCaughtError(e) };
  }
}

// Retire la facture reçue du client sur un versement (0054) -- ex. le client s'est trompé de
// fichier et doit retéléverser. Ne supprime jamais le document lui-même (il reste dans la
// bibliothèque du dossier, au cas où) -- seulement le lien/l'horodatage sur ce versement, pour
// que la carte redevienne « facture non reçue » et que le client puisse recommencer.
export async function clearInstallmentClientInvoiceAction(grantProjectId: string, installmentId: string): Promise<BillingActionResult> {
  await requireOrgContext();
  const supabase = await createClient();
  try {
    await billingInstallmentsService(supabase).update(installmentId, {
      client_invoice_document_id: null,
      client_invoice_uploaded_at: null,
      client_invoice_uploaded_by: null,
    });
    refresh(grantProjectId);
    return { error: null, ok: true };
  } catch (e) {
    return { error: formatCaughtError(e) };
  }
}

export async function deleteBillingInstallmentAction(grantProjectId: string, installmentId: string, installmentNumber: number): Promise<BillingActionResult> {
  const ctx = await requireOrgContext();
  const supabase = await createClient();
  try {
    const removed = await billingInstallmentsService(supabase).remove(installmentId);
    if (removed === 0) return { error: "Suppression refusée." };
    await logDossierEvent(supabase, ctx, { grant_project_id: grantProjectId, kind: "billing_installment_deleted", title: `Versement de facturation n°${installmentNumber} supprimé`, source: "manual" });
    refresh(grantProjectId);
    return { error: null, ok: true };
  } catch (e) {
    return { error: formatCaughtError(e) };
  }
}

function textOrNull(v: FormDataEntryValue | null, max: number): string | null {
  const s = (v ?? "").toString().trim();
  return s ? s.slice(0, max) : null;
}
function numberOrZero(v: FormDataEntryValue | null): number {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}
function numberOrNull(v: FormDataEntryValue | null): number | null {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

// Jade : remonter les montants des activités au coût total du projet (ex. Vélozone : 10 500 $ et
// non 5 250 $ de subvention) quand la liste actuelle ne totalise que la portion subvention. Bouton
// « Ajuster au coût total » de l'Aide à la facturation -- voir src/features/billing/projectTotal.ts.
export async function scaleBillingLineItemsToProjectTotalAction(grantProjectId: string, _prev: BillingActionResult, _formData: FormData): Promise<BillingActionResult> {
  const ctx = await requireOrgContext();
  const supabase = await createClient();
  try {
    const projectTotal = await loadKnownProjectTotalCost(supabase, grantProjectId);
    if (projectTotal == null) return { error: "Coût total du projet inconnu : renseigne-le dans la fiche du dossier (ou le montant de la subvention et le taux d'aide)." };
    const items = await billingLineItemsService(supabase).listByProject(grantProjectId);
    const { items: scaled, scaled: changed } = scaleToProjectTotal(
      items.map((it) => ({ ...it, amount: Number(it.amount ?? 0), description: it.description })),
      projectTotal
    );
    if (!changed) return { error: null, ok: true, info: "Les montants correspondent déjà au coût total du projet." };
    await billingLineItemsService(supabase).replaceAll(
      ctx.organizationId,
      grantProjectId,
      scaled.map((it) => ({
        label: it.label,
        description: it.description,
        amount: Number(it.amount ?? 0),
        hours: it.hours,
        included_in_billing: it.included_in_billing,
        exclusion_reason: it.exclusion_reason,
        supplier_id: it.supplier_id,
        subsidy_rate: it.subsidy_rate,
      })),
      "manual"
    );
    refresh(grantProjectId);
    return { error: null, ok: true };
  } catch (e) {
    return { error: formatCaughtError(e) };
  }
}

// Jade : lire une convention DÉJÀ téléversée dans le dossier (catégorie « Convention ») au lieu de
// la téléverser une 2e fois. Le fichier est lu directement depuis le stockage Supabase : pas de
// limite de 4 Mo d'envoi par le navigateur (seulement celle de la lecture par Claude, 20 Mo ici).
const MAX_STORED_CONVENTION_BYTES = 20_000_000;

export async function analyzeStoredConventionAction(grantProjectId: string, documentId: string): Promise<BillingActionResult> {
  const ctx = await requireOrgContext();
  if (!invoiceAnalysisAvailable()) return { error: "La lecture automatique n'est pas configurée (ANTHROPIC_API_KEY)." };
  const supabase = await createClient();
  try {
    const { data: doc, error: docError } = await supabase
      .from("documents")
      .select("id, filename, storage_path, size, grant_project_id")
      .eq("id", documentId)
      .maybeSingle();
    if (docError) throw docError;
    if (!doc || doc.grant_project_id !== grantProjectId) return { error: "Document introuvable dans ce dossier." };
    const mime = analyzableMime(doc.filename);
    if (!mime) return { error: "Seuls les PDF et images peuvent être lus automatiquement." };
    if (doc.size != null && Number(doc.size) > MAX_STORED_CONVENTION_BYTES) return { error: "Fichier trop volumineux pour la lecture automatique (20 Mo maximum)." };

    const { data: blob, error: dlError } = await supabase.storage.from("apex-documents").download(doc.storage_path);
    if (dlError || !blob) throw dlError ?? new Error("Fichier introuvable dans le stockage.");

    const activities = await analyzeConventionActivities(
      { bytes: await blob.arrayBuffer(), mime },
      { knownProjectTotalCost: await loadKnownProjectTotalCost(supabase, grantProjectId), maxBytes: MAX_STORED_CONVENTION_BYTES }
    );
    if (activities.length === 0) return { error: "Convention lue, mais aucune activité ou montant exploitable n'a été trouvé -- ajoute-les à la main ci-dessous." };
    await billingLineItemsService(supabase).replaceAll(
      ctx.organizationId,
      grantProjectId,
      activities.map((a) => ({
        label: a.label,
        description: a.description,
        amount: a.amount ?? 0,
        hours: a.hours,
        included_in_billing: !a.is_salary,
        exclusion_reason: a.is_salary ? ("internal_salary" as const) : null,
      })),
      "ai"
    );
    await logDossierEvent(supabase, ctx, {
      grant_project_id: grantProjectId,
      kind: "billing_activities_extracted",
      title: `${activities.length} activité(s) extraite(s) de la convention « ${doc.filename} » pour l'aide à la facturation`,
      source: "ai",
    });
    refresh(grantProjectId);
    return { error: null, ok: true, info: `${activities.length} activité(s)/poste(s) détecté(s) -- vérifie et corrige la liste ci-dessous avant de générer les versements.` };
  } catch (e) {
    return { error: formatCaughtError(e) };
  }
}
