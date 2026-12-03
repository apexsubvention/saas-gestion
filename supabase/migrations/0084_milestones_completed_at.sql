-- 0084_milestones_completed_at.sql
--
-- Jade : date à laquelle une échéance a été marquée « Fait ». Sert au suivi de 30 jours du Résumé
-- (ex. « Réclamation mi-projet » cochée -> le dossier reste en suivi 30 jours).
-- Additif seulement ; peut être relancé sans erreur.

alter table milestones add column if not exists completed_at timestamptz;
