-- Every link a supplier was ever emailed keeps working (Nov 30, 2026).
-- Before this, only the current and the one previous link worked, so after a
-- reminder plus a "Resend link" the supplier's first email showed "not valid".
alter table supplier_invites add column if not exists older_token_hashes text[] not null default '{}';
create index if not exists supplier_invites_older_tokens_idx on supplier_invites using gin (older_token_hashes);
