-- 0086_follow_up_notes.sql
--
-- Jade : notes personnelles sous chaque élément du « Suivi — 30 jours » (Résumé).
-- Une note par élément suivi (kind + ref_id, même clé que follow_up_done, 0085).
-- Additif seulement ; peut être relancé sans erreur.

create table if not exists follow_up_notes (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  kind text not null check (length(kind) between 1 and 40),
  ref_id uuid not null,
  note text not null check (length(note) <= 4000),
  updated_by uuid references organization_users(id) on delete set null,
  updated_at timestamptz not null default now(),
  unique (organization_id, kind, ref_id)
);

alter table follow_up_notes enable row level security;

drop policy if exists "follow_up_notes_select_staff" on follow_up_notes;
create policy "follow_up_notes_select_staff" on follow_up_notes
  for select using (is_org_staff(organization_id));
drop policy if exists "follow_up_notes_insert_staff" on follow_up_notes;
create policy "follow_up_notes_insert_staff" on follow_up_notes
  for insert with check (is_org_staff(organization_id));
drop policy if exists "follow_up_notes_update_staff" on follow_up_notes;
create policy "follow_up_notes_update_staff" on follow_up_notes
  for update using (is_org_staff(organization_id));
drop policy if exists "follow_up_notes_delete_staff" on follow_up_notes;
create policy "follow_up_notes_delete_staff" on follow_up_notes
  for delete using (is_org_staff(organization_id));
