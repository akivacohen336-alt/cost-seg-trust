// Sends everything to HubSpot: vendors, referral partners, clients and deals,
// website messages, supplier quotes and every email the site sent to a client
// or supplier. Each step only picks up what is new or changed since the last
// run, and records the HubSpot id it got, so running it again never makes a
// second copy. Test suppliers and test deals are left out.
import { after } from "next/server";
import { config } from "./config";
import { db } from "./db";
import { syncDealToHubSpot } from "./deals";
import {
  addNote, associate, domainFromEmail, hubspotConnected, logEmail, setupHubSpot, upsertCompany, upsertContact,
} from "./hubspot";
import { esc, usd } from "./notify";
import { splitName } from "./validation";

export type SyncResult = {
  ok: boolean;
  vendors: number; partners: number; deals: number; messages: number; quotes: number; emails: number;
  failed: number; more: boolean; error?: string;
};

// Emails to these are internal alerts and logins, not correspondence.
const NOT_CORRESPONDENCE = ["owner_%", "admin_%", "test"];
const LOCK_KEY = "hubspot_sync_lock";

/** Only one sync at a time (a lease that expires by itself if a run dies). */
async function takeLock(seconds: number): Promise<boolean> {
  const until = new Date(Date.now() + seconds * 1000).toISOString();
  const rows = await db()`
    insert into app_settings (key, value) values (${LOCK_KEY}, ${db().json({ until })})
    on conflict (key) do update set value = excluded.value, updated_at = now()
      where (app_settings.value->>'until')::timestamptz < now()
    returning key`;
  return rows.length > 0;
}
const releaseLock = () => db()`delete from app_settings where key = ${LOCK_KEY}`;

export async function syncAllToHubSpot(opts: { budgetMs?: number } = {}): Promise<SyncResult> {
  const result: SyncResult = { ok: true, vendors: 0, partners: 0, deals: 0, messages: 0, quotes: 0, emails: 0, failed: 0, more: false };
  if (!(await hubspotConnected())) return { ...result, ok: false, error: "HubSpot is not connected yet." };
  const budgetMs = opts.budgetMs ?? 45_000;
  if (!(await takeLock(Math.ceil(budgetMs / 1000) + 30))) return { ...result, ok: false, error: "A sync is already running. Try again in a minute." };
  const started = Date.now();
  const timeLeft = () => Date.now() - started < budgetMs;
  const sql = db();
  const fail = (what: string, e: unknown) => { result.failed++; console.error(`HubSpot sync (${what}):`, (e as Error).message); };
  try {
    const [pipe] = await sql`select 1 from app_settings where key = 'hubspot_pipeline'`;
    if (!pipe) await setupHubSpot();

    // 1. Vendors: a company (type Vendor) plus its contact person.
    const vendors = await sql`select * from suppliers where not is_test
      and (hubspot_synced_at is null or updated_at > hubspot_synced_at) order by created_at limit 50`;
    for (const v of vendors) {
      if (!timeLeft()) { result.more = true; break; }
      try {
        const companyId = await upsertCompany({
          name: v.company_name, domain: domainFromEmail(String(v.email)), phone: v.phone, description: v.description, type: "VENDOR",
        }, v.hubspot_company_id);
        const { first, last } = splitName(v.contact_name || v.company_name);
        const contactId = await upsertContact({
          email: String(v.email), firstName: first, lastName: last, phone: v.phone, company: v.company_name, role: "Vendor",
        }, v.hubspot_contact_id);
        await associate("contacts", contactId, "companies", companyId);
        await sql`update suppliers set hubspot_company_id = ${companyId}, hubspot_contact_id = ${contactId},
                  hubspot_synced_at = now() where id = ${v.id}`;
        result.vendors++;
      } catch (e) { fail(`vendor ${v.company_name}`, e); }
    }

    // 2. Referral partners: a contact (and their company, if they gave one).
    const partners = await sql`select * from partners where email is not null
      and (hubspot_synced_at is null or updated_at > hubspot_synced_at) order by created_at limit 50`;
    for (const p of partners) {
      if (!timeLeft()) { result.more = true; break; }
      try {
        const { first, last } = splitName(p.name);
        const contactId = await upsertContact({
          email: String(p.email), firstName: first, lastName: last, phone: p.phone, company: p.company, role: "Referral partner",
        }, p.hubspot_contact_id);
        if (p.company) {
          const companyId = await upsertCompany({ name: p.company, domain: domainFromEmail(String(p.email)), type: "PARTNER" });
          await associate("contacts", contactId, "companies", companyId);
        }
        await sql`update partners set hubspot_contact_id = ${contactId}, hubspot_synced_at = now() where id = ${p.id}`;
        result.partners++;
      } catch (e) { fail(`partner ${p.name}`, e); }
    }

    // 3. Clients and deals (new, changed, or failed last time).
    const deals = await sql`select id from deals where not is_test
      and (hubspot_deal_id is null or hubspot_synced_at is null or updated_at > hubspot_synced_at)
      order by created_at limit 100`;
    for (const d of deals) {
      if (!timeLeft()) { result.more = true; break; }
      const r = await syncDealToHubSpot(d.id);
      if (r.status === "synced") result.deals++; else result.failed++;
    }

    // 4. Website contact-page messages: the person as a contact, the message as a note.
    const messages = await sql`select * from contact_messages where hubspot_note_id is null
      and full_name !~* 'test' and email !~* 'test' order by created_at limit 100`;
    for (const m of messages) {
      if (!timeLeft()) { result.more = true; break; }
      try {
        const { first, last } = splitName(m.full_name);
        const contactId = m.hubspot_contact_id ?? await upsertContact({
          email: String(m.email).toLowerCase(), firstName: first, lastName: last, phone: m.phone, roleIfNew: "Website contact",
        });
        await sql`update contact_messages set hubspot_contact_id = ${contactId} where id = ${m.id}`;
        const noteId = await addNote(new Date(m.created_at),
          `<p><b>Website message: ${esc(m.topic)}</b></p><p style="white-space:pre-line">${esc(m.message)}</p>`,
          { contacts: [contactId] });
        await sql`update contact_messages set hubspot_note_id = ${noteId} where id = ${m.id}`;
        result.messages++;
      } catch (e) { fail(`message ${m.id}`, e); }
    }

    // 5. Supplier answers (quote or decline): a note on the deal and the vendor.
    const answers = await sql`select i.id, i.status, i.responded_at, s.company_name, s.hubspot_company_id, s.hubspot_contact_id,
        d.hubspot_deal_id, q.fee, q.study_type, q.turnaround_days, q.est_first_year_deduction, q.est_first_year_tax_savings, q.comments
      from supplier_invites i join suppliers s on s.id = i.supplier_id join deals d on d.id = i.deal_id
      left join supplier_quotes q on q.invite_id = i.id
      where i.status in ('submitted', 'declined') and i.hubspot_note_id is null
        and not d.is_test and not s.is_test and d.hubspot_deal_id is not null and s.hubspot_company_id is not null
      order by i.responded_at nulls first limit 100`;
    for (const a of answers) {
      if (!timeLeft()) { result.more = true; break; }
      try {
        const lines = a.status === "declined"
          ? [`<b>${esc(a.company_name)} declined to quote.</b>`, a.comments ? esc(a.comments) : null]
          : [`<b>Quote received from ${esc(a.company_name)}</b>`,
             `Fee: ${usd(a.fee)}`,
             a.study_type ? `Study type: ${esc(a.study_type)}` : null,
             a.turnaround_days != null ? `Turnaround: ${a.turnaround_days} days` : null,
             a.est_first_year_deduction != null ? `Est. first-year deduction: ${usd(a.est_first_year_deduction)}` : null,
             a.est_first_year_tax_savings != null ? `Est. first-year tax savings: ${usd(a.est_first_year_tax_savings)}` : null,
             a.comments ? `Comments: ${esc(a.comments)}` : null];
        const noteId = await addNote(new Date(a.responded_at ?? Date.now()), lines.filter(Boolean).map(l => `<p>${l}</p>`).join(""), {
          deals: [a.hubspot_deal_id], companies: [a.hubspot_company_id], contacts: a.hubspot_contact_id ? [a.hubspot_contact_id] : [],
        });
        await sql`update supplier_invites set hubspot_note_id = ${noteId} where id = ${a.id}`;
        result.quotes++;
      } catch (e) { fail(`quote ${a.id}`, e); }
    }

    // 6. Emails the site sent to clients and suppliers.
    const emails = await sql`select n.*, d.hubspot_deal_id, d.is_test from notifications n left join deals d on d.id = n.deal_id
      where n.channel = 'email' and n.status = 'sent' and n.hubspot_email_id is null
        and not (n.purpose like any (${NOT_CORRESPONDENCE}))
      order by n.created_at limit 200`;
    for (const n of emails) {
      if (!timeLeft()) { result.more = true; break; }
      try {
        const to = String(n.recipient).split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
        // Only people already in HubSpot (so test suppliers and test deals stay out).
        const people = n.is_test ? [] : await sql`
          select hubspot_contact_id as contact, null::text as company from clients where email = any(${to}) and hubspot_contact_id is not null
          union all select hubspot_contact_id, hubspot_company_id from suppliers where email = any(${to}) and not is_test and hubspot_contact_id is not null
          union all select hubspot_contact_id, null from partners where email = any(${to}) and hubspot_contact_id is not null`;
        if (!people.length) {
          await sql`update notifications set hubspot_email_id = 'skipped' where id = ${n.id}`;
          continue;
        }
        const emailId = await logEmail({
          at: new Date(n.created_at), status: "SENT", from: fromAddress(), to,
          subject: n.subject ?? purposeLabel(n.purpose),
          text: n.body_text ?? "(This email was sent before the site kept a copy of the text.)",
        }, {
          contacts: people.map(p => p.contact),
          companies: people.map(p => p.company).filter(Boolean),
          deals: n.hubspot_deal_id ? [n.hubspot_deal_id] : [],
        });
        await sql`update notifications set hubspot_email_id = ${emailId} where id = ${n.id}`;
        result.emails++;
      } catch (e) { fail(`email ${n.id}`, e); }
    }
  } catch (e) {
    result.ok = false;
    result.error = (e as Error).message.slice(0, 300);
  } finally {
    await releaseLock().catch(() => {});
  }
  if (result.failed && !result.error) result.ok = false;
  await db()`insert into app_settings (key, value) values ('hubspot_last_sync', ${db().json({ at: new Date().toISOString(), ...result })})
             on conflict (key) do update set value = excluded.value, updated_at = now()`.catch(() => {});
  return result;
}

const fromAddress = () => config.resend.from.match(/<([^>]+)>/)?.[1] ?? config.resend.from;

const purposeLabel = (p: string) => ({
  supplier_invite: "Quote request", supplier_reminder: "Quote reminder", client_comparison: "Your quote comparison",
} as Record<string, string>)[p] ?? p.replace(/_/g, " ");

let lastQueued = 0;

/**
 * Runs a sync after the current page or request has answered (at most every
 * 2 minutes per server). Does nothing when HubSpot isn't connected.
 */
export function queueHubSpotSync(force = false) {
  if (!force && Date.now() - lastQueued < 2 * 60_000) return;
  lastQueued = Date.now();
  try {
    after(async () => {
      if (await hubspotConnected()) await syncAllToHubSpot().catch(e => console.error("HubSpot sync", e));
    });
  } catch {
    // Outside a request (tests, scripts): nothing to schedule.
  }
}
