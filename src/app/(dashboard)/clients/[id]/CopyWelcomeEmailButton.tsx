"use client";

// Jade : bouton « Copier le courriel d'accès » -- courriel de bienvenue au portail (lien, courriel,
// mot de passe) prêt à coller dans un courriel au client. Voir src/lib/portal/welcomeMessage.ts.
import { useEffect, useState } from "react";
import { portalLoginUrl, portalWelcomeMessage } from "@/lib/portal/welcomeMessage";

export function CopyWelcomeEmailButton({
  email,
  password,
  fullName,
  showPreview = false,
}: {
  email: string | null;
  password: string | null;
  fullName?: string | null;
  showPreview?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  // Adresse du site lue après le chargement (évite un écart entre le rendu serveur et le navigateur).
  const [origin, setOrigin] = useState("");
  useEffect(() => setOrigin(window.location.origin), []);
  if (!email || !password) return null;

  const text = portalWelcomeMessage({ email, password, fullName, portalUrl: portalLoginUrl(origin) });

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      /* copie manuelle depuis l'aperçu si l'API presse-papier est indisponible */
    }
  }

  return (
    <div className="space-y-1">
      {showPreview && (
        <pre className="whitespace-pre-wrap rounded-md bg-white p-2 font-sans text-xs leading-relaxed text-neutral-700 ring-1 ring-neutral-200">{text}</pre>
      )}
      <button type="button" onClick={copy} className="rounded-md border border-neutral-300 bg-white px-2 py-1 text-xs font-medium text-neutral-700 hover:bg-neutral-50">
        {copied ? "Copié ✓" : "Copier le courriel d'accès"}
      </button>
    </div>
  );
}
