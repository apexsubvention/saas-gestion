-- 0085_follow_up_done.sql
--
-- Jade : case à cocher du « Suivi — 30 jours » (Résumé). Une ligne ici = un élément de suivi
-- marqué comme fait (réclamation, DDR, dépôt, nouveau dossier, plan de facturation) : il disparaît
-- du suivi avant la fin des 30 jours. ref_id = id de l'élément suivi (réclamation, échéance, DDR,
-- événement du dossier ou dossier).
-- Additif seulement ; peut être relancé sans erreur.

create table if not exists follow_up_done (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  kind text not null check (length(kind) between 1 and 40),
  ref_id uuid not null,
  done_by uuid references organization_users(id) on delete set null,
  done_at timestamptz not null default now(),
  unique (organization_id, kind, ref_id)
);

alter table follow_up_done enable row level security;

drop policy if exists "follow_up_done_select_staff" on follow_up_done;
create policy "follow_up_done_select_staff" on follow_up_done
  for select using (is_org_staff(organization_id));
drop policy if exists "follow_up_done_insert_staff" on follow_up_done;
create policy "follow_up_done_insert_staff" on follow_up_done
  for insert with check (is_org_staff(organization_id));
drop policy if exists "follow_up_done_delete_staff" on follow_up_done;
create policy "follow_up_done_delete_staff" on follow_up_done
  for delete using (is_org_staff(organization_id));
