// HubSpot sync. Duplicate protection works in three layers:
//  1. Contacts are keyed by email. We look the contact up by email first and
//     create only if HubSpot has none; a "contact already exists" conflict
//     falls back to updating the existing one.
//  2. Each deal carries our own request id in a unique HubSpot property
//     (cst_request_id). HubSpot itself rejects a second deal with the same
//     value, so retries and double submissions can never create two deals.
//  3. Once synced, the HubSpot ids are stored on our rows and every later
//     sync is an update of that exact record.
import { config } from "./config";
import { db } from "./db";
import { STAGES, type StageKey } from "./stages";

export const REQUEST_ID_PROPERTY = "cst_request_id";

export class HubSpotError extends Error {
  constructor(message: string, public status: number, public body?: unknown) {
    super(message);
  }
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// The key comes from the HUBSPOT_PRIVATE_APP_TOKEN setting, or from the one
// pasted on the dashboard's Settings page (kept in app_settings).
let saved: { token: string | null; at: number } | null = null;

export async function hubspotToken(): Promise<string | null> {
  if (config.hubspot.token) return config.hubspot.token;
  if (saved && Date.now() - saved.at < 60_000) return saved.token;
  try {
    const [row] = await db()`select value from app_settings where key = 'hubspot_token'`;
    saved = { token: (row?.value as any)?.token ?? null, at: Date.now() };
  } catch {
    saved = { token: null, at: Date.now() };
  }
  return saved.token;
}

export const hubspotConnected = async () => !!(await hubspotToken());

/** Checks a key against HubSpot and saves it. Returns an error message, or null when it works. */
export async function saveHubSpotToken(token: string): Promise<string | null> {
  const t = token.trim();
  if (!t) {
    await db()`delete from app_settings where key in ('hubspot_token', 'hubspot_pipeline')`;
    saved = null;
    return null;
  }
  try {
    const res = await fetch(config.hubspot.baseUrl + "/crm/v3/objects/contacts?limit=1", {
      headers: { Authorization: `Bearer ${t}` }, signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 401) return "HubSpot did not accept that key. Copy it again (use the Copy button in HubSpot) and paste it here.";
    if (res.status === 403) return "That key is missing permissions. In HubSpot, open the app's Scopes and tick every box in the list, then copy the key again.";
    if (!res.ok) return `HubSpot answered ${res.status}. Try again in a minute.`;
  } catch (e) {
    return `Could not reach HubSpot: ${(e as Error).message}`;
  }
  await db()`insert into app_settings (key, value) values ('hubspot_token', ${db().json({ token: t })})
             on conflict (key) do update set value = excluded.value, updated_at = now()`;
  saved = { token: t, at: Date.now() };
  return null;
}

async function hs<T = any>(method: string, path: string, body?: unknown, attempt = 0): Promise<T> {
  const token = await hubspotToken();
  if (!token) throw new HubSpotError("HubSpot is not configured", 0);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 10_000);
  let res: Response;
  try {
    res = await fetch(config.hubspot.baseUrl + path, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctl.signal,
    });
  } catch (e) {
    if (attempt < 2) { await sleep(500 * 2 ** attempt); return hs(method, path, body, attempt + 1); }
    throw new HubSpotError(`HubSpot request failed: ${(e as Error).message}`, 0);
  } finally {
    clearTimeout(timer);
  }
  if ((res.status === 429 || res.status >= 500) && attempt < 3) {
    const wait = Number(res.headers.get("retry-after")) * 1000 || 700 * 2 ** attempt;
    await sleep(wait);
    return hs(method, path, body, attempt + 1);
  }
  const text = await res.text();
  const json = text ? safeJson(text) : undefined;
  if (!res.ok) {
    const msg = (json as any)?.message ?? text ?? res.statusText;
    throw new HubSpotError(`HubSpot ${method} ${path.split("?")[0]} failed (${res.status}): ${msg}`, res.status, json);
  }
  return json as T;
}
const safeJson = (t: string) => { try { return JSON.parse(t); } catch { return t; } };

// ---------- One-time setup: pipeline + unique request-id property ----------

type PipelineCache = { pipelineId: string; stages: Record<StageKey, string>; noRequestId?: boolean; noRole?: boolean };

async function ensureProperty(objectType: "deals" | "contacts" | "companies", def: Record<string, unknown> & { name: string }) {
  try {
    await hs("GET", `/crm/v3/properties/${objectType}/${def.name}`);
    return "exists" as const;
  } catch (e) {
    if (!(e instanceof HubSpotError) || e.status !== 404) throw e;
  }
  try {
    await hs("POST", `/crm/v3/properties/${objectType}`, def);
  } catch (e) {
    // The key may lack the "schemas" permission: then we simply work without this field.
    if (e instanceof HubSpotError && e.status === 403) return "missing" as const;
    if (!(e instanceof HubSpotError) || e.status !== 409) throw e; // made a moment ago by another run
    return "exists" as const;
  }
  return "created" as const;
}

export function ensureRequestIdProperty() {
  return ensureProperty("deals", {
    name: REQUEST_ID_PROPERTY,
    label: "Cost Seg Trust request ID",
    description: "Set by the Cost Seg Trust website. Unique per quote request; prevents duplicate deals.",
    groupName: "dealinformation",
    type: "string",
    fieldType: "text",
    hasUniqueValue: true,
  });
}

export const ROLE_PROPERTY = "cst_role";
export const ROLES = ["Client", "Vendor", "Referral partner", "Website contact"] as const;
export type Role = (typeof ROLES)[number];

/** "Cost Seg Trust role" on contacts, so clients, vendors and partners can be filtered apart in HubSpot. */
export function ensureRoleProperty() {
  return ensureProperty("contacts", {
    name: ROLE_PROPERTY,
    label: "Cost Seg Trust role",
    description: "Set by the Cost Seg Trust website: Client, Vendor, Referral partner or Website contact.",
    groupName: "contactinformation",
    type: "enumeration",
    fieldType: "select",
    options: ROLES.map((r, i) => ({ label: r, value: r, displayOrder: i })),
  });
}

export async function ensurePipeline(missing: { noRequestId?: boolean; noRole?: boolean } = {}): Promise<PipelineCache> {
  const list = await hs<{ results: { id: string; label: string; stages: { id: string; label: string }[] }[] }>(
    "GET", "/crm/v3/pipelines/deals",
  );
  let pipeline = list.results.find(p => p.label.trim().toLowerCase() === config.hubspot.pipelineLabel.toLowerCase());
  if (!pipeline) {
    try {
      pipeline = await hs("POST", "/crm/v3/pipelines/deals", {
        label: config.hubspot.pipelineLabel,
        displayOrder: 99,
        stages: STAGES.map((s, i) => ({
          label: s.label,
          displayOrder: i,
          metadata: { probability: s.probability, ...("closed" in s ? { isClosed: "true" } : {}) },
        })),
      });
    } catch (e) {
      // HubSpot's free plan allows one deal pipeline. Then our stages are
      // added to that pipeline instead (stages already there are left alone).
      if (!(e instanceof HubSpotError) || ![400, 402, 403].includes(e.status) || !list.results.length) throw e;
      pipeline = list.results[0];
    }
  }
  const p = pipeline!;
  const stages = {} as Record<StageKey, string>;
  for (const [i, s] of STAGES.entries()) {
    let found = p.stages.find(x => x.label.trim().toLowerCase() === s.label.toLowerCase());
    if (!found) {
      try {
        found = await hs("POST", `/crm/v3/pipelines/deals/${p.id}/stages`, {
          label: s.label,
          displayOrder: i,
          metadata: { probability: s.probability, ...("closed" in s ? { isClosed: "true" } : {}) },
        });
      } catch (e) {
        // No permission to add stages: use the pipeline's own stage in the same position.
        if (!(e instanceof HubSpotError) || e.status !== 403 || !p.stages.length) throw e;
        found = p.stages[Math.min(i, p.stages.length - 1)];
      }
    }
    stages[s.key] = found!.id;
  }
  const cache: PipelineCache = { pipelineId: p.id, stages, ...missing };
  await db()`insert into app_settings (key, value) values ('hubspot_pipeline', ${db().json(cache)})
             on conflict (key) do update set value = excluded.value, updated_at = now()`;
  return cache;
}

async function pipelineIds(): Promise<PipelineCache> {
  const [row] = await db()`select value from app_settings where key = 'hubspot_pipeline'`;
  if (row) return row.value as PipelineCache;
  return (await setupHubSpot()).pipeline;
}

export async function setupHubSpot() {
  const property = await ensureRequestIdProperty();
  const role = await ensureRoleProperty();
  const pipeline = await ensurePipeline({ noRequestId: property === "missing", noRole: role === "missing" });
  return { property, pipeline };
}

// ---------- Contacts ----------

export type ContactInput = {
  email: string; firstName: string; lastName: string; phone?: string | null;
  company?: string | null;
  /** Set on every sync. */
  role?: Role;
  /** Set only when the contact is new to HubSpot (a website message never relabels a client). */
  roleIfNew?: Role;
};

export async function upsertContact(c: ContactInput, knownId?: string | null): Promise<string> {
  const properties: Record<string, string> = { email: c.email, firstname: c.firstName, lastname: c.lastName };
  if (c.phone) properties.phone = c.phone;
  if (c.company) properties.company = c.company;
  const { noRole } = await pipelineIds();
  if (c.role && !noRole) properties[ROLE_PROPERTY] = c.role;

  if (knownId) {
    try {
      await hs("PATCH", `/crm/v3/objects/contacts/${knownId}`, { properties });
      return knownId;
    } catch (e) {
      // Contact was deleted or merged in HubSpot: fall through to lookup by email.
      if (!(e instanceof HubSpotError) || e.status !== 404) throw e;
    }
  }
  const existing = await findContactByEmail(c.email);
  if (existing) {
    await hs("PATCH", `/crm/v3/objects/contacts/${existing}`, { properties });
    return existing;
  }
  try {
    const created = await hs<{ id: string }>("POST", "/crm/v3/objects/contacts", {
      properties: c.roleIfNew && !c.role && !noRole ? { ...properties, [ROLE_PROPERTY]: c.roleIfNew } : properties,
    });
    return created.id;
  } catch (e) {
    // Created by someone else a moment ago: HubSpot answers 409 and names the id.
    if (e instanceof HubSpotError && e.status === 409) {
      const id = existingIdFromConflict(e) ?? (await findContactByEmail(c.email));
      if (id) {
        await hs("PATCH", `/crm/v3/objects/contacts/${id}`, { properties });
        return id;
      }
    }
    throw e;
  }
}

async function findContactByEmail(email: string): Promise<string | null> {
  try {
    const r = await hs<{ id: string }>("GET", `/crm/v3/objects/contacts/${encodeURIComponent(email)}?idProperty=email`);
    return r.id;
  } catch (e) {
    if (e instanceof HubSpotError && e.status === 404) return null;
    throw e;
  }
}

function existingIdFromConflict(e: HubSpotError): string | null {
  const m = String((e.body as any)?.message ?? "").match(/Existing ID:\s*(\d+)/i);
  return m ? m[1] : null;
}

// ---------- Deals ----------

export type DealInput = {
  requestId: string;
  name: string;
  stage: StageKey;
  description: string;
};

export async function upsertDeal(d: DealInput, knownId?: string | null): Promise<string> {
  const { pipelineId, stages, noRequestId } = await pipelineIds();
  const properties: Record<string, string> = {
    dealname: d.name,
    pipeline: pipelineId,
    dealstage: stages[d.stage],
    description: d.description,
  };
  if (!noRequestId) properties[REQUEST_ID_PROPERTY] = d.requestId;

  if (knownId) {
    try {
      await hs("PATCH", `/crm/v3/objects/deals/${knownId}`, { properties });
      return knownId;
    } catch (e) {
      if (!(e instanceof HubSpotError) || e.status !== 404) throw e;
    }
  }
  const existing = noRequestId ? null : await findDealByRequestId(d.requestId);
  if (existing) {
    await hs("PATCH", `/crm/v3/objects/deals/${existing}`, { properties });
    return existing;
  }
  try {
    const created = await hs<{ id: string }>("POST", "/crm/v3/objects/deals", { properties });
    return created.id;
  } catch (e) {
    // The unique request-id property already exists on a deal: use that deal.
    if (!noRequestId && e instanceof HubSpotError && (e.status === 409 || e.status === 400)) {
      const id = await findDealByRequestId(d.requestId);
      if (id) {
        await hs("PATCH", `/crm/v3/objects/deals/${id}`, { properties });
        return id;
      }
    }
    throw e;
  }
}

async function findDealByRequestId(requestId: string): Promise<string | null> {
  try {
    const r = await hs<{ id: string }>(
      "GET", `/crm/v3/objects/deals/${encodeURIComponent(requestId)}?idProperty=${REQUEST_ID_PROPERTY}`,
    );
    return r.id;
  } catch (e) {
    if (e instanceof HubSpotError && e.status === 404) return null;
    throw e;
  }
}

export async function updateDealStage(hubspotDealId: string, stage: StageKey) {
  const { stages } = await pipelineIds();
  await hs("PATCH", `/crm/v3/objects/deals/${hubspotDealId}`, { properties: { dealstage: stages[stage] } });
}

export async function associateDealWithContact(dealId: string, contactId: string) {
  await associate("deals", dealId, "contacts", contactId);
}

type ObjectType = "deals" | "contacts" | "companies";

/** Default association; HubSpot treats a repeat call as a no-op. */
export async function associate(from: ObjectType, fromId: string, to: ObjectType, toId: string) {
  await hs("PUT", `/crm/v4/objects/${from}/${fromId}/associations/default/${to}/${toId}`);
}

// ---------- Companies (vendors) ----------

export type CompanyInput = { name: string; domain?: string | null; phone?: string | null; description?: string | null; type?: "VENDOR" | "PARTNER" };

const FREE_MAIL = /^(gmail|googlemail|yahoo|ymail|hotmail|outlook|live|msn|aol|icloud|me|mac|proton|protonmail|gmx|comcast|att|verizon)\./i;

/** The company website domain from an email address, or null for free mail (gmail.com and the like). */
export function domainFromEmail(email: string): string | null {
  const d = email.split("@")[1]?.trim().toLowerCase();
  return d && !FREE_MAIL.test(d) ? d : null;
}

/**
 * Creates or updates a company. HubSpot itself often makes a company from a
 * contact's email domain, so a company with the same domain is reused
 * instead of making a second one.
 */
export async function upsertCompany(c: CompanyInput, knownId?: string | null): Promise<string> {
  const properties: Record<string, string> = { name: c.name };
  if (c.domain) properties.domain = c.domain;
  if (c.phone) properties.phone = c.phone;
  if (c.description) properties.description = c.description.slice(0, 2000);
  if (c.type) properties.type = c.type;
  if (knownId) {
    try {
      await hs("PATCH", `/crm/v3/objects/companies/${knownId}`, { properties });
      return knownId;
    } catch (e) {
      if (!(e instanceof HubSpotError) || e.status !== 404) throw e;
    }
  }
  if (c.domain) {
    const found = await hs<{ results: { id: string }[] }>("POST", "/crm/v3/objects/companies/search", {
      filterGroups: [{ filters: [{ propertyName: "domain", operator: "EQ", value: c.domain }] }],
      properties: ["name", "domain"], limit: 1,
    });
    if (found.results[0]) {
      await hs("PATCH", `/crm/v3/objects/companies/${found.results[0].id}`, { properties });
      return found.results[0].id;
    }
  }
  const created = await hs<{ id: string }>("POST", "/crm/v3/objects/companies", { properties });
  return created.id;
}

// ---------- Emails and notes (correspondence) ----------

// HubSpot's built-in association type ids.
const ASSOC = {
  emails: { contacts: 198, companies: 186, deals: 210 },
  notes: { contacts: 202, companies: 190, deals: 214 },
} as const;

type Links = { contacts?: string[]; companies?: string[]; deals?: string[] };

const assocList = (kind: keyof typeof ASSOC, links: Links) =>
  (Object.keys(ASSOC[kind]) as (keyof Links)[]).flatMap(t =>
    [...new Set(links[t] ?? [])].map(id => ({
      to: { id }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: ASSOC[kind][t] }],
    })));

export type EmailLog = {
  at: Date; subject: string; text: string; from: string; to: string[]; status: "SENT" | "FAILED";
};

/** Logs an email the site sent on the timeline of its contacts, companies and deal. */
export async function logEmail(e: EmailLog, links: Links): Promise<string> {
  const created = await hs<{ id: string }>("POST", "/crm/v3/objects/emails", {
    properties: {
      hs_timestamp: e.at.toISOString(),
      hs_email_direction: "EMAIL",
      hs_email_status: e.status,
      hs_email_subject: e.subject.slice(0, 500),
      hs_email_text: e.text.slice(0, 60000),
      hs_email_headers: JSON.stringify({ from: { email: e.from }, to: e.to.map(email => ({ email })) }),
    },
    associations: assocList("emails", links),
  });
  return created.id;
}

/** Adds a note to the timeline of its contacts, companies and deal. */
export async function addNote(at: Date, html: string, links: Links): Promise<string> {
  const created = await hs<{ id: string }>("POST", "/crm/v3/objects/notes", {
    properties: { hs_timestamp: at.toISOString(), hs_note_body: html.slice(0, 60000) },
    associations: assocList("notes", links),
  });
  return created.id;
}
