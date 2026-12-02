"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { grantProjectsService } from "@/server/services/grantProjects.service";
import { programSnapshotService } from "@/server/services/programSnapshot.service";
import { documentsService } from "@/server/services/documents.service";
import { claimsService } from "@/server/services/claims.service";
import { scheduleDismissalsService } from "@/server/services/scheduleDismissals.service";
import { tasksService } from "@/server/services/tasks.service";
import { milestonesService } from "@/server/services/milestones.service";
import { projectSuppliersService } from "@/server/services/projectSuppliers.service";
import { grantAgreementsRepository } from "@/server/repositories/grantAgreements.repository";
import { requireOrgContext } from "@/lib/permissions";
import { grantAgreementsService } from "@/server/services/grantAgreements.service";
import { saveAgreementSchema } from "@/features/grants/agreementSchema";
import { GRANT_PROJECT_STATUS_LABELS, DOCUMENT_CATEGORY_LABELS } from "@/features/grants/constants";
import { formatCaughtError } from "@/lib/errors";
import { logDossierEvent } from "@/server/services/audit";
import { notifyUser } from "@/server/services/notifications.service";
import { aiSuggestionsService } from "@/server/services/aiSuggestions.service";
import { analyzeConventionFile, hasAgreementTerms } from "@/features/conventions/analyzeConvention";
import { analyzeConventionActivities } from "@/features/billing/analyzeConventionActivities";
import { billingLineItemsService } from "@/server/services/billingLineItems.service";
import { loadKnownProjectTotalCost } from "@/server/services/projectTotalCost.service";
import { supplierLedgerService } from "@/server/services/supplierLedger.service";
import { analyzableMime, analyzeInvoiceFile, invoiceAnalysisAvailable, MAX_INVOICE_BYTES } from "@/features/invoices/analyzeInvoice";
import { analyzeDdrReportFile } from "@/features/ddr/analyzeDdrReport";

const moneyCad = (n: number | null) => (n == null ? "montant illisible" : new Intl.NumberFormat("fr-CA", { style: "currency", currency: "CAD" }).format(n));

// Convention / entente téléversée : Apex la lit et PROPOSE (fournisseurs, montant, taux, dates) ; rien n'est
// appliqué sans confirmation dans le panneau « Apex a détecté… ».
async function analyzeUploadedConvention(
  supabase: Awaited<ReturnType<typeof createClient>>,
  ctx: { organizationId: string; organizationUserId: string },
  grantProjectId: string,
  clientId: string,
  documentId: string,
  file: File
): Promise<string | null> {
  if (!invoiceAnalysisAvailable()) return "Document téléversé. La lecture automatique n'est pas configurée (ANTHROPIC_API_KEY).";
  const mime = analyzableMime(file.name);
  if (!mime) return "Document téléversé. Seuls les PDF et images peuvent être lus automatiquement.";
  if (file.size > MAX_INVOICE_BYTES) return "Document téléversé. Fichier trop volumineux pour la lecture automatique (4 Mo max).";
  let message: string;
  try {
    const extraction = await analyzeConventionFile({ bytes: await file.arrayBuffer(), mime });
    if (!extraction.is_agreement) {
      message = "Document téléversé, mais il ne ressemble pas à une convention ou à une entente : aucune proposition.";
    } else {
      const count = await aiSuggestionsService(supabase).createFromConvention(ctx, grantProjectId, clientId, documentId, extraction);
      if (count === 0) {
        message = "Convention lue, mais aucune information exploitable n'a été trouvée.";
      } else {
        const { data: owner } = await supabase.from("grant_projects").select("owner_id, name").eq("id", grantProjectId).maybeSingle();
        await notifyUser(supabase, ctx, { userId: (owner as { owner_id: string | null } | null)?.owner_id ?? null, type: "ai_review", message: `${count} proposition(s) à confirmer dans la convention téléversée (${(owner as { name: string } | null)?.name ?? "dossier"})`, href: `/grants/${grantProjectId}`, entity_type: "grant_project", entity_id: grantProjectId });
        message = `Convention lue : ${count} proposition(s) à confirmer dans le panneau « Apex a détecté… » ci-dessous (fournisseurs${hasAgreementTerms(extraction) ? ", montant, taux et dates" : ""}).`;
      }
    }
  } catch (e) {
    return `Document téléversé, mais sa lecture automatique a échoué (${formatCaughtError(e)}).`;
  }

  // Jade (0058) : le même téléversement alimente aussi, automatiquement, l'aide à la facturation
  // (activités/postes budgétaires acceptés) -- décision prise avec Jade : seulement si la liste est
  // encore vide, pour ne jamais écraser un travail déjà fait à la main lors d'un re-téléversement
  // d'une convention modifiée. Best-effort : un échec ici ne fait jamais échouer le téléversement,
  // déjà enregistré à ce stade.
  try {
    const existingItems = await billingLineItemsService(supabase).listByProject(grantProjectId);
    if (existingItems.length === 0) {
      const activities = await analyzeConventionActivities(
        { bytes: await file.arrayBuffer(), mime },
        { knownProjectTotalCost: await loadKnownProjectTotalCost(supabase, grantProjectId) }
      );
      if (activities.length > 0) {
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
          client_id: clientId,
          kind: "billing_activities_extracted",
          title: `${activities.length} activité(s) extraite(s) de la convention pour l'aide à la facturation`,
          source: "ai",
        });
        message += ` ${activities.length} activité(s)/poste(s) budgétaire(s) détecté(s) pour l'aide à la facturation -- à vérifier dans l'onglet Fournisseurs et factures.`;
      }
    }
  } catch {
    // Best-effort : aucune propagation -- la convention et ses propositions ci-dessus sont déjà enregistrées.
  }

  return message;
}

async function analyzeUploadedInvoice(
  supabase: Awaited<ReturnType<typeof createClient>>,
  organizationId: string,
  grantProjectId: string,
  documentId: string,
  file: File
): Promise<string> {
  if (!invoiceAnalysisAvailable()) return "Facture téléversée. La lecture automatique n'est pas configurée (ANTHROPIC_API_KEY) : associe-la à un fournisseur dans le tableau.";
  const mime = analyzableMime(file.name);
  if (!mime) return "Facture téléversée. Ce format ne peut pas être lu automatiquement (PDF ou image seulement) : associe-la dans le tableau.";
  if (file.size > MAX_INVOICE_BYTES) return "Facture téléversée. Fichier trop volumineux pour la lecture automatique (4 Mo max) : associe-la dans le tableau.";
  try {
    const extraction = await analyzeInvoiceFile({ bytes: await file.arrayBuffer(), mime });
    if (!extraction.is_invoice) return "Facture téléversée, mais le document ne ressemble pas à une facture : rien n'a été ajouté au tableau.";
    const r = await supplierLedgerService(supabase).recordAnalyzedInvoice(organizationId, grantProjectId, documentId, extraction);
    if (r.status === "duplicate") return `Facture téléversée. Elle semble déjà enregistrée pour ${r.supplierName} (même numéro et même total) : rien n'a été ajouté.`;
    // Jade : le montant retenu est toujours avant taxes -- si ni le sous-total ni les taxes ne sont
    // lisibles sur la facture, amountBeforeTax() renvoie null plutôt que le total taxes incluses
    // (jamais utilisé par défaut) : le message le dit clairement plutôt que d'afficher "illisible".
    const amountLabel = r.amount != null ? `${moneyCad(r.amount)} avant taxes` : "montant avant taxes non lisible automatiquement (à saisir à la main)";
    return `Facture lue : ${r.supplierName} · ${amountLabel}${extraction.invoice_date ? ` · ${extraction.invoice_date}` : ""}. Ajoutée au tableau fournisseurs${r.supplierCreated ? " (nouveau fournisseur créé)" : ""} — à vérifier.`;
  } catch (e) {
    return `Facture téléversée, mais sa lecture automatique a échoué (${formatCaughtError(e)}). Associe-la dans le tableau.`;
  }
}

// Rapport "Historique DDR" (PARI CNRC/IRAP, 0065) : lu tout de suite -- salariés (heures, taux,
// montant), montant réclamé pour la période, solde restant de l'année financière -- et ajouté au
// tableau Fournisseurs, une ligne par salarié, sous un fournisseur marqué "salarié interne" (créé
// si nouveau). Le solde restant du dossier est actualisé automatiquement quand il est lisible
// (Jade : « actualiser le montant restant facilement ») -- jamais effacé s'il est illisible sur CE
// rapport (la dernière valeur connue reste affichée). Un échec de lecture ne fait JAMAIS échouer le
// téléversement : le document est déjà enregistré.
async function analyzeUploadedDdrReport(
  supabase: Awaited<ReturnType<typeof createClient>>,
  organizationId: string,
  grantProjectId: string,
  documentId: string,
  file: File
): Promise<string> {
  if (!invoiceAnalysisAvailable()) return "Rapport DDR téléversé. La lecture automatique n'est pas configurée (ANTHROPIC_API_KEY) : ajoute les salariés/montants à la main dans le tableau.";
  const mime = analyzableMime(file.name);
  if (!mime) return "Rapport DDR téléversé. Ce format ne peut pas être lu automatiquement (PDF ou image seulement).";
  if (file.size > MAX_INVOICE_BYTES) return "Rapport DDR téléversé. Fichier trop volumineux pour la lecture automatique (4 Mo max).";
  try {
    const extraction = await analyzeDdrReportFile({ bytes: await file.arrayBuffer(), mime });
    if (!extraction.is_ddr_report) return "Rapport DDR téléversé, mais le document ne ressemble pas à un rapport Historique DDR : rien n'a été ajouté au tableau.";

    const r = await supplierLedgerService(supabase).recordAnalyzedDdrReport(organizationId, grantProjectId, documentId, extraction);

    // 0078 : un solde fixé à la main n'est jamais remplacé par la lecture d'un rapport.
    let balanceNote: string | null = null;
    if (extraction.financial_year_balance_remaining != null) {
      const { applied } = await grantProjectsService(supabase).updatePariBalanceFromReport(grantProjectId, extraction.financial_year_balance_remaining, extraction.financial_year_label);
      if (!applied) {
        const lu = new Intl.NumberFormat("fr-CA", { style: "currency", currency: "CAD" }).format(extraction.financial_year_balance_remaining);
        balanceNote = `Solde lu sur le rapport : ${lu} -- non appliqué, car le solde restant PARI est fixé à la main (« Revenir à l'automatique » pour l'utiliser).`;
      }
    }

    const parts: string[] = [];
    if (r.status === "no_employees") {
      parts.push("Rapport DDR lu, mais aucun salarié n'a pu y être identifié : rien n'a été ajouté au tableau.");
    } else {
      if (r.created.length > 0) {
        // Jade : le montant ajouté par salarié est celui RÉELLEMENT remboursé (réparti à partir du
        // montant corrigé de la période), pas le total brut de la table des coûts de salaires --
        // le dire explicitement ici pour que ce soit clair sans avoir à ouvrir le tableau.
        const createdLabel = r.created.map((c) => `${c.employeeName}${c.amount != null ? ` (${moneyCad(c.amount)})` : ""}${c.supplierCreated ? " — nouveau" : ""}`).join(", ");
        parts.push(`DDR ${extraction.ddr_number ?? "?"} lu : ${r.created.length} salarié(s) ajouté(s), montant réellement remboursé (après niveau de support) — ${createdLabel} — à vérifier.`);
      }
      if (r.skippedDuplicates.length > 0) parts.push(`${r.skippedDuplicates.join(", ")} : déjà enregistré(s) pour ce DDR, ignoré(s).`);
      // Jade (0067) : « je ne peux pas sélectionner réclamer dans quel DDR » -- une réclamation
      // "DDR {numéro}" est maintenant créée/retrouvée et liée automatiquement (statut "Déposée —
      // en attente" -- jamais "Payée" sans confirmation), visible dans le menu « Réclamée dans » du
      // tableau ci-dessous et dans la section Réclamations du portail client.
      if (r.claimLinked) parts.push(`Réclamation « DDR ${extraction.ddr_number ?? "?"} » créée/mise à jour et liée (statut « Déposée — en attente » à ajuster au besoin).`);
    }
    if (extraction.claimed_amount_for_period != null) parts.push(`Montant rectifié réclamé pour la période (utilisé ci-dessus) : ${moneyCad(extraction.claimed_amount_for_period)}.`);
    if (balanceNote) {
      parts.push(balanceNote);
    } else if (extraction.financial_year_balance_remaining != null) {
      parts.push(`Solde restant actualisé${extraction.financial_year_label ? ` (${extraction.financial_year_label})` : ""} : ${moneyCad(extraction.financial_year_balance_remaining)}.`);
    } else {
      parts.push("Solde restant non lisible sur ce rapport : valeur précédente conservée.");
    }
    return parts.join(" ");
  } catch (e) {
    return `Rapport DDR téléversé, mais sa lecture automatique a échoué (${formatCaughtError(e)}). Ajoute les salariés/montants à la main dans le tableau.`;
  }
}

export type UpdateGrantProjectStatusFormState = { error: string | null };

export async function updateGrantProjectStatusAction(
  grantProjectId: string,
  _prev: UpdateGrantProjectStatusFormState,
  formData: FormData
): Promise<UpdateGrantProjectStatusFormState> {
  const ctx = await requireOrgContext();
  const status = String(formData.get("status") ?? "");

  const supabase = await createClient();
  let project: { program_id: string } | null = null;
  try {
    project = await grantProjectsService(supabase).updateStatus(grantProjectId, status);
  } catch (e) {
    return { error: e instanceof Error ? e.message : "Erreur d'enregistrement" };
  }
  await logDossierEvent(supabase, ctx, { grant_project_id: grantProjectId, kind: "status_changed", title: `Statut : ${GRANT_PROJECT_STATUS_LABELS[status] ?? status}`, source: "manual" });

  // Jade : dès qu'un dossier passe « À rédiger », le portail affiche un résumé du programme
  // (contexte, dépenses admissibles, montants min/max, ce qu'il faut pour déposer) -- construit
  // à partir de ce qui existe déjà (pas de nouvelle lecture IA à chaque changement de statut,
  // décision prise avec Jade). On réutilise le dernier figé s'il y en a un ; sinon on en fige un
  // maintenant (best-effort, comme takeOnCreation -- ne bloque jamais le changement de statut).
  // 0071 (Jade, chantier 2) : même résumé montré pour « Opportunité à confirmer » -- même logique
  // de figeage.
  if ((status === "draft" || status === "opportunity_to_confirm") && project) {
    const existing = await programSnapshotService(supabase).list(grantProjectId);
    if (existing.length === 0) {
      await programSnapshotService(supabase).takeOnCreation(
        { organizationId: ctx.organizationId, organizationUserId: ctx.organizationUserId },
        grantProjectId,
        project.program_id
      );
    }
  }

  revalidatePath(`/grants/${grantProjectId}`);
  revalidatePath("/grants");
  return { error: null };
}

// ---- Titre du dossier ---------------------------------------------------------
// Jade : le titre n'était modifiable qu'à la création du dossier -- ajouté pour corriger une
// erreur de saisie (mauvais nom de projet) après coup.
export async function updateGrantProjectNameAction(grantProjectId: string, name: string): Promise<{ error: string | null }> {
  const ctx = await requireOrgContext();
  const supabase = await createClient();
  const trimmed = name.trim();
  try {
    await grantProjectsService(supabase).updateName(grantProjectId, trimmed);
  } catch (e) {
    return { error: formatCaughtError(e) };
  }
  await logDossierEvent(supabase, ctx, { grant_project_id: grantProjectId, kind: "name_changed", title: `Titre du dossier modifié : ${trimmed}`, source: "manual" });
  revalidatePath(`/grants/${grantProjectId}`);
  revalidatePath("/grants");
  return { error: null };
}

// ---- Documents -------------------------------------------------------------

export type UploadProjectDocumentFormState = { error: string | null; info: string | null };

export async function uploadProjectDocumentAction(
  grantProjectId: string,
  clientId: string,
  _prev: UploadProjectDocumentFormState,
  formData: FormData
): Promise<UploadProjectDocumentFormState> {
  const ctx = await requireOrgContext();
  const file = formData.get("file");
  const category = String(formData.get("category") ?? "other");
  const linkToClaimIdRaw = formData.get("claim_id");
  const linkToClaimId = typeof linkToClaimIdRaw === "string" && linkToClaimIdRaw.length > 0 ? linkToClaimIdRaw : null;

  if (!(file instanceof File) || file.size === 0) {
    return { error: "Choisis un fichier.", info: null };
  }

  const supabase = await createClient();
  let uploaded: Awaited<ReturnType<ReturnType<typeof documentsService>["upload"]>>;
  try {
    uploaded = await documentsService(supabase).upload({
      organizationId: ctx.organizationId,
      clientId,
      grantProjectId,
      uploadedBy: ctx.organizationUserId,
      category,
      file,
      linkToClaimId,
    });
  } catch (e) {
    return { error: e instanceof Error ? e.message : "Erreur d'upload", info: null };
  }

  // Une facture est lue tout de suite : émetteur, montant, date -> tableau fournisseurs. Un échec de
  // lecture ne fait JAMAIS échouer le téléversement : le document est déjà enregistré.
  let info: string | null = null;
  if (category === "invoice") info = await analyzeUploadedInvoice(supabase, ctx.organizationId, grantProjectId, uploaded.id, file);
  else if (category === "agreement") info = await analyzeUploadedConvention(supabase, ctx, grantProjectId, clientId, uploaded.id, file);
  else if (category === "ddr_report") info = await analyzeUploadedDdrReport(supabase, ctx.organizationId, grantProjectId, uploaded.id, file);
  await logDossierEvent(supabase, ctx, {
    grant_project_id: grantProjectId,
    client_id: clientId,
    kind: category === "invoice" ? "invoice_uploaded" : category === "ddr_report" ? "ddr_report_uploaded" : "document_uploaded",
    title: `Document téléversé : ${file.name}`,
    detail: info,
    source: info ? "ai" : "manual",
    ref_type: "document",
    ref_id: uploaded.id,
  });

  revalidatePath(`/grants/${grantProjectId}`);
  return { error: null, info };
}

// Retourne une URL signée de courte durée pour visualiser/télécharger un document.
// Générée à la demande (jamais embarquée dans le HTML de la page) : elle expire vite
// et le bucket est privé, donc pas d'autre moyen d'y accéder.
export async function getDocumentUrlAction(storagePath: string): Promise<{ url: string | null; error: string | null }> {
  await requireOrgContext();
  const supabase = await createClient();
  try {
    const url = await documentsService(supabase).getSignedUrl(storagePath, 300);
    return { url, error: null };
  } catch (e) {
    return { url: null, error: e instanceof Error ? e.message : "Erreur lors de la génération du lien" };
  }
}

// Jade : pouvoir corriger la catégorie d'un document après coup (ex. téléversé comme
// "Convention" par erreur, en fait une "Facture") -- documents_update (RLS) autorise admin ET
// employé.
export async function updateDocumentCategoryAction(grantProjectId: string, documentId: string, category: string): Promise<{ error: string | null }> {
  const ctx = await requireOrgContext();
  const supabase = await createClient();
  try {
    await documentsService(supabase).updateCategory(documentId, category);
  } catch (e) {
    return { error: formatCaughtError(e) };
  }
  await logDossierEvent(supabase, ctx, {
    grant_project_id: grantProjectId,
    kind: "document_category_changed",
    title: `Catégorie de document modifiée : ${DOCUMENT_CATEGORY_LABELS[category] ?? category}`,
    source: "manual",
  });
  revalidatePath(`/grants/${grantProjectId}`);
  return { error: null };
}

// Jade : pouvoir supprimer un document téléversé par erreur. documents_delete (RLS, 0016) et la
// politique de suppression du bucket Storage (0019) sont toutes deux réservées aux admins -- un
// membre employé recevra ici l'erreur RLS, affichée telle quelle (formatCaughtError).
export async function deleteDocumentAction(grantProjectId: string, documentId: string, storagePath: string): Promise<{ error: string | null }> {
  const ctx = await requireOrgContext();
  const supabase = await createClient();
  try {
    await documentsService(supabase).remove(documentId, storagePath);
  } catch (e) {
    return { error: formatCaughtError(e) };
  }
  await logDossierEvent(supabase, ctx, { grant_project_id: grantProjectId, kind: "document_deleted", title: "Document supprimé", source: "manual" });
  revalidatePath(`/grants/${grantProjectId}`);
  return { error: null };
}

// ---- Réclamations ------------------------------------------------------------

export type CreateClaimFormState = { error: string | null; savedAt?: number };

export async function createClaimAction(
  grantProjectId: string,
  _prev: CreateClaimFormState,
  formData: FormData
): Promise<CreateClaimFormState> {
  const ctx = await requireOrgContext();
  const claim_number = String(formData.get("claim_number") ?? "").trim() || null;
  const period_start = String(formData.get("period_start") ?? "").trim() || null;
  const period_end = String(formData.get("period_end") ?? "").trim() || null;
  const due_date = String(formData.get("due_date") ?? "").trim() || null;

  const supabase = await createClient();
  try {
    await claimsService(supabase).create(ctx.organizationId, grantProjectId, {
      claim_number,
      period_start,
      period_end,
      due_date,
      status: "planned",
    });
    // Recréer à la main une réclamation automatique supprimée (ex. « DDR 2026-05 ») : elle n'est plus « supprimée ».
    if (claim_number) await scheduleDismissalsService(supabase).clear(grantProjectId, "claim", claim_number);
  } catch (e) {
    return { error: e instanceof Error ? e.message : "Erreur d'enregistrement" };
  }

  revalidatePath(`/grants/${grantProjectId}`);
  revalidatePath("/echeancier");
  return { error: null, savedAt: Date.now() };
}

export type UpdateClaimStatusFormState = { error: string | null };

export async function updateClaimStatusAction(
  grantProjectId: string,
  claimId: string,
  _prev: UpdateClaimStatusFormState,
  formData: FormData
): Promise<UpdateClaimStatusFormState> {
  await requireOrgContext();
  const status = String(formData.get("status") ?? "");

  const supabase = await createClient();
  try {
    await claimsService(supabase).updateStatus(claimId, status);
  } catch (e) {
    return { error: e instanceof Error ? e.message : "Erreur d'enregistrement" };
  }

  revalidatePath(`/grants/${grantProjectId}`);
  revalidatePath("/echeancier");
  return { error: null };
}

// ---- Tâches -----------------------------------------------------------------

export type CreateTaskFormState = { error: string | null; savedAt?: number };

export async function createTaskAction(
  grantProjectId: string,
  clientId: string,
  _prev: CreateTaskFormState,
  formData: FormData
): Promise<CreateTaskFormState> {
  const ctx = await requireOrgContext();
  const title = String(formData.get("title") ?? "").trim();
  const description = String(formData.get("description") ?? "").trim().slice(0, 2000) || null;
  const due_date = String(formData.get("due_date") ?? "").trim() || null;
  const priority = String(formData.get("priority") ?? "normal");
  if (!["low", "normal", "high", "urgent"].includes(priority)) return { error: "Priorité invalide." };
  const assigneeRaw = String(formData.get("assigned_to") ?? "").trim();
  const claimRaw = String(formData.get("claim_id") ?? "").trim();

  const supabase = await createClient();
  try {
    // Le responsable doit être un membre du personnel de l'organisation ; la réclamation, une de CE dossier.
    let assigned_to = ctx.organizationUserId;
    if (assigneeRaw) {
      const { data: member } = await supabase.from("organization_users").select("id").eq("id", assigneeRaw).eq("organization_id", ctx.organizationId).eq("active", true).in("role", ["admin", "employee"]).maybeSingle();
      if (!member) return { error: "Responsable invalide." };
      assigned_to = member.id;
    }
    let claim_id: string | null = null;
    if (claimRaw) {
      const owned = (await claimsService(supabase).listByProject(grantProjectId)).some((c) => c.id === claimRaw);
      if (!owned) return { error: "Réclamation introuvable dans ce dossier." };
      claim_id = claimRaw;
    }
    // 0070 -- une tâche interne reste toujours rattachée au client du dossier (comportement
    // d'avant 0069) ; l'attribution client parent/enfant/fournisseur vit maintenant dans
    // « Tâches à faire pour le client » (document_requests, voir documentRequestActions.ts).
    await tasksService(supabase).create(ctx.organizationId, {
      title,
      description,
      client_id: clientId,
      grant_project_id: grantProjectId,
      due_date,
      priority,
      assigned_to,
      ...(claim_id ? { claim_id } : {}),
    });
    await logDossierEvent(supabase, ctx, { grant_project_id: grantProjectId, client_id: clientId, kind: "task_created", title: `Tâche créée : ${title}`, source: "manual" });
    await notifyUser(supabase, ctx, { userId: assigned_to, type: "task_assigned", message: `Une tâche t'a été assignée : ${title}`, href: `/grants/${grantProjectId}?tab=echeancier`, entity_type: "task" });
  } catch (e) {
    return { error: e instanceof Error ? e.message : "Erreur d'enregistrement" };
  }

  revalidatePath(`/grants/${grantProjectId}`);
  revalidatePath("/echeancier");
  return { error: null, savedAt: Date.now() };
}

export type UpdateTaskStatusFormState = { error: string | null };

export async function updateTaskStatusAction(
  grantProjectId: string,
  taskId: string,
  _prev: UpdateTaskStatusFormState,
  formData: FormData
): Promise<UpdateTaskStatusFormState> {
  await requireOrgContext();
  const status = String(formData.get("status") ?? "");

  const supabase = await createClient();
  try {
    await tasksService(supabase).updateStatus(taskId, status);
  } catch (e) {
    return { error: e instanceof Error ? e.message : "Erreur d'enregistrement" };
  }

  revalidatePath(`/grants/${grantProjectId}`);
  revalidatePath("/echeancier");
  return { error: null };
}

// ---- Échéancier (milestones) -------------------------------------------------
// Voir src/server/scheduling/suggestMilestones.ts pour la logique et pourquoi ces
// dates sont toujours des SUGGESTIONS à valider, jamais des échéances officielles.

export type UpdateMilestoneStatusFormState = { error: string | null };

export async function updateMilestoneStatusAction(
  grantProjectId: string,
  milestoneId: string,
  _prev: UpdateMilestoneStatusFormState,
  formData: FormData
): Promise<UpdateMilestoneStatusFormState> {
  await requireOrgContext();
  const status = String(formData.get("status") ?? "");

  const supabase = await createClient();
  try {
    await milestonesService(supabase).updateStatus(milestoneId, status);
  } catch (e) {
    return { error: e instanceof Error ? e.message : "Erreur d'enregistrement" };
  }

  revalidatePath(`/grants/${grantProjectId}`);
  revalidatePath("/echeancier");
  return { error: null };
}

// Jade : pouvoir corriger le libellé d'une échéance après coup, y compris une échéance générée
// automatiquement à partir de l'entente (ex. « Réclamation mi-projet ») -- voir le commentaire
// sur milestonesRepository.updateTitle pour la limite connue (dédoublonnage des suggestions).
export async function updateMilestoneTitleAction(grantProjectId: string, milestoneId: string, title: string): Promise<{ error: string | null }> {
  const ctx = await requireOrgContext();
  const supabase = await createClient();
  const trimmed = title.trim();
  try {
    await milestonesService(supabase).updateTitle(milestoneId, trimmed);
  } catch (e) {
    return { error: formatCaughtError(e) };
  }
  await logDossierEvent(supabase, ctx, { grant_project_id: grantProjectId, kind: "milestone_renamed", title: `Échéance renommée : ${trimmed}`, source: "manual" });
  revalidatePath(`/grants/${grantProjectId}`);
  revalidatePath("/echeancier");
  return { error: null };
}

export type SuggestMilestonesState = { error: string | null; created: number; skipped: number };

export async function suggestMilestonesAction(
  grantProjectId: string,
  _prev: SuggestMilestonesState,
  _formData: FormData
): Promise<SuggestMilestonesState> {
  const ctx = await requireOrgContext();
  const supabase = await createClient();

  try {
    const agreements = await grantAgreementsRepository(supabase).listByProject(grantProjectId);
    const agreement = agreements[0];
    if (!agreement) {
      return {
        error: "Aucune entente de convention enregistrée pour ce dossier — rien à estimer sans dates de projet.",
        created: 0,
        skipped: 0,
      };
    }

    // Demande explicite : les échéances suggérées supprimées auparavant sont de nouveau proposées.
    await scheduleDismissalsService(supabase).clear(grantProjectId, "milestone");
    const result = await milestonesService(supabase).suggestForProject(ctx.organizationId, grantProjectId, {
      eligible_expense_period_start: agreement.eligible_expense_period_start,
      eligible_expense_period_end: agreement.eligible_expense_period_end,
      project_end: agreement.project_end,
    });

    revalidatePath(`/grants/${grantProjectId}`);
    revalidatePath("/echeancier");
    return { error: null, created: result.created, skipped: result.skipped };
  } catch (e) {
    return { error: e instanceof Error ? e.message : "Erreur", created: 0, skipped: 0 };
  }
}

// ---- Fournisseurs -------------------------------------------------------------
// Alimente notamment le portail client : voir clients/[id]/page.tsx et
// portal/page.tsx. Quand supplier_client_id est renseigné (ce fournisseur EST un
// client Apex, ex. Sitegrow), les infos de facturation saisies ici deviennent
// visibles dans son portail (si un compte portail lui a été créé).

export type CreateSupplierFormState = { error: string | null };

export async function createSupplierAction(
  grantProjectId: string,
  _prev: CreateSupplierFormState,
  formData: FormData
): Promise<CreateSupplierFormState> {
  const ctx = await requireOrgContext();
  const name = String(formData.get("name") ?? "").trim();
  const contact = String(formData.get("contact") ?? "").trim() || null;
  const budgetAmountRaw = String(formData.get("budget_amount") ?? "").trim();
  const budget_amount = budgetAmountRaw ? Number(budgetAmountRaw) : null;
  const billing_frequency = String(formData.get("billing_frequency") ?? "").trim() || null;
  const expectedDayRaw = String(formData.get("expected_invoice_day") ?? "").trim();
  const expected_invoice_day = expectedDayRaw ? Number(expectedDayRaw) : null;
  const invoice_description_requirements = String(formData.get("invoice_description_requirements") ?? "").trim() || null;
  const supplierClientIdRaw = formData.get("supplier_client_id");
  const supplier_client_id = typeof supplierClientIdRaw === "string" && supplierClientIdRaw.length > 0 ? supplierClientIdRaw : null;
  // Jade (0065, PARI CNRC/IRAP) : cette ligne représente un salarié interne plutôt qu'un
  // fournisseur externe -- adapte le vocabulaire affiché (SuppliersTable.tsx), même mécanisme.
  const is_employee = formData.get("is_employee") === "on";
  const role = String(formData.get("role") ?? "").trim() || null;

  if (!name) {
    return { error: "Le nom du fournisseur est requis." };
  }

  const supabase = await createClient();
  try {
    await projectSuppliersService(supabase).create(ctx.organizationId, grantProjectId, {
      name,
      contact,
      budget_amount,
      billing_frequency,
      expected_invoice_day,
      invoice_description_requirements,
      supplier_client_id,
      is_employee,
      role,
    });
  } catch (e) {
    return { error: e instanceof Error ? e.message : "Erreur d'enregistrement" };
  }

  revalidatePath(`/grants/${grantProjectId}`);
  return { error: null };
}

// ---- Entente de convention ----------------------------------------------------
// Enregistrer l'entente crée les dates de réclamation (estimées à partir des dates saisies) et fait
// passer le dossier à « Approuvé — en attente de réclamation ».

export type SaveAgreementState = { error: string | null; message: string | null };

function numberOrNull(value: FormDataEntryValue | null): number | null {
  const text = String(value ?? "").replace(/\s|\u00a0/g, "").replace(",", ".").replace(/\$|%/g, "");
  if (!text) return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : Number.NaN;
}
function dateOrNull(value: FormDataEntryValue | null): string | null {
  const text = String(value ?? "").trim();
  return text || null;
}

export async function saveAgreementAction(
  grantProjectId: string,
  _prev: SaveAgreementState,
  formData: FormData
): Promise<SaveAgreementState> {
  const ctx = await requireOrgContext();
  const parsed = saveAgreementSchema.safeParse({
    project_start: dateOrNull(formData.get("project_start")),
    project_end: dateOrNull(formData.get("project_end")),
    eligible_expense_period_start: dateOrNull(formData.get("eligible_expense_period_start")),
    eligible_expense_period_end: dateOrNull(formData.get("eligible_expense_period_end")),
    grant_amount: numberOrNull(formData.get("grant_amount")),
    grant_rate_percent: numberOrNull(formData.get("grant_rate_percent")),
    claim_frequency: String(formData.get("claim_frequency") ?? ""),
    special_conditions: String(formData.get("special_conditions") ?? ""),
    payment_deadline_date: dateOrNull(formData.get("payment_deadline_date")),
    payment_deadline_days_after_end: numberOrNull(formData.get("payment_deadline_days_after_end")),
  });
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? "Formulaire invalide", message: null };
  }

  const supabase = await createClient();
  try {
    // Délai d'échéance de chaque DDR mensuel (jours après la fin du mois) : 15 par défaut, 0 à 90.
    const delayRaw = numberOrNull(formData.get("ddr_due_delay_days"));
    const dueDelayDays = delayRaw != null && Number.isFinite(delayRaw) ? Math.min(90, Math.max(0, Math.round(delayRaw))) : undefined;
    const result = await grantAgreementsService(supabase).saveAndSchedule(ctx.organizationId, grantProjectId, parsed.data, { dueDelayDays });
    revalidatePath(`/grants/${grantProjectId}`);
    revalidatePath("/echeancier");
    revalidatePath("/dashboard");
    const parts = ["Entente enregistrée."];
    if (result.monthly) {
      if (result.claimsCreated > 0) parts.push(`${result.claimsCreated} DDR mensuel(s) créé(s) du début à la fin du projet — leurs échéances sont dans l'échéancier (à ajuster si besoin).`);
      else if (result.claimsSkipped > 0) parts.push("Les DDR mensuels étaient déjà présents.");
      else parts.push("Réclamations mensuelles (DDR) : renseigne le début ET la fin du projet pour les générer.");
    }
    if (result.created > 0) parts.push(`${result.created} échéance(s) estimée(s) ajoutée(s) — à valider dans l'échéancier.`);
    else if (!result.monthly && result.skipped > 0) parts.push("Les échéances de réclamation étaient déjà présentes.");
    else if (!result.monthly && result.claimsCreated === 0) parts.push("Aucune date de réclamation n'a pu être calculée : renseigne la période d'admissibilité et/ou la fin du projet.");
    if (result.statusChanged) parts.push(`Statut du dossier : ${GRANT_PROJECT_STATUS_LABELS[result.status] ?? result.status}.`);
    await logDossierEvent(supabase, ctx, {
      grant_project_id: grantProjectId,
      kind: "agreement_saved",
      title: "Entente enregistrée",
      detail: parts.slice(1).join(" ") || null,
      source: "manual",
    });
    if (result.statusChanged) {
      await logDossierEvent(supabase, ctx, { grant_project_id: grantProjectId, kind: "status_changed", title: `Statut : ${GRANT_PROJECT_STATUS_LABELS[result.status] ?? result.status}`, detail: "Changé automatiquement à l'enregistrement de l'entente.", source: "system" });
    }
    return { error: null, message: parts.join(" ") };
  } catch (e) {
    return { error: formatCaughtError(e), message: null };
  }
}

// ---- Visibilité côté portail du client parent ---------------------------------
// Jade : un dossier d'un client ENFANT qui ne concerne pas le client PARENT -- masqué du
// portail du parent seulement (le client enfant lui-même et le personnel continuent de le
// voir normalement). N'importe quel membre du personnel peut basculer ce réglage (comme
// "Visible pour le client" sur les notes/documents demandés) -- pas réservé aux admins.
export async function toggleHiddenFromParentPortalAction(grantProjectId: string, hidden: boolean): Promise<{ error: string | null }> {
  const ctx = await requireOrgContext();
  const supabase = await createClient();
  try {
    await grantProjectsService(supabase).updateHiddenFromParentPortal(grantProjectId, hidden);
  } catch (e) {
    return { error: formatCaughtError(e) };
  }
  await logDossierEvent(supabase, ctx, {
    grant_project_id: grantProjectId,
    kind: "portal_visibility_changed",
    title: hidden ? "Masqué du portail du client parent" : "Redevenu visible du portail du client parent",
    source: "manual",
  });
  revalidatePath(`/grants/${grantProjectId}`);
  return { error: null };
}

// ---- Preuve de paiement facultative (portail) ----------------------------------
// Jade : certaines subventions ne demandent jamais de preuve de paiement des factures
// fournisseurs -- réglage par dossier (0064), transmis au portail client
// (PortalSupplierInvoices.tsx n'affiche plus le bloc "Preuve de paiement" quand false). Le
// personnel garde toujours la possibilité d'en joindre une côté interne (SuppliersTable.tsx),
// ce réglage ne contrôle que ce qui est demandé au client.
export async function toggleRequiresPaymentProofAction(grantProjectId: string, required: boolean): Promise<{ error: string | null }> {
  const ctx = await requireOrgContext();
  const supabase = await createClient();
  try {
    await grantProjectsService(supabase).updateRequiresPaymentProof(grantProjectId, required);
  } catch (e) {
    return { error: formatCaughtError(e) };
  }
  await logDossierEvent(supabase, ctx, {
    grant_project_id: grantProjectId,
    kind: "payment_proof_requirement_changed",
    title: required ? "Preuve de paiement redevenue requise" : "Preuve de paiement rendue facultative",
    source: "manual",
  });
  revalidatePath(`/grants/${grantProjectId}`);
  return { error: null };
}

// ---- Solde restant PARI (programme PARI CNRC/IRAP) -----------------------------
// Jade (0065) : actualisé automatiquement à la lecture d'un rapport Historique DDR
// (analyzeUploadedDdrReport ci-dessus), et modifiable ici à la main à tout moment (ex. pour
// corriger une lecture automatique, ou le saisir avant le premier rapport téléversé).
export async function updatePariBalanceAction(grantProjectId: string, remaining: number | null, label: string | null): Promise<{ error: string | null }> {
  const ctx = await requireOrgContext();
  const supabase = await createClient();
  try {
    // 0078 : un montant saisi à la main verrouille le solde (indépendant des réclamations et des
    // factures) ; l'effacer le rend à l'automatique.
    await grantProjectsService(supabase).updatePariBalance(grantProjectId, remaining, label, remaining != null);
  } catch (e) {
    return { error: formatCaughtError(e) };
  }
  await logDossierEvent(supabase, ctx, {
    grant_project_id: grantProjectId,
    kind: "pari_balance_updated",
    title: remaining != null ? `Solde restant PARI fixé à la main : ${remaining}` : "Solde restant PARI effacé",
    source: "manual",
  });
  revalidatePath(`/grants/${grantProjectId}`);
  revalidatePath(`/grants/${grantProjectId}/ddr`);
  return { error: null };
}

// 0078 : « Revenir à l'automatique » -- le prochain rapport Historique DDR lu remplacera le solde.
export async function resetPariBalanceAutoAction(grantProjectId: string): Promise<{ error: string | null }> {
  const ctx = await requireOrgContext();
  const supabase = await createClient();
  try {
    await grantProjectsService(supabase).setPariBalanceManual(grantProjectId, false);
  } catch (e) {
    return { error: formatCaughtError(e) };
  }
  await logDossierEvent(supabase, ctx, {
    grant_project_id: grantProjectId,
    kind: "pari_balance_updated",
    title: "Solde restant PARI rendu à l'automatique (rapports DDR)",
    source: "manual",
  });
  revalidatePath(`/grants/${grantProjectId}`);
  return { error: null };
}

// ---- Opportunité à confirmer (0071/0072, Jade, chantier 2) ---------------------
// « Angles possibles pour vous » + « potentiel $ qu'on peut aller chercher » / « % de
// remboursement » : montrés au client dans son portail tant que le dossier est au statut
// "opportunity_to_confirm" -- toujours modifiables ici, même idiome que updatePariBalanceAction
// ci-dessus (clic pour éditer).
export async function updateOpportunityDetailsAction(
  grantProjectId: string,
  input: { notes: string; potentialAmount: number | null; reimbursementRatePercent: number | null }
): Promise<{ error: string | null }> {
  const ctx = await requireOrgContext();
  const supabase = await createClient();
  try {
    await grantProjectsService(supabase).updateOpportunityDetails(grantProjectId, input);
  } catch (e) {
    return { error: formatCaughtError(e) };
  }
  await logDossierEvent(supabase, ctx, {
    grant_project_id: grantProjectId,
    kind: "opportunity_details_updated",
    title: "Détails de l'opportunité modifiés (angles possibles, potentiel $)",
    source: "manual",
  });
  revalidatePath(`/grants/${grantProjectId}`);
  return { error: null };
}
