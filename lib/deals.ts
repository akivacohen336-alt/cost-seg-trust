import { config } from "./config";
import { db, logEvent } from "./db";
import { associate, associateDealWithContact, hubspotConnected, updateDealStage, upsertContact, upsertDeal } from "./hubspot";
import { notifyOwnerOfNewDeal, usd } from "./notify";
import { stageLabel, type StageKey } from "./stages";
import { cityState, splitName, type QuoteRequest } from "./validation";

export type CreateResult = { dealId: string; number: number; duplicate: boolean };

/** A quote request from our own form, or a lead from the main website that may lack some property facts. */
export type DealInput = Omit<QuoteRequest, "propertyType" | "purchasePrice" | "placedInService" | "phone" | "consent" | "website"> & {
  propertyType: string; purchasePrice?: number; placedInService?: string; phone?: string;
  isTest?: boolean; source?: string;
};

/** Saves a quote request. Idempotent on requestKey: a repeat returns the original deal. */
export async function createDealFromRequest(r: DealInput): Promise<CreateResult> {
  const { first, last } = splitName(r.fullName);
  return db().begin(async tx => {
    const [client] = await tx`
      insert into clients (email, first_name, last_name, phone)
      values (${r.email}, ${first}, ${last}, ${r.phone ?? null})
      on conflict (email) do update set first_name = excluded.first_name, last_name = excluded.last_name,
        phone = coalesce(excluded.phone, clients.phone)
      returning id, partner_id`;
    // The partner who first referred this client keeps them; otherwise the partner link used now, if any.
    const partnerId = client.partner_id ?? (r.ref ? (await tx`select id from partners where code = ${r.ref} and active`)[0]?.id ?? null : null);
    const [deal] = await tx`
      insert into deals (request_key, client_id, property_address, property_city_state, property_type, purchase_price,
        placed_in_service, land_value, renovation_spend, has_cpa, client_notes, consent_contact, consent_at,
        utm_source, utm_medium, utm_campaign, partner_id, is_test)
      values (${r.requestKey}, ${client.id}, ${r.propertyAddress}, ${cityState(r.propertyAddress)}, ${r.propertyType},
        ${r.purchasePrice ?? null}, ${r.placedInService ?? null}, ${r.landValue ?? null}, ${r.renovationSpend ?? null},
        ${r.hasCpa ? r.hasCpa === "yes" : null}, ${r.notes ?? null}, true, now(),
        ${r.utmSource ?? null}, ${r.utmMedium ?? null}, ${r.utmCampaign ?? null},
        ${partnerId}, ${r.isTest ?? false})
      on conflict (request_key) do nothing
      returning id, number, partner_id`;
    if (!deal) {
      const [existing] = await tx`select id, number from deals where request_key = ${r.requestKey}`;
      return { dealId: existing.id, number: existing.number, duplicate: true };
    }
    if (partnerId && !client.partner_id) await tx`update clients set partner_id = ${partnerId} where id = ${client.id}`;
    await tx`insert into deal_events (deal_id, kind, detail) values (${deal.id}, 'created', ${tx.json({ source: r.source ?? r.utmSource ?? "website", ...(r.isTest ? { test: true } : {}), ...(partnerId ? { partner: client.partner_id ? "returning client" : r.ref } : {}) })})`;
    return { dealId: deal.id, number: deal.number, duplicate: false };
  });
}

/** Runs everything that happens after a new deal is saved. Never throws. */
export async function afterDealCreated(dealId: string) {
  const d = await loadDeal(dealId);
  if (!d) return;
  const results = await Promise.allSettled([
    notifyOwnerOfNewDeal({
      id: d.id, number: d.number, clientName: `${d.first_name} ${d.last_name}`.trim(), email: d.email, phone: d.phone,
      propertyType: d.property_type, address: d.property_address, purchasePrice: d.purchase_price == null ? null : Number(d.purchase_price),
      placedInService: fmtDate(d.placed_in_service), landValue: d.land_value,
      renovationSpend: d.renovation_spend == null ? null : Number(d.renovation_spend), hasCpa: d.has_cpa, notes: d.client_notes,
      utm: [d.utm_source, d.utm_medium, d.utm_campaign].filter(Boolean).join(" / ") || null,
      partner: partnerName(d), isTest: d.is_test,
    }).then(async r => {
      await logEvent(dealId, "owner_notified", { email: r.email.status });
    }),
    syncDealToHubSpot(dealId),
  ]);
  for (const r of results) if (r.status === "rejected") console.error("afterDealCreated:", r.reason);
}

export async function loadDeal(dealId: string): Promise<any> {
  const [d] = await db()`
    select d.*, c.email::text as email, c.first_name, c.last_name, c.phone, c.hubspot_contact_id,
           p.name as partner_name, p.company as partner_company
    from deals d join clients c on c.id = d.client_id left join partners p on p.id = d.partner_id where d.id = ${dealId}`;
  return d;
}

/** "Jane Smith (Smith Realty)", or null when no partner referred the deal. */
export const partnerName = (d: { partner_name?: string | null; partner_company?: string | null }) =>
  d.partner_name ? `${d.partner_name}${d.partner_company ? ` (${d.partner_company})` : ""}` : null;

const fmtDate = (v: Date | string | null) => (v == null ? "—" : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));

export function hubspotDealName(d: { number: number; property_type: string; property_address: string }) {
  return `CST-${d.number} · ${d.property_type} · ${d.property_address}`;
}

function hubspotDescription(d: any) {
  return [
    `Property: ${d.property_type} at ${d.property_address}`,
    `Purchase price: ${usd(d.purchase_price)}`,
    `Placed in service: ${fmtDate(d.placed_in_service)}`,
    `Land value: ${d.land_value ?? "—"}`,
    `Renovation spend: ${d.renovation_spend == null ? "—" : usd(d.renovation_spend)}`,
    `Has a CPA: ${d.has_cpa == null ? "—" : d.has_cpa ? "Yes" : "No"}`,
    d.client_notes ? `Client notes: ${d.client_notes}` : null,
    partnerName(d) ? `Referred by: ${partnerName(d)}` : null,
    `Admin: ${config.appUrl}/admin/deals/${d.id}`,
  ].filter(Boolean).join("\n");
}

/** Creates or updates the HubSpot contact and deal for one of our deals. Safe to call any number of times. */
export async function syncDealToHubSpot(dealId: string): Promise<{ status: "synced" | "failed" | "skipped"; error?: string }> {
  const d = await loadDeal(dealId);
  if (!d) return { status: "failed", error: "Deal not found" };
  if (!(await hubspotConnected())) {
    await db()`update deals set hubspot_sync_status = 'skipped', hubspot_error = 'HubSpot not configured' where id = ${dealId}`;
    return { status: "skipped" };
  }
  if (d.is_test) {
    // Test deals stay out of the CRM.
    await db()`update deals set hubspot_sync_status = 'skipped', hubspot_error = 'Test deal: not sent to HubSpot' where id = ${dealId}`;
    return { status: "skipped" };
  }
  try {
    const contactId = await upsertContact(
      { email: d.email, firstName: d.first_name, lastName: d.last_name, phone: d.phone, role: "Client" },
      d.hubspot_contact_id,
    );
    if (contactId !== d.hubspot_contact_id) {
      await db()`update clients set hubspot_contact_id = ${contactId} where id = ${d.client_id}`;
    }
    const hubspotDealId = await upsertDeal(
      { requestId: d.id, name: hubspotDealName(d), stage: d.stage as StageKey, description: hubspotDescription(d) },
      d.hubspot_deal_id,
    );
    await associateDealWithContact(hubspotDealId, contactId);
    // Vendors asked to quote, and the referral partner, show on the deal too (once they are in HubSpot).
    const vendors = await db()`select distinct s.hubspot_company_id, s.hubspot_contact_id from supplier_invites i
      join suppliers s on s.id = i.supplier_id where i.deal_id = ${dealId} and not s.is_test and s.hubspot_company_id is not null`;
    for (const v of vendors) {
      await associate("deals", hubspotDealId, "companies", v.hubspot_company_id);
      if (v.hubspot_contact_id) await associate("deals", hubspotDealId, "contacts", v.hubspot_contact_id);
    }
    if (d.partner_id) {
      const [p] = await db()`select hubspot_contact_id from partners where id = ${d.partner_id}`;
      if (p?.hubspot_contact_id) await associate("deals", hubspotDealId, "contacts", p.hubspot_contact_id);
    }
    await db()`update deals set hubspot_deal_id = ${hubspotDealId}, hubspot_sync_status = 'synced',
               hubspot_synced_at = now(), hubspot_error = null where id = ${dealId}`;
    await logEvent(dealId, "hubspot_synced", { contactId, dealId: hubspotDealId });
    return { status: "synced" };
  } catch (e) {
    const msg = (e as Error).message.slice(0, 500);
    await db()`update deals set hubspot_sync_status = 'failed', hubspot_error = ${msg} where id = ${dealId}`;
    await logEvent(dealId, "hubspot_failed", { error: msg });
    return { status: "failed", error: msg };
  }
}

export async function setDealStage(dealId: string, stage: StageKey, outcome?: "won" | "lost" | null) {
  const [d] = await db()`update deals set stage = ${stage}, closed_outcome = ${stage === "closed" ? outcome ?? null : null}
                         where id = ${dealId} returning hubspot_deal_id`;
  if (!d) throw new Error("Deal not found");
  await logEvent(dealId, "stage_changed", { stage: stageLabel(stage), outcome: outcome ?? null });
  if (!(await hubspotConnected())) return;
  try {
    if (d.hubspot_deal_id) await updateDealStage(d.hubspot_deal_id, stage);
    else await syncDealToHubSpot(dealId);
  } catch (e) {
    const msg = (e as Error).message.slice(0, 500);
    await db()`update deals set hubspot_sync_status = 'failed', hubspot_error = ${msg} where id = ${dealId}`;
  }
}
