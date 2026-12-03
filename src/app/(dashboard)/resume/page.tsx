import Link from "next/link";
import { AlertTriangle, ArrowRight, CalendarClock, ClipboardList, Clock, Eye } from "lucide-react";
import { createClient } from "@/lib/supabase/server";
import { requireOrgContext } from "@/lib/permissions";
import { tasksListAll } from "@/server/repositories/tasks.repository";
import { claimsListAll } from "@/server/repositories/claims.repository";
import { milestonesListAll } from "@/server/repositories/milestones.repository";
import {
  ACTIVE_GRANT_PROJECT_STATUSES,
  TASK_STATUS_LABELS,
  MILESTONE_STATUS_LABELS,
  CLAIM_STATUS_LABELS,
  DOCUMENT_REQUEST_STATUS_LABELS,
} from "@/features/grants/constants";
import {
  buildSummary,
  formatDaysLeft,
  PRIORITY_1_DAYS,
  PRIORITY_2_DAYS,
  type SummaryInputItem,
  type SummaryItemKind,
  type SummaryProject,
} from "@/features/schedule/summary";
import {
  buildFollowUps,
  followUpSince,
  FOLLOW_UP_DAYS,
  FOLLOW_UP_KIND_LABELS,
  type FollowUpInput,
  type FollowUpKind,
  type FollowUpProject,
} from "@/features/followup/followUps";
import { GRANT_PROJECT_STATUS_LABELS } from "@/features/grants/constants";
import { FollowUpDoneCheckbox } from "./FollowUpDoneCheckbox";
import { FollowUpNote } from "./FollowUpNote";

export const dynamic = "force-dynamic";

// « Résumé » : vue d'ensemble, par dossier, de tout ce qui arrive à échéance bientôt --
// Priorité 1 = 30 jours ou moins (retards inclus), Priorité 2 = 31 à 60 jours. Sources : tâches,
// échéances de convention (milestones), réclamations, documents demandés au client, et date de fin
// des dossiers actifs. Le calcul est dans src/features/schedule/summary.ts ; la gestion de chaque
// élément reste sur la fiche du dossier (ou dans « Échéanciers & Tâches »).

type JoinedProject = {
  name: string;
  client_id: string;
  clients?: { name: string } | null;
  grant_programs?: { name: string } | null;
} | null;

export default async function ResumePage() {
  await requireOrgContext();
  const supabase = await createClient();

  const [tasks, milestones, claims, docsResult, projectsResult] = await Promise.all([
    tasksListAll(supabase)(),
    milestonesListAll(supabase)(),
    claimsListAll(supabase)(),
    supabase
      .from("document_requests")
      .select("id,title,due_date,status,client_id,grant_project_id,clients(name),grant_projects(name, client_id, clients(name), grant_programs(name))")
      .not("status", "in", '("validated","not_required")')
      .not("due_date", "is", null)
      .order("due_date", { ascending: true })
      .limit(300),
    supabase
      .from("grant_projects")
      .select("id,name,status,client_id,official_end_date,internal_target_end_date,approved_grant_amount,clients(name),grant_programs(name)")
      .in("status", ACTIVE_GRANT_PROJECT_STATUSES)
      .limit(500),
  ]);

  // Jade : « Suivi — 30 jours » -- réclamations déclarées, DDR déposés, dossiers déposés et
  // nouveaux dossiers des 30 derniers jours (voir src/features/followup/followUps.ts).
  const since = followUpSince();
  const PROJECT_JOIN = "grant_projects(name, client_id, clients(name), grant_programs(name))";
  const [fuClaims, fuDdr, fuDeposits, fuNewDossiers, fuMilestones, fuBillingPlans, fuDone, fuNotes] = await Promise.all([
    supabase.from("claims").select(`id,claim_number,submission_date,status,claimed_amount,grant_project_id,${PROJECT_JOIN}`).gte("submission_date", since).limit(200),
    supabase.from("ddr_reports").select(`id,ddr_number,status,updated_at,grant_project_id,${PROJECT_JOIN}`).eq("status", "submitted").gte("updated_at", since).limit(200),
    // dossier_events (0036) n'est pas dans les types générés -- même contournement qu'ailleurs.
    (supabase as any)
      .from("dossier_events")
      .select(`id,occurred_at,grant_project_id,${PROJECT_JOIN}`)
      .eq("kind", "status_changed")
      .eq("title", `Statut : ${GRANT_PROJECT_STATUS_LABELS.pending_approval}`)
      .gte("occurred_at", since)
      .limit(200),
    supabase.from("grant_projects").select("id,name,status,created_at,client_id,clients(name),grant_programs(name)").gte("created_at", since).limit(200),
    // Échéances de réclamation cochées « Fait » (ex. « Réclamation mi-projet ») -- completed_at (0084)
    // n'est pas dans les types générés ; si la migration n'est pas passée, la requête échoue et
    // ne renvoie simplement rien.
    (supabase as any)
      .from("milestones")
      .select(`id,title,completed_at,grant_project_id,${PROJECT_JOIN}`)
      .eq("status", "done")
      .gte("completed_at", since)
      .or("type.eq.claim,title.ilike.*clamation*")
      .limit(200),
    // Plans de facturation générés ou modifiés (Aide à la facturation).
    (supabase as any)
      .from("dossier_events")
      .select(`id,occurred_at,title,kind,grant_project_id,${PROJECT_JOIN}`)
      .in("kind", ["billing_schedule_generated", "billing_schedule_adjusted", "billing_installment_updated", "billing_installment_deleted"])
      .order("occurred_at", { ascending: false })
      .gte("occurred_at", since)
      .limit(200),
    // Éléments déjà cochés « Suivi fait » (0085) -- si la migration n'est pas passée, rien n'est filtré.
    (supabase as any).from("follow_up_done").select("kind,ref_id").limit(2000),
    // Notes sous chaque élément (0086) -- si la migration n'est pas passée, aucune note.
    (supabase as any).from("follow_up_notes").select("kind,ref_id,note").limit(2000),
  ]);

  const followUpInput: FollowUpInput[] = [];
  const fuProject = (projectId: string | null, joined: any) => ({
    projectId,
    projectName: joined?.name ?? null,
    clientId: joined?.client_id ?? null,
    clientName: joined?.clients?.name ?? null,
  });
  for (const c of (fuClaims.data ?? []) as any[]) {
    followUpInput.push({
      kind: "claim", id: c.id, title: c.claim_number || "Réclamation", date: c.submission_date,
      statusLabel: CLAIM_STATUS_LABELS[c.status] ?? c.status, amount: c.claimed_amount ?? null,
      href: `/grants/${c.grant_project_id}?tab=echeancier`, ...fuProject(c.grant_project_id, c.grant_projects),
    });
  }
  for (const m of (fuMilestones.data ?? []) as any[]) {
    followUpInput.push({
      kind: "claim", id: m.id, title: m.title, date: m.completed_at, statusLabel: "Complétée", amount: null,
      href: `/grants/${m.grant_project_id}?tab=echeancier`, ...fuProject(m.grant_project_id, m.grant_projects),
    });
  }
  for (const r of (fuDdr.data ?? []) as any[]) {
    followUpInput.push({
      kind: "ddr", id: r.id, title: `DDR n° ${r.ddr_number}`, date: r.updated_at, statusLabel: "Déposé", amount: null,
      href: `/grants/${r.grant_project_id}/ddr`, ...fuProject(r.grant_project_id, r.grant_projects),
    });
  }
  for (const e of (fuDeposits.data ?? []) as any[]) {
    if (!e.grant_project_id) continue;
    followUpInput.push({
      kind: "deposit", id: e.id, title: "Demande déposée — en attente d'approbation", date: e.occurred_at, statusLabel: null, amount: null,
      href: `/grants/${e.grant_project_id}`, ...fuProject(e.grant_project_id, e.grant_projects),
    });
  }
  for (const p of (fuNewDossiers.data ?? []) as any[]) {
    followUpInput.push({
      kind: "new_dossier", id: p.id, title: "Dossier ouvert", date: p.created_at,
      statusLabel: GRANT_PROJECT_STATUS_LABELS[p.status] ?? p.status, amount: null,
      href: `/grants/${p.id}`, ...fuProject(p.id, p),
    });
  }
  // Une seule ligne par dossier : la création ou la modification la plus récente du plan. La cocher
  // la retire ; une nouvelle modification la fait revenir (nouvel événement).
  const billingPlanSeen = new Set<string>();
  for (const e of (fuBillingPlans.data ?? []) as any[]) {
    if (!e.grant_project_id || billingPlanSeen.has(e.grant_project_id)) continue;
    billingPlanSeen.add(e.grant_project_id);
    followUpInput.push({
      kind: "billing_plan", id: e.id, title: e.kind === "billing_schedule_generated" ? "Plan de facturation créé" : "Plan de facturation modifié", date: e.occurred_at, statusLabel: null, amount: null,
      href: `/grants/${e.grant_project_id}/facturation`, ...fuProject(e.grant_project_id, e.grant_projects),
    });
  }
  const doneKeys = new Set(((fuDone.data ?? []) as Array<{ kind: string; ref_id: string }>).map((d) => `${d.kind}:${d.ref_id}`));
  const followUpNotes: Record<string, string> = Object.fromEntries(
    ((fuNotes.data ?? []) as Array<{ kind: string; ref_id: string; note: string }>).map((n) => [`${n.kind}:${n.ref_id}`, n.note])
  );
  const followUps = buildFollowUps(followUpInput.filter((it) => !doneKeys.has(`${it.kind}:${it.id}`)));

  const projects = (projectsResult.data ?? []) as any[];
  const projectById = new Map<string, any>(projects.map((p) => [p.id, p]));

  const fromProject = (projectId: string | null, joined: JoinedProject | undefined, fallbackClient?: { id: string | null; name: string | null }) => {
    const p = projectId ? projectById.get(projectId) : null;
    return {
      projectId,
      projectName: joined?.name ?? p?.name ?? null,
      clientId: joined?.client_id ?? p?.client_id ?? fallbackClient?.id ?? null,
      clientName: joined?.clients?.name ?? p?.clients?.name ?? fallbackClient?.name ?? null,
      programName: joined?.grant_programs?.name ?? p?.grant_programs?.name ?? null,
    };
  };

  const input: SummaryInputItem[] = [];

  for (const t of (tasks ?? []) as any[]) {
    input.push({
      kind: "task",
      id: t.id,
      title: t.title,
      date: t.due_date,
      statusLabel: TASK_STATUS_LABELS[t.status] ?? t.status,
      amount: null,
      href: t.grant_project_id ? `/grants/${t.grant_project_id}?tab=echeancier` : t.client_id ? `/clients/${t.client_id}` : "/echeancier",
      ...fromProject(t.grant_project_id, t.grant_projects, { id: t.client_id, name: t.clients?.name ?? null }),
    });
  }

  // Un dossier qui a déjà une échéance « Fin de projet » active n'a pas besoin d'une 2e ligne
  // tirée de sa date de fin.
  const projectsWithEndMilestone = new Set<string>();
  for (const m of (milestones ?? []) as any[]) {
    if (m.type === "project_end") projectsWithEndMilestone.add(m.grant_project_id);
    input.push({
      kind: "milestone",
      id: m.id,
      title: m.title,
      date: m.internal_due_date ?? m.official_due_date,
      statusLabel: MILESTONE_STATUS_LABELS[m.status] ?? m.status,
      amount: null,
      href: `/grants/${m.grant_project_id}?tab=echeancier`,
      ...fromProject(m.grant_project_id, m.grant_projects),
    });
  }

  for (const c of (claims ?? []) as any[]) {
    input.push({
      kind: "claim",
      id: c.id,
      title: c.claim_number || "Réclamation",
      date: c.due_date,
      statusLabel: CLAIM_STATUS_LABELS[c.status] ?? c.status,
      amount: c.claimed_amount ?? c.approved_amount ?? null,
      href: `/grants/${c.grant_project_id}?tab=echeancier`,
      ...fromProject(c.grant_project_id, c.grant_projects),
    });
  }

  for (const d of (docsResult.data ?? []) as any[]) {
    input.push({
      kind: "document",
      id: d.id,
      title: d.title,
      date: d.due_date,
      statusLabel: DOCUMENT_REQUEST_STATUS_LABELS[d.status] ?? d.status,
      amount: null,
      href: d.grant_project_id ? `/grants/${d.grant_project_id}` : d.client_id ? `/clients/${d.client_id}` : "/echeancier",
      ...fromProject(d.grant_project_id, d.grant_projects, { id: d.client_id, name: d.clients?.name ?? null }),
    });
  }

  for (const p of projects) {
    if (projectsWithEndMilestone.has(p.id)) continue;
    const end = p.internal_target_end_date ?? p.official_end_date;
    if (!end) continue;
    input.push({
      kind: "project_end",
      id: p.id,
      title: "Fin du projet",
      date: end,
      statusLabel: null,
      amount: null,
      href: `/grants/${p.id}`,
      ...fromProject(p.id, null),
    });
  }

  const { priority1, priority2 } = buildSummary(input);
  const p1Items = priority1.reduce((n, p) => n + p.items.length, 0);
  const p2Items = priority2.reduce((n, p) => n + p.items.length, 0);
  const overdue = priority1.reduce((n, p) => n + p.overdueCount, 0);

  return (
    <div className="space-y-7">
      <div className="flex flex-col justify-between gap-4 md:flex-row md:items-end">
        <div>
          <div className="mb-1 flex items-center gap-2 text-sm font-medium text-indigo-600">
            <ClipboardList className="h-4 w-4" /> Résumé
          </div>
          <h1 className="text-3xl font-semibold tracking-tight text-slate-950">Ce qui arrive à échéance</h1>
          <p className="mt-1 text-sm text-slate-500">
            Dossiers classés selon leur prochaine échéance : tâches, échéances de convention, réclamations, documents
            attendus et fin de projet.
          </p>
        </div>
        <Link
          href="/echeancier"
          className="inline-flex items-center justify-center gap-2 rounded-lg border border-slate-200 bg-white px-4 py-2.5 text-sm font-medium text-slate-700 shadow-sm transition hover:bg-slate-50"
        >
          Échéanciers &amp; Tâches <ArrowRight className="h-4 w-4" />
        </Link>
      </div>

      <div className="grid gap-4 sm:grid-cols-3">
        <MetricCard
          tone="red"
          icon={AlertTriangle}
          label={`Priorité 1 · ${PRIORITY_1_DAYS} jours`}
          value={`${priority1.length} dossier${priority1.length > 1 ? "s" : ""}`}
          detail={`${p1Items} échéance${p1Items > 1 ? "s" : ""}`}
        />
        <MetricCard
          tone="amber"
          icon={Clock}
          label={`Priorité 2 · ${PRIORITY_2_DAYS} jours`}
          value={`${priority2.length} dossier${priority2.length > 1 ? "s" : ""}`}
          detail={`${p2Items} échéance${p2Items > 1 ? "s" : ""}`}
        />
        <MetricCard
          tone="slate"
          icon={CalendarClock}
          label="En retard"
          value={String(overdue)}
          detail={overdue > 0 ? "Inclus dans la priorité 1" : "Aucun retard"}
        />
      </div>

      <FollowUpSection projects={followUps} notes={followUpNotes} />

      <PrioritySection
        level={1}
        title="Priorité 1"
        subtitle={`Échéance dans ${PRIORITY_1_DAYS} jours ou moins (retards inclus)`}
        projects={priority1}
        empty={`Rien n'arrive à échéance dans les ${PRIORITY_1_DAYS} prochains jours.`}
      />
      <PrioritySection
        level={2}
        title="Priorité 2"
        subtitle={`Échéance dans ${PRIORITY_1_DAYS + 1} à ${PRIORITY_2_DAYS} jours`}
        projects={priority2}
        empty={`Rien entre ${PRIORITY_1_DAYS + 1} et ${PRIORITY_2_DAYS} jours.`}
      />
    </div>
  );
}

const TONES = {
  red: { icon: "bg-red-50 text-red-600", border: "border-red-200", head: "bg-red-50/60 border-red-100", badge: "bg-red-600 text-white" },
  amber: { icon: "bg-amber-50 text-amber-600", border: "border-amber-200", head: "bg-amber-50/60 border-amber-100", badge: "bg-amber-500 text-white" },
  slate: { icon: "bg-slate-100 text-slate-700", border: "border-slate-200", head: "bg-slate-50 border-slate-100", badge: "bg-slate-700 text-white" },
} as const;

function MetricCard({
  tone,
  icon: Icon,
  label,
  value,
  detail,
}: {
  tone: keyof typeof TONES;
  icon: typeof Clock;
  label: string;
  value: string;
  detail: string;
}) {
  return (
    <div className={`rounded-2xl border bg-white p-5 shadow-sm ${TONES[tone].border}`}>
      <div className="flex items-start justify-between">
        <div>
          <div className="text-sm text-slate-500">{label}</div>
          <div className="mt-2 text-2xl font-semibold tracking-tight text-slate-950">{value}</div>
        </div>
        <div className={`rounded-xl p-2.5 ${TONES[tone].icon}`}>
          <Icon className="h-5 w-5" />
        </div>
      </div>
      <div className="mt-3 text-xs text-slate-400">{detail}</div>
    </div>
  );
}

function PrioritySection({
  level,
  title,
  subtitle,
  projects,
  empty,
}: {
  level: 1 | 2;
  title: string;
  subtitle: string;
  projects: SummaryProject[];
  empty: string;
}) {
  const tone = TONES[level === 1 ? "red" : "amber"];
  return (
    <section className={`overflow-hidden rounded-2xl border bg-white shadow-sm ${tone.border}`}>
      <div className={`flex items-center justify-between border-b px-5 py-4 ${tone.head}`}>
        <div className="flex items-center gap-3">
          <span className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${tone.badge}`}>P{level}</span>
          <div>
            <h2 className="font-semibold text-slate-950">{title}</h2>
            <p className="text-xs text-slate-500">{subtitle}</p>
          </div>
        </div>
        <span className="text-sm text-slate-500">
          {projects.length} dossier{projects.length > 1 ? "s" : ""}
        </span>
      </div>

      {projects.length === 0 ? (
        <div className="px-5 py-10 text-center text-sm text-slate-400">{empty}</div>
      ) : (
        <div className="grid gap-4 p-4 lg:grid-cols-2">
          {projects.map((p) => (
            <ProjectCard key={p.key} project={p} />
          ))}
        </div>
      )}
    </section>
  );
}

const KIND_LABELS: Record<SummaryItemKind, string> = {
  task: "Tâche",
  milestone: "Échéance",
  claim: "Réclamation",
  document: "Document",
  project_end: "Fin de projet",
};
const KIND_BADGE: Record<SummaryItemKind, string> = {
  task: "bg-slate-100 text-slate-700",
  milestone: "bg-indigo-50 text-indigo-700",
  claim: "bg-emerald-50 text-emerald-700",
  document: "bg-sky-50 text-sky-700",
  project_end: "bg-violet-50 text-violet-700",
};

function dueClass(daysLeft: number) {
  if (daysLeft < 0) return "text-red-600 font-semibold";
  if (daysLeft <= 7) return "text-red-600";
  if (daysLeft <= 30) return "text-amber-700";
  return "text-slate-500";
}

function ProjectCard({ project }: { project: SummaryProject }) {
  return (
    <div className="rounded-xl border border-slate-200 bg-white">
      <div className="flex items-start justify-between gap-3 border-b border-slate-100 px-4 py-3">
        <div className="min-w-0">
          {project.projectId ? (
            <Link href={`/grants/${project.projectId}`} className="font-medium text-slate-900 hover:text-indigo-600">
              {project.projectName}
            </Link>
          ) : (
            <span className="font-medium text-slate-900">{project.projectName}</span>
          )}
          <div className="mt-0.5 truncate text-xs text-slate-500">
            {[project.clientName, project.programName].filter(Boolean).join(" · ") || "—"}
          </div>
        </div>
        <div className="shrink-0 text-right">
          <div className={`text-xs ${dueClass(project.nextDaysLeft)}`}>{formatDaysLeft(project.nextDaysLeft)}</div>
          {project.overdueCount > 0 && (
            <div className="mt-1 rounded-full bg-red-50 px-2 py-0.5 text-[11px] font-medium text-red-700">
              {project.overdueCount} en retard
            </div>
          )}
        </div>
      </div>
      <ul className="divide-y divide-slate-100">
        {project.items.map((item) => (
          <li key={`${item.kind}-${item.id}`}>
            <Link href={item.href} className="flex items-center gap-3 px-4 py-2.5 transition hover:bg-slate-50">
              <span className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ${KIND_BADGE[item.kind]}`}>
                {KIND_LABELS[item.kind]}
              </span>
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm text-slate-800">{item.title}</div>
                <div className="text-[11px] text-slate-400">
                  {formatDate(item.date)}
                  {item.statusLabel ? ` · ${item.statusLabel}` : ""}
                  {item.amount != null ? ` · ${money(item.amount)}` : ""}
                </div>
              </div>
              <span className={`shrink-0 text-xs ${dueClass(item.daysLeft)}`}>{formatDaysLeft(item.daysLeft)}</span>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

function formatDate(value: string) {
  return new Intl.DateTimeFormat("fr-CA", { day: "numeric", month: "short", year: "numeric" }).format(
    new Date(`${value.slice(0, 10)}T12:00:00`)
  );
}

function money(n: number) {
  return new Intl.NumberFormat("fr-CA", { style: "currency", currency: "CAD", maximumFractionDigits: 0 }).format(n);
}

const FOLLOW_UP_BADGE: Record<FollowUpKind, string> = {
  claim: "bg-emerald-50 text-emerald-700",
  ddr: "bg-emerald-50 text-emerald-700",
  deposit: "bg-indigo-50 text-indigo-700",
  new_dossier: "bg-sky-50 text-sky-700",
  billing_plan: "bg-amber-50 text-amber-700",
};

// Jade : suivi des 30 jours qui suivent une réclamation déclarée, un dépôt ou un nouveau dossier.
function FollowUpSection({ projects, notes }: { projects: FollowUpProject[]; notes: Record<string, string> }) {
  return (
    <section className="overflow-hidden rounded-2xl border border-indigo-200 bg-white shadow-sm">
      <div className="flex items-center justify-between border-b border-indigo-100 bg-indigo-50/60 px-5 py-4">
        <div className="flex items-center gap-3">
          <span className="rounded-xl bg-indigo-100 p-2 text-indigo-700">
            <Eye className="h-4 w-4" />
          </span>
          <div>
            <h2 className="font-semibold text-slate-950">Suivi — {FOLLOW_UP_DAYS} jours</h2>
            <p className="text-xs text-slate-500">
              Réclamations, dépôts, nouveaux dossiers et plans de facturation : à surveiller pendant {FOLLOW_UP_DAYS} jours.
              Coche une ligne quand le suivi est fait.
            </p>
          </div>
        </div>
        <span className="text-sm text-slate-500">
          {projects.length} dossier{projects.length > 1 ? "s" : ""}
        </span>
      </div>

      {projects.length === 0 ? (
        <div className="px-5 py-10 text-center text-sm text-slate-400">Aucun suivi en cours.</div>
      ) : (
        <div className="grid gap-4 p-4 lg:grid-cols-2">
          {projects.map((project) => (
            <div key={project.key} className="rounded-xl border border-slate-200 bg-white">
              <div className="border-b border-slate-100 px-4 py-3">
                {project.projectId ? (
                  <Link href={`/grants/${project.projectId}`} className="font-medium text-slate-900 hover:text-indigo-600">
                    {project.projectName ?? "Dossier"}
                  </Link>
                ) : (
                  <span className="font-medium text-slate-900">{project.projectName ?? "Dossier"}</span>
                )}
                <div className="mt-0.5 truncate text-xs text-slate-500">
                  {project.clientId ? (
                    <Link href={`/clients/${project.clientId}`} className="hover:underline">
                      {project.clientName ?? "Client"}
                    </Link>
                  ) : (
                    project.clientName ?? "—"
                  )}
                </div>
              </div>
              <ul className="divide-y divide-slate-100">
                {project.items.map((item) => (
                  <li key={`${item.kind}-${item.id}`}>
                    <div className="flex items-center gap-1 pl-3">
                    <FollowUpDoneCheckbox kind={item.kind} refId={item.id} />
                    <Link href={item.href} className="flex min-w-0 flex-1 items-center gap-3 px-2 py-2.5 transition hover:bg-slate-50">
                      <span className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ${FOLLOW_UP_BADGE[item.kind]}`}>
                        {FOLLOW_UP_KIND_LABELS[item.kind]}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm text-slate-800">{item.title}</div>
                        <div className="text-[11px] text-slate-400">
                          {formatDate(item.date)}
                          {item.statusLabel ? ` · ${item.statusLabel}` : ""}
                          {item.amount != null ? ` · ${money(item.amount)}` : ""}
                        </div>
                      </div>
                      <span className="shrink-0 text-right text-xs text-indigo-700">
                        Jour {item.day}/{FOLLOW_UP_DAYS}
                        <span className="block text-[11px] text-slate-400">
                          {item.daysLeft === 0 ? "dernier jour" : `encore ${item.daysLeft} j`}
                        </span>
                      </span>
                    </Link>
                    </div>
                    <FollowUpNote kind={item.kind} refId={item.id} initialNote={notes[`${item.kind}:${item.id}`] ?? ""} />
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
