// Jade (2026-11-23) : courriel de bienvenue prêt à copier-coller quand on crée un accès au portail
// client (aucun courriel n'est envoyé automatiquement -- Jade le transmet elle-même).

/** Lien de connexion du portail client, à partir de l'adresse du site ouvert (ex. https://apex…/portal/login). */
export function portalLoginUrl(origin: string): string {
  return `${origin.replace(/\/+$/, "")}/portal/login`;
}

function firstName(fullName: string | null | undefined): string | null {
  const first = (fullName ?? "").trim().split(/\s+/)[0];
  return first ? first : null;
}

export function portalWelcomeMessage(input: { email: string; password: string; portalUrl: string; fullName?: string | null }): string {
  const name = firstName(input.fullName);
  return [
    name ? `Bonjour ${name},` : "Bonjour,",
    "",
    `Bienvenue sur le portail Apex : ${input.portalUrl}`,
    "",
    "Voici tes accès :",
    `• Courriel : ${input.email}`,
    `• Mot de passe : ${input.password}`,
    "",
    "Tu pourras changer le mot de passe lors de ta première connexion.",
    "",
    "C'est sur le portail qu'on pourra suivre la subvention obtenue, et les suivantes :) Tu y trouveras ta convention de subvention, le plan de versements, la gestion des réclamations, le dépôt des factures payées, etc.",
    "",
    "Merci !",
  ].join("\n");
}
