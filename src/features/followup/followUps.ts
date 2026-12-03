// Jade : « Suivi — 30 jours » du Résumé. Pendant les 30 jours qui suivent un événement important
// sur un dossier, le client et le dossier restent visibles pour s'assurer que tout s'est bien passé :
//  - une réclamation déclarée (statut « soumise », date de soumission) ou un DDR marqué déposé ;
//  - un dossier déposé (passé « En attente d'approbation ») ;
//  - un nouveau dossier ouvert ;
//  - un plan de facturation généré.
// Chaque élément peut être coché « Suivi fait » (table follow_up_done, 0085) pour le retirer avant.
// Calcul pur (aucune requête) -- les données sont chargées dans src/app/(dashboard)/resume/page.tsx.

export const FOLLOW_UP_DAYS = 30;

export type FollowUpKind = "claim" | "ddr" | "deposit" | "new_dossier" | "billing_plan";

export const FOLLOW_UP_KIND_LABELS: Record<FollowUpKind, string> = {
  claim: "Réclamation déclarée",
  ddr: "DDR déposé",
  deposit: "Dossier déposé",
  new_dossier: "Nouveau dossier",
  billing_plan: "Plan de facturation",
};

export type FollowUpInput = {
  kind: FollowUpKind;
  id: string;
  title: string;
  date: string; // AAAA-MM-JJ ou horodatage ISO
  statusLabel: string | null;
  amount: number | null;
  href: string;
  projectId: string | null;
  projectName: string | null;
  clientId: string | null;
  clientName: string | null;
};

export type FollowUpItem = FollowUpInput & { day: number; daysLeft: number };

export type FollowUpProject = {
  key: string;
  projectId: string | null;
  projectName: string | null;
  clientId: string | null;
  clientName: string | null;
  items: FollowUpItem[];
};

const DAY_MS = 86_400_000;

function startOfDayUtc(value: string): number | null {
  const d = new Date(value.length <= 10 ? `${value}T00:00:00Z` : value);
  if (Number.isNaN(d.getTime())) return null;
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

/** Date AAAA-MM-JJ d'il y a FOLLOW_UP_DAYS jours (borne des requêtes). */
export function followUpSince(now: Date = new Date()): string {
  return new Date(now.getTime() - FOLLOW_UP_DAYS * DAY_MS).toISOString().slice(0, 10);
}

/**
 * Garde les événements des 30 derniers jours, regroupés par dossier (le plus récent en premier).
 * day = jour du suivi (1 le jour même), daysLeft = jours restants avant la fin du suivi.
 */
export function buildFollowUps(input: FollowUpInput[], now: Date = new Date()): FollowUpProject[] {
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const groups = new Map<string, FollowUpProject>();
  const seen = new Set<string>();

  for (const it of input) {
    const start = startOfDayUtc(it.date);
    if (start == null) continue;
    const elapsed = Math.round((today - start) / DAY_MS);
    if (elapsed < 0 || elapsed >= FOLLOW_UP_DAYS) continue;
    const dedupe = `${it.kind}:${it.id}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);

    const key = it.projectId ?? `client:${it.clientId ?? it.id}`;
    const group = groups.get(key) ?? { key, projectId: it.projectId, projectName: it.projectName, clientId: it.clientId, clientName: it.clientName, items: [] };
    group.items.push({ ...it, day: elapsed + 1, daysLeft: FOLLOW_UP_DAYS - elapsed - 1 });
    groups.set(key, group);
  }

  const list = [...groups.values()];
  for (const g of list) g.items.sort((a, b) => a.day - b.day);
  // Dossier dont l'événement est le plus récent en premier.
  list.sort((a, b) => (a.items[0]?.day ?? 99) - (b.items[0]?.day ?? 99));
  return list;
}
