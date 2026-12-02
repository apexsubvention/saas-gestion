-- 0083_service_agreement_category.sql
--
-- Jade : section « Entente signée » dans la fiche client -- l'entente de service signée entre
-- Apex et le client (mandat, honoraires). À ne pas confondre avec 'agreement' (« Convention »),
-- qui est la convention de subvention signée avec le bailleur de fonds.
-- Additif seulement ; peut être relancé sans erreur.

alter table documents drop constraint if exists documents_category_check;
alter table documents add constraint documents_category_check check (category in (
  'application','agreement','invoice','ddr_report','payment_proof','budget','report',
  'claim_form','annex','proposal','bank_statement',
  'email_attachment','meeting_attachment','other',
  'deposit_proof','invoice_template',
  'service_agreement'
));
