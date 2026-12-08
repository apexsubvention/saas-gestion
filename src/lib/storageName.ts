// Jade : Supabase Storage refuse les accents, apostrophes, tirets longs, etc. dans le chemin d'un
// fichier (« Invalid key ») -- ex. « Convention – Collect Édition.pdf ». Le chemin de stockage
// utilise donc une version simplifiée du nom ; le vrai nom reste affiché tel quel (colonne filename).
export function safeStorageName(name: string): string {
  const cleaned = name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[_.]+|_+$/g, "");
  return (cleaned || "fichier").slice(0, 120);
}
