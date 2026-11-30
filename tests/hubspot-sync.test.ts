// Full HubSpot sync: vendors, partners, clients, deals, website messages,
// supplier quotes and emails. Real Postgres, fake HubSpot and email (nothing
// leaves this machine; the "vendors" below are example.com addresses).
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createFakeServices } from "./fake-services";
import { CONTACT_TOPICS } from "../lib/contact-topics";

vi.mock("next/server", async orig => ({ ...(await orig<typeof import("next/server")>()), after: () => {} }));

const fake = createFakeServices();
let sql: any;
let quoteRoute: typeof import("../app/api/quote-requests/route");
let supplierRoute: typeof import("../app/api/supplier-quotes/[token]/route");
let sync: typeof import("../lib/hubspot-sync");
let hubspot: typeof import("../lib/hubspot");
let contact: typeof import("../lib/contact");
let config: typeof import("../lib/config")["config"];

beforeAll(async () => {
  const base = await fake.listen();
  Object.assign(process.env, {
    HUBSPOT_PRIVATE_APP_TOKEN: "test-hubspot-token", HUBSPOT_API_URL: base,
    RESEND_API_KEY: "test-resend", RESEND_API_URL: base,
    APP_URL: "https://costsegtrust.test",
  });
  quoteRoute = await import("../app/api/quote-requests/route");
  supplierRoute = await import("../app/api/supplier-quotes/[token]/route");
  sql = (await import("../lib/db")).db();
  sync = await import("../lib/hubspot-sync");
  hubspot = await import("../lib/hubspot");
  contact = await import("../lib/contact");
  config = (await import("../lib/config")).config;
});

afterAll(async () => {
  // Leave the seeded test suppliers the way other test files expect them.
  await sql`truncate supplier_quotes, supplier_invites, suppliers restart identity cascade`;
  await sql.unsafe(readFileSync("db/seed/test_suppliers.sql", "utf8"));
  await fake.close();
  await sql.end();
});

beforeEach(async () => {
  fake.reset();
  config.hubspot.token = "test-hubspot-token";
  await sql`truncate deal_events, notifications, pdf_reports, comparisons, supplier_quotes, supplier_invites, suppliers, deals, clients, partners, contact_messages, app_settings restart identity cascade`;
  await sql`alter sequence deal_number_seq restart with 1001`;
  await sql`insert into suppliers (company_name, contact_name, email, phone, is_test) values
    ('Alpha Cost Seg', 'Amy Alpha', 'amy@alpha-costseg.example', '555-0101', false),
    ('Beta Engineering', null, 'quotes@beta-eng.example', null, false),
    ('Test Supplier T', 'Tess', 'akivacohen336+supplier-t@gmail.com', null, true)`;
  await sql`insert into partners (name, company, email, code) values ('Paula Partner', 'Partner CPAs', 'paula@partnercpas.example', 'paula')`;
});

async function newDeal(over: Record<string, unknown> = {}) {
  const res = await quoteRoute.POST(new Request("http://localhost/api/quote-requests", {
    method: "POST", headers: { "Content-Type": "application/json", cookie: "cst_ref=paula" },
    body: JSON.stringify({
      requestKey: randomUUID(), fullName: "Dana Client", email: "dana.client@example.com", phone: "(614) 555-0142",
      propertyAddress: "118 Maple Row, Columbus, OH", propertyType: "Multifamily", purchasePrice: "2,400,000",
      placedInService: "2026-03-15", landValue: "20%", renovationSpend: "180000", hasCpa: "yes", consent: true, website: "",
      ...over,
    }),
  }));
  expect(res.status).toBe(200);
  const [d] = await sql`select id from deals order by number desc limit 1`;
  return d.id as string;
}

const role = (email: string) => fake.state.contacts.find(c => c.properties.email === email)?.properties.cst_role;
const linked = (from: string, fromId: string, to: string, toId: string) =>
  fake.state.links.some(l => l.from === from && l.fromId === fromId && l.to === to && l.toId === toId);

describe("HubSpot full sync", () => {
  it("sends vendors, partners, clients, deals and the emails to them, and never the test supplier", async () => {
    const dealId = await newDeal();
    const r = await sync.syncAllToHubSpot();
    expect(r).toMatchObject({ ok: true, vendors: 2, partners: 1, failed: 0 });

    // Vendors: a Vendor company each, with their contact person linked.
    expect(fake.state.companies.filter(c => c.properties.type === "VENDOR").map(c => c.properties.name).sort())
      .toEqual(["Alpha Cost Seg", "Beta Engineering"]);
    expect(role("amy@alpha-costseg.example")).toBe("Vendor");
    expect(role("quotes@beta-eng.example")).toBe("Vendor");
    expect(role("akivacohen336+supplier-t@gmail.com")).toBeUndefined();
    const [alpha] = await sql`select * from suppliers where company_name = 'Alpha Cost Seg'`;
    expect(linked("contacts", alpha.hubspot_contact_id, "companies", alpha.hubspot_company_id)).toBe(true);

    // Partner and client.
    expect(role("paula@partnercpas.example")).toBe("Referral partner");
    expect(role("dana.client@example.com")).toBe("Client");

    // The deal shows its client, its partner and both vendors asked to quote.
    const [d] = await sql`select hubspot_deal_id from deals where id = ${dealId}`;
    expect(fake.state.deals).toHaveLength(1);
    expect(linked("deals", d.hubspot_deal_id, "companies", alpha.hubspot_company_id)).toBe(true);
    const [p] = await sql`select hubspot_contact_id from partners`;
    expect(fake.state.associations.some(a => a.dealId === d.hubspot_deal_id && a.contactId === p.hubspot_contact_id)).toBe(true);

    // Correspondence: the two quote requests, on the deal and the vendor, with the private link removed.
    const emails = fake.state.engagements.filter(e => e.kind === "emails");
    expect(emails).toHaveLength(2);
    for (const e of emails) {
      expect(e.properties.hs_email_text).not.toMatch(/\/q\/[A-Za-z0-9_-]{10,}/);
      expect(e.properties.hs_email_text).toContain("[private link]");
      expect(e.associations.map((a: any) => a.to.id)).toContain(d.hubspot_deal_id);
      // Vendors only ever saw the property, never the client.
      expect(e.properties.hs_email_text).not.toContain("dana.client@example.com");
    }
    // The owner alert is internal, not correspondence.
    const [skipped] = await sql`select count(*)::int as n from notifications where purpose like 'owner_%' and hubspot_email_id is not null`;
    expect(skipped.n).toBe(0);
  });

  it("running it again sends nothing twice", async () => {
    await newDeal();
    await sync.syncAllToHubSpot();
    const counts = () => [fake.state.contacts.length, fake.state.companies.length, fake.state.deals.length, fake.state.engagements.length];
    const before = counts();
    const again = await sync.syncAllToHubSpot();
    expect(again).toMatchObject({ ok: true, vendors: 0, partners: 0, deals: 0, emails: 0, quotes: 0, messages: 0 });
    expect(counts()).toEqual(before);
  });

  it("keeps test deals out of HubSpot", async () => {
    const lead = await import("../app/api/website-lead/route");
    const res = await lead.POST(new Request("https://cost-seg-trust.vercel.app/api/website-lead", {
      method: "POST", headers: { "Content-Type": "application/json", Origin: "https://costsegtrust.com" },
      body: JSON.stringify({ name: "Test Person", email: "test.person@example.com", propertyAddress: "1 Main St, Austin, TX", purchasePrice: "1000000" }),
    }));
    expect(res.status).toBe(200);
    expect((await sql`select is_test from deals`)[0].is_test).toBe(true);
    await sync.syncAllToHubSpot();
    expect(fake.state.deals).toHaveLength(0);
    expect(role("test.person@example.com")).toBeUndefined();
  });

  it("adds a supplier's quote as a note on the deal and the vendor", async () => {
    const dealId = await newDeal();
    await sync.syncAllToHubSpot();
    const invite = fake.state.emails.find(e => e.to[0] === "amy@alpha-costseg.example");
    const token = String(invite.text).match(/\/q\/([A-Za-z0-9_-]+)/)![1];
    const f = new FormData();
    f.set("fee", "4900"); f.set("turnaroundDays", "21");
    const res = await supplierRoute.POST(new Request(`http://localhost/api/supplier-quotes/${token}`, { method: "POST", body: f }), { params: Promise.resolve({ token }) });
    expect(res.status).toBe(200);
    const r = await sync.syncAllToHubSpot();
    expect(r.quotes).toBe(1);
    const note = fake.state.engagements.find(e => e.kind === "notes")!;
    expect(note.properties.hs_note_body).toContain("Quote received from Alpha Cost Seg");
    expect(note.properties.hs_note_body).toContain("$4,900");
    const [d] = await sql`select hubspot_deal_id from deals where id = ${dealId}`;
    expect(note.associations.map((a: any) => a.to.id)).toContain(d.hubspot_deal_id);
  });

  it("adds website messages as a contact with the message as a note, without relabeling a client", async () => {
    await newDeal();
    await sync.syncAllToHubSpot();
    await contact.saveContactMessage({ fullName: "Walt Visitor", email: "walt@visitor.example", topic: CONTACT_TOPIC(), message: "Do you cover hotels in Ohio?" });
    await contact.saveContactMessage({ fullName: "Dana Client", email: "dana.client@example.com", topic: CONTACT_TOPIC(), message: "Any update on my quotes?" });
    const r = await sync.syncAllToHubSpot();
    expect(r.messages).toBe(2);
    expect(role("walt@visitor.example")).toBe("Website contact");
    expect(role("dana.client@example.com")).toBe("Client");
    expect(fake.state.engagements.filter(e => e.kind === "notes").map(n => n.properties.hs_note_body).join(" ")).toContain("hotels in Ohio");
  });

  it("reuses a company HubSpot already made from the vendor's email domain", async () => {
    fake.state.companies.push({ id: "77", properties: { name: "alpha-costseg.example", domain: "alpha-costseg.example" } });
    await sync.syncAllToHubSpot();
    expect(fake.state.companies.filter(c => c.properties.domain === "alpha-costseg.example")).toHaveLength(1);
    const [alpha] = await sql`select hubspot_company_id from suppliers where company_name = 'Alpha Cost Seg'`;
    expect(alpha.hubspot_company_id).toBe("77");
  });

  it("does nothing until HubSpot is connected, and a pasted key connects it", async () => {
    config.hubspot.token = undefined;
    expect(await sync.syncAllToHubSpot()).toMatchObject({ ok: false, error: "HubSpot is not connected yet." });
    expect(await hubspot.saveHubSpotToken("wrong-key")).toMatch(/did not accept/);
    expect(await hubspot.saveHubSpotToken("test-hubspot-token")).toBeNull();
    expect(await sync.syncAllToHubSpot()).toMatchObject({ ok: true, vendors: 2 });
    expect(await hubspot.saveHubSpotToken("")).toBeNull(); // disconnect
    expect(await hubspot.hubspotConnected()).toBe(false);
  });

  it("still works when the key lacks permission to add fields (no role field, no duplicates)", async () => {
    fake.state.denySchemas = true;
    await newDeal();
    const r = await sync.syncAllToHubSpot();
    expect(r).toMatchObject({ ok: true, vendors: 2, failed: 0 });
    expect(fake.state.properties).toHaveLength(0);
    expect(fake.state.deals).toHaveLength(1);
    expect(role("dana.client@example.com")).toBeUndefined();
    await sql`update deals set stage = 'waiting_on_quotes'`;
    await sync.syncAllToHubSpot();
    expect(fake.state.deals).toHaveLength(1);
  });

  it("only one sync runs at a time", async () => {
    const [a, b] = await Promise.all([sync.syncAllToHubSpot(), sync.syncAllToHubSpot()]);
    expect([a.error, b.error].filter(Boolean)).toEqual(["A sync is already running. Try again in a minute."]);
    expect(fake.state.companies.filter(c => c.properties.type === "VENDOR")).toHaveLength(2);
  });
});

const CONTACT_TOPIC = () => CONTACT_TOPICS[0];
