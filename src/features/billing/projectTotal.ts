// Jade : le plan de facturation doit couvrir le COÛT TOTAL du projet, pas seulement la portion
// subventionnée. Ex. Vélozone : projet de 10 500 $, subvention de 50 % -> il faut facturer les
// 10 500 $ (le client doit dépenser la totalité pour obtenir son remboursement), pas 5 250 $.
//
// Une convention met souvent en évidence le montant de l'aide par activité ; quand la somme des
// activités lues est plus basse que le coût total connu du projet, on remonte chaque montant au
// prorata pour que le total corresponde au coût total -- et on l'écrit dans la description de la
// ligne pour que ce soit visible et corrigeable avant de générer les versements.
import { resolveSubsidyInputs } from "@/features/grants/subsidyMath";

const cents = (n: number) => Math.round(n * 100) / 100;
const moneyCad = (n: number) => new Intl.NumberFormat("fr-CA", { style: "currency", currency: "CAD" }).format(n);

/**
 * Coût total du projet connu pour un dossier : champ « coût total » du dossier, sinon
 * subvention maximale ÷ taux d'aide (dossier ou entente). null si rien ne permet de le savoir.
 */
export function resolveProjectTotalCost(
  project: { grant_rate?: number | null; approved_grant_amount?: number | null; total_project_cost?: number | null },
  agreement: { grant_rate?: number | null; grant_amount?: number | null } | null
): number | null {
  const inputs = resolveSubsidyInputs(project, agreement, 0);
  if (inputs.totalProjectCost != null && inputs.totalProjectCost > 0) return cents(inputs.totalProjectCost);
  const rate = inputs.rate != null && inputs.rate > 0 && inputs.rate <= 1 ? inputs.rate : null;
  if (rate != null && inputs.maxSubsidy != null && inputs.maxSubsidy > 0) return cents(inputs.maxSubsidy / rate);
  return null;
}

/** true si la somme des lignes est nettement sous le coût total (écart > 0,5 % et > 1 $). */
export function isBelowProjectTotal(sum: number, projectTotal: number | null): boolean {
  if (projectTotal == null || projectTotal <= 0 || sum <= 0) return false;
  return projectTotal - sum > Math.max(1, projectTotal * 0.005);
}

/**
 * Remonte les montants au prorata pour que leur somme égale le coût total du projet. Ne baisse
 * jamais un montant (si la somme dépasse déjà le coût total, rien ne change). Les lignes sans
 * montant restent telles quelles. L'arrondi au cent est absorbé par la plus grosse ligne.
 */
export function scaleToProjectTotal<T extends { amount: number | null; description: string | null }>(
  items: T[],
  projectTotal: number | null
): { items: T[]; scaled: boolean; previousSum: number } {
  const previousSum = cents(items.reduce((s, it) => s + (it.amount ?? 0), 0));
  if (projectTotal == null || !isBelowProjectTotal(previousSum, projectTotal)) return { items, scaled: false, previousSum };

  const factor = projectTotal / previousSum;
  const note = `Montant ajusté au coût total du projet (${moneyCad(projectTotal)}) : la convention totalisait ${moneyCad(previousSum)}, probablement la portion subvention seulement.`;
  const scaled = items.map((it) => (it.amount == null || it.amount <= 0 ? it : { ...it, amount: cents(it.amount * factor), description: it.description ? `${it.description}\n${note}` : note }));

  const diff = cents(projectTotal - scaled.reduce((s, it) => s + (it.amount ?? 0), 0));
  if (diff !== 0) {
    let biggest = -1;
    let biggestAmount = -Infinity;
    scaled.forEach((it, i) => {
      if (it.amount != null && it.amount > biggestAmount) {
        biggest = i;
        biggestAmount = it.amount;
      }
    });
    const target = biggest >= 0 ? scaled[biggest] : undefined;
    if (target) scaled[biggest] = { ...target, amount: cents((target.amount ?? 0) + diff) } as T;
  }
  return { items: scaled, scaled: true, previousSum };
}
