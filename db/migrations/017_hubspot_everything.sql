-- HubSpot sync for everything, not just clients and deals (Nov 30, 2026):
-- vendors (suppliers), referral partners, website contact messages, supplier
-- quotes, and every email the site sends to clients and suppliers.
-- Additive only: new nullable columns, nothing is changed or removed.
alter table notifications add column if not exists subject text;
alter table notifications add column if not exists body_text text;
alter table notifications add column if not exists hubspot_email_id text;

alter table suppliers add column if not exists hubspot_company_id text;
alter table suppliers add column if not exists hubspot_contact_id text;
alter table suppliers add column if not exists hubspot_synced_at timestamptz;

alter table partners add column if not exists hubspot_contact_id text;
alter table partners add column if not exists hubspot_synced_at timestamptz;

alter table contact_messages add column if not exists hubspot_contact_id text;
alter table contact_messages add column if not exists hubspot_note_id text;

alter table supplier_invites add column if not exists hubspot_note_id text;
