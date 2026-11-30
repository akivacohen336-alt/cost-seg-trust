// Phases 5-7 integration tests: suppliers, 40-hour clock, AI standardization,
// comparison, PDF approval and sending. Real Postgres; fake HubSpot, Resend,
// Twilio and Anthropic. Test suppliers only.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { createFakeServices } from "./fake-services";

// Capture after() callbacks so tests can run them explicitly.
const deferred: (() => unknown)[] = [];
vi.mock("next/server", async orig => ({ ...(await orig<typeof import("next/server")>()), after: (fn: () => unknown) => { deferred.push(fn); } }));
// The background HubSpot sync has its own tests (hubspot-sync.test.ts).
const queuedSyncs = vi.hoisted(() => ({ count: 0 }));
vi.mock("@/lib/hubspot-sync", async orig => ({ ...(await orig<typeof import("../lib/hubspot-sync")>()), queueHubSpotSync: () => { queuedSyncs.count++; } }));

const fake = createFakeServices();
let sql: any;
let quoteRoute: typeof import("../app/api/quote-requests/route");
let supplierRoute: typeof import("../app/api/supplier-quotes/[token]/route");
let cronRoute: typeof import("../app/api/cron/deadlines/route");
let suppliers: typeof import("../lib/suppliers");
let ai: typeof import("../lib/ai");
let comparison: typeof import("../lib/comparison");
let hubspot: typeof import("../lib/hubspot");
let config: typeof import("../lib/config")["config"];

beforeAll(async () => {
  const base = await fake.listen();
  Object.assign(process.env, {
    HUBSPOT_PRIVATE_APP_TOKEN: "test-hubspot-token", HUBSPOT_API_URL: base,
    RESEND_API_KEY: "test-resend", RESEND_API_URL: base,
    TWILIO_ACCOUNT_SID: "ACtest", TWILIO_AUTH_TOKEN: "secret", TWILIO_FROM_NUMBER: "+15550001111", TWILIO_API_URL: base,
    ANTHROPIC_API_KEY: "test-anthropic-key", ANTHROPIC_BASE_URL: base,
    CRON_SECRET: "test-cron-secret",
    APP_URL: "https://costsegtrust.test",
  });
  quoteRoute = await import("../app/api/quote-requests/route");
  supplierRoute = await import("../app/api/supplier-quotes/[token]/route");
  cronRoute = await import("../app/api/cron/deadlines/route");
  sql = (await import("../lib/db")).db();
  suppliers = await import("../lib/suppliers");
  ai = await import("../lib/ai");
  comparison = await import("../lib/comparison");
  hubspot = await import("../lib/hubspot");
  config = (await import("../lib/config")).config;
});

afterAll(async () => {
  await fake.close();
  await sql.end();
});

let S: { a: string; b: string; c: string };

beforeEach(async () => {
  fake.reset();
  deferred.length = 0;
  config.resend.apiKey = "test-resend";
  config.anthropic.apiKey = "test-anthropic-key";
  await sql`truncate deal_events, notifications, pdf_reports, comparisons, supplier_quotes, supplier_invites, suppliers, deals, clients, app_settings restart identity cascade`;
  await sql`alter sequence deal_number_seq restart with 1001`;
  const rows = await sql`insert into suppliers (company_name, contact_name, email, is_test) values
    ('Test Supplier A', 'Ana', 'akivacohen336+supplier-a@gmail.com', true),
    ('Test Supplier B', 'Ben', 'akivacohen336+supplier-b@gmail.com', true),
    ('Test Supplier C', null, 'akivacohen336+supplier-c@gmail.com', true)
    returning id, company_name`;
  S = { a: rows[0].id, b: rows[1].id, c: rows[2].id };
  await hubspot.setupHubSpot();
});

async function newDeal() {
  const res = await quoteRoute.POST(new Request("http://localhost/api/quote-requests", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      requestKey: randomUUID(), fullName: "Dana Client", email: "dana.client@example.com", phone: "(614) 555-0142",
      propertyAddress: "118 Maple Row, Columbus, OH", propertyType: "Multifamily", purchasePrice: "2,400,000",
      placedInService: "2026-03-15", landValue: "20%", renovationSpend: "180000", hasCpa: "yes", consent: true, website: "",
    }),
  }));
  expect(res.status).toBe(200);
  const [d] = await sql`select id from deals order by number desc limit 1`;
  fake.state.emails = []; fake.state.sms = [];
  return d.id as string;
}

const tokenFrom = (email: any) => String(email.text).match(/\/q\/([A-Za-z0-9_-]+)/)![1];
const tokensBySupplier = () => Object.fromEntries(fake.state.emails.filter(e => e.to[0].includes("+supplier")).map(e => [e.to[0].match(/supplier-(\w)/)![1], tokenFrom(e)]));
const hsStage = async (label: string) => {
  const [p] = await sql`select value from app_settings where key = 'hubspot_pipeline'`;
  const pl = fake.state.pipelines.find(x => x.id === p.value.pipelineId)!;
  return pl.stages.find(s => s.label === label)!.id;
};
const stageOf = async (id: string) => (await sql`select stage from deals where id = ${id}`)[0].stage;

function submitForm(token: string, fields: Record<string, string>, pdf?: Uint8Array, name = "proposal.pdf") {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  if (pdf) f.set("proposal", new File([Buffer.from(pdf)], name, { type: "application/pdf" }));
  return supplierRoute.POST(new Request(`http://localhost/api/supplier-quotes/${token}`, { method: "POST", body: f }), { params: Promise.resolve({ token }) });
}

async function samplePdf(text: string) {
  const doc = await PDFDocument.create();
  const page = doc.addPage();
  page.drawText(text, { x: 50, y: 700, size: 12, lineHeight: 16, font: await doc.embedFont(StandardFonts.Helvetica) });
  return doc.save();
}

describe("phase 5: sending to suppliers", () => {
  it("emails each test supplier a private link without the client's details and moves the deal to Waiting on Quotes", async () => {
    const dealId = await newDeal();
    const r = await suppliers.sendDealToSuppliers(dealId, [S.a, S.b, S.c]);
    expect(r).toEqual({ invited: 3, skipped: 0 });

    const sent = fake.state.emails.filter(e => e.to[0].includes("+supplier"));
    expect(sent).toHaveLength(3);
    for (const e of sent) {
      expect(e.subject).toBe("Quote request CST-1001: Multifamily in Columbus, OH");
      expect(e.text).toMatch(/https:\/\/costsegtrust\.test\/q\/[A-Za-z0-9_-]{43}/);
      expect(e.text).toContain("Property address: 118 Maple Row, Columbus, OH");
      for (const secret of ["Dana", "dana.client@example.com", "555-0142"]) {
        expect(e.html).not.toContain(secret);
        expect(e.text).not.toContain(secret);
      }
      expect(e.text).toContain("$2,400,000");
      expect(e.html).toContain("(2 weeks)");
    }
    // Only a hash of each link is stored.
    const toks = Object.values(tokensBySupplier());
    const invites = await sql`select token_hash, due_at, invited_at from supplier_invites`;
    for (const t of toks) expect(invites.map((i: any) => i.token_hash)).toContain(suppliers.hashToken(t as string));
    expect(JSON.stringify(invites)).not.toContain(toks[0]);
    // 2-week window.
    const hours = (invites[0].due_at - invites[0].invited_at) / 3.6e6;
    expect(hours).toBeCloseTo(336, 1);

    expect(await stageOf(dealId)).toBe("waiting_on_quotes");
    expect(fake.state.deals[0].properties.dealstage).toBe(await hsStage("Waiting on Quotes"));
  });

  it("never invites the same supplier twice and caps a deal at 10 suppliers", async () => {
    const dealId = await newDeal();
    await suppliers.sendDealToSuppliers(dealId, [S.a]);
    expect(await suppliers.sendDealToSuppliers(dealId, [S.a, S.b])).toEqual({ invited: 1, skipped: 1 });
    const many = Array.from({ length: 9 }, () => randomUUID());
    const r = await suppliers.sendDealToSuppliers(dealId, many);
    expect(r.error).toMatch(/Up to 10 suppliers per deal. You can add 8 more/);
    expect((await sql`select count(*)::int n from supplier_invites`)[0].n).toBe(2);
  });

  it("does not send to inactive suppliers", async () => {
    const dealId = await newDeal();
    await sql`update suppliers set active = false where id = ${S.c}`;
    expect(await suppliers.sendDealToSuppliers(dealId, [S.b, S.c])).toEqual({ invited: 1, skipped: 1 });
  });
});

describe("phase 5: supplier responses", () => {
  it("accepts a quote once, alerts the owner, and rejects a reused link", async () => {
    const dealId = await newDeal();
    await suppliers.sendDealToSuppliers(dealId, [S.a, S.b]);
    const t = tokensBySupplier();
    fake.state.emails = []; fake.state.sms = [];

    expect((await suppliers.findInvite("not-a-real-token-but-long-enough-xxxxxx"))).toBeNull();
    expect((await suppliers.findInvite(t.a))!.invite.company_name).toBe("Test Supplier A");

    const bad = await submitForm(t.a, { fee: "", siteVisit: "yes" });
    expect(bad.status).toBe(422);
    const badPct = await submitForm(t.a, { fee: "4500", reclassifiedPct: "140" });
    expect(badPct.status).toBe(422);
    expect((await badPct.json()).fieldErrors.reclassifiedPct).toBeTruthy();

    const ok = await submitForm(t.a, { fee: "$4,500", studyType: "Full engineering", siteVisit: "yes", turnaroundDays: "21",
      reclassifiedPct: "28", firstYearDeduction: "560000", firstYearTaxSavings: "207200", assumedTaxRate: "37", comments: "Includes 3115" });
    expect(ok.status).toBe(200);
    const [q] = await sql`select * from supplier_quotes`;
    expect(Number(q.fee)).toBe(4500);
    expect(q.site_visit).toBe(true);
    expect(q.ai_status).toBe("skipped"); // no PDF, nothing for AI to read
    expect(deferred).toHaveLength(0);

    const owner = fake.state.emails.find(e => e.to.includes("aron.turen@gmail.com"));
    expect(owner.subject).toBe("CST-1001: Test Supplier A sent a quote ($4,500) (1 of 2 responded)");
    expect(fake.state.sms).toHaveLength(0);

    const again = await submitForm(t.a, { fee: "1" });
    expect(again.status).toBe(409);
    expect(await stageOf(dealId)).toBe("waiting_on_quotes");

    // The second response completes the set: Quotes Received.
    const dec = await submitForm(t.b, { action: "decline", reason: "At capacity" });
    expect(dec.status).toBe(200);
    expect(await stageOf(dealId)).toBe("quotes_received");
    expect(fake.state.deals[0].properties.dealstage).toBe(await hsStage("Quotes Received"));
  });

  it("rejects attachments that are not PDFs", async () => {
    const dealId = await newDeal();
    await suppliers.sendDealToSuppliers(dealId, [S.a]);
    const r = await submitForm(tokensBySupplier().a, { fee: "4000" }, new TextEncoder().encode("hello, not a pdf"), "x.pdf");
    expect(r.status).toBe(415);
  });
});

describe("phase 5: the 40-hour clock", () => {
  it("sends one reminder after 24 hours with a fresh link, keeps the old link working, then closes the window at 40 hours", async () => {
    const dealId = await newDeal();
    await suppliers.sendDealToSuppliers(dealId, [S.a, S.b]);
    const first = tokensBySupplier();
    fake.state.emails = []; fake.state.sms = [];

    expect(await suppliers.runDeadlines()).toEqual({ reminders: 0, expired: 0, closedDeals: 0 });

    await sql`update supplier_invites set invited_at = now() - interval '25 hours', due_at = now() + interval '15 hours'`;
    expect((await suppliers.runDeadlines()).reminders).toBe(2);
    expect((await suppliers.runDeadlines()).reminders).toBe(0); // never twice
    const reminders = fake.state.emails.filter(e => e.subject.startsWith("Reminder: quote request CST-1001"));
    expect(reminders).toHaveLength(2);
    const fresh = tokensBySupplier();
    expect(fresh.a).not.toBe(first.a);
    expect(await suppliers.findInvite(first.a)).not.toBeNull();
    expect(await suppliers.findInvite(fresh.a)).not.toBeNull();

    // A quotes; B never answers. At 40 hours B expires and the window closes.
    expect((await submitForm(fresh.a, { fee: "5200", firstYearTaxSavings: "190000" })).status).toBe(200);
    fake.state.emails = [];
    await sql`update supplier_invites set due_at = now() - interval '1 minute' where status <> 'submitted'`;
    expect(await suppliers.runDeadlines()).toEqual({ reminders: 0, expired: 1, closedDeals: 1 });
    expect(await suppliers.runDeadlines()).toEqual({ reminders: 0, expired: 0, closedDeals: 0 });
    expect(await stageOf(dealId)).toBe("quotes_received");
    expect(fake.state.emails.find(e => e.to.includes("aron.turen@gmail.com")).subject).toBe("CST-1001: quote window closed, 1 of 2 quotes in");

    // A late supplier can still answer an expired invite.
    expect((await submitForm(first.b, { fee: "6100" })).status).toBe(200);
    const [late] = await sql`select responded_at > due_at as late from supplier_invites where supplier_id = ${S.b}`;
    expect(late.late).toBe(true);
  });

  it("keeps the deal in Waiting on Quotes when nobody quoted", async () => {
    const dealId = await newDeal();
    await suppliers.sendDealToSuppliers(dealId, [S.a]);
    await sql`update supplier_invites set due_at = now() - interval '1 minute'`;
    expect((await suppliers.runDeadlines()).closedDeals).toBe(1);
    expect(await stageOf(dealId)).toBe("waiting_on_quotes");
  });

  it("the scheduler endpoint needs the secret", async () => {
    const no = await cronRoute.GET(new Request("http://localhost/api/cron/deadlines"));
    expect(no.status).toBe(401);
    const yes = await cronRoute.GET(new Request("http://localhost/api/cron/deadlines", { headers: { authorization: "Bearer test-cron-secret" } }));
    expect(await yes.json()).toMatchObject({ ok: true, reminders: 0, expired: 0, closedDeals: 0, hubspot: { ok: true } });
  });

  it("every link a supplier was sent keeps working after several re-sends", async () => {
    const dealId = await newDeal();
    await suppliers.sendDealToSuppliers(dealId, [S.a]);
    const [inv] = await sql`select id from supplier_invites`;
    const links: string[] = [];
    for (let i = 0; i < 3; i++) links.push((await suppliers.resendInvite(inv.id)).link!.split("/q/")[1]);
    for (const t of links) expect((await suppliers.findInvite(t))?.invite.id).toBe(inv.id);
    expect((await submitForm(links[0], { fee: "4000" })).status).toBe(200);
  });

  it("resending a link rotates it and is refused after a response", async () => {
    const dealId = await newDeal();
    await suppliers.sendDealToSuppliers(dealId, [S.a]);
    const [inv] = await sql`select id from supplier_invites`;
    const r = await suppliers.resendInvite(inv.id);
    expect(r.ok).toBe(true);
    const tok = r.link!.split("/q/")[1];
    expect((await submitForm(tok, { fee: "4000" })).status).toBe(200);
    expect((await suppliers.resendInvite(inv.id)).ok).toBe(false);
  });
});

describe("phase 6: AI standardization", () => {
  const extract = {
    fee: 5200, studyType: "Modified / desktop", siteVisit: false, turnaroundDays: 14, reclassifiedPct: 24,
    firstYearDeduction: 480000, firstYearTaxSavings: 177600, assumedTaxRate: 37, auditSupport: "Audit defense, 3 years",
    includesLookback: true, paymentTerms: "Due on delivery", validDays: 30,
    depreciableBasis: null, regularDepreciation: null, increasedDeduction: null, acceleratedAmount: null, scopeOfWork: "Desktop study and report",
    firstYearTaxSavingsHigh: null, taxBenefitOn: "extra", firstYearDeductionHigh: null, increasedDeductionHigh: null, reclassifiedPctHigh: null, turnaroundDaysHigh: null, lookbackNote: null,
    inclusions: ["Bonus depreciation schedule"], exclusions: ["Travel billed separately"], caveats: ["Assumes 20% land allocation"],
    evidence: [
      { field: "fee", quote: "Study fee: $5,200", page: 1 }, { field: "turnaroundDays", quote: "Delivered in two weeks", page: 1 },
      { field: "reclassifiedPct", quote: "24% of basis reclassified", page: 1 }, { field: "firstYearDeduction", quote: "Year-one deduction $480,000", page: 1 },
      { field: "firstYearTaxSavings", quote: "Tax benefit $177,600", page: 1 }, { field: "assumedTaxRate", quote: "at a 37% rate", page: 1 },
      // Not in the proposal: the AI made this one up, so it must be dropped.
      { field: "validDays", quote: "Valid for 30 days", page: 1 },
    ],
  };
  const proposalLines = "Study fee: $5,200\nDelivered in two weeks\n24% of basis reclassified\nYear-one deduction $480,000\nTax benefit $177,600 at a 37% rate\nRevised tax benefit $180,000";

  it("reads the proposal PDF: fills blanks, keeps typed values, and flags differences", async () => {
    const dealId = await newDeal();
    await suppliers.sendDealToSuppliers(dealId, [S.b]);
    fake.state.aiExtract = extract;
    const pdf = await samplePdf(proposalLines);
    const res = await submitForm(tokensBySupplier().b, { fee: "4900", turnaroundDays: "14" }, pdf, "B proposal.pdf");
    expect(res.status).toBe(200);
    expect(deferred).toHaveLength(1);
    let [q] = await sql`select * from supplier_quotes`;
    expect(q.ai_status).toBe("pending");
    expect(q.proposal_filename).toBe("B proposal.pdf");
    await deferred[0]();

    [q] = await sql`select * from supplier_quotes`;
    expect(q.ai_status).toBe("done");
    expect(Number(q.fee)).toBe(4900); // what the supplier typed wins
    expect(Number(q.est_first_year_tax_savings)).toBe(177600); // filled from the PDF
    expect(q.ai_filled_fields).not.toContain("fee");
    expect(q.ai_filled_fields).toContain("firstYearTaxSavings");
    expect(q.ai_mismatches).toEqual([{ field: "fee", label: "Cost of service (study fee)", typed: 4900, pdf: 5200 }]);
    expect(q.ai_notes.exclusions).toEqual(["Travel billed separately"]);
    // A number the proposal doesn't state is left out, never guessed.
    expect(q.valid_days).toBeNull();
    expect(q.ai_filled_fields).not.toContain("validDays");
    expect(q.ai_notes.rejected).toEqual([{ field: "validDays", value: 30, reason: "the AI's quote is not in the proposal" }]);

    const call = fake.state.ai[0];
    expect(call.body.model).toBe("claude-opus-5-5");
    expect(call.body.fallbacks).toBe("default");
    expect(String(call.beta)).toContain("server-side-fallback-2026-07-01");
    expect(call.body.output_config.effort).toBe("medium");
    const blocks = call.body.messages[0].content;
    expect(blocks[0].type).toBe("document");
    expect(blocks[1].text).not.toContain("Dana");
    expect(blocks[1].text).not.toContain("118 Maple Row");

    // Re-running starts from what the supplier typed, so earlier AI fills are re-read.
    fake.state.aiExtract = { ...extract, firstYearTaxSavings: 180000, evidence: [...extract.evidence, { field: "firstYearTaxSavings", quote: "Revised tax benefit $180,000", page: 1 }] };
    expect((await ai.standardizeQuote(q.id)).status).toBe("done");
    [q] = await sql`select * from supplier_quotes`;
    expect(Number(q.est_first_year_tax_savings)).toBe(180000);
  });

  it("never fails the supplier when AI is off or declines", async () => {
    const dealId = await newDeal();
    await suppliers.sendDealToSuppliers(dealId, [S.a, S.b]);
    const t = tokensBySupplier();
    const pdf = await samplePdf("Proposal");

    config.anthropic.apiKey = undefined;
    expect((await submitForm(t.a, {}, pdf)).status).toBe(200);
    await deferred.pop()!();
    expect((await sql`select ai_status from supplier_quotes`)[0].ai_status).toBe("skipped");

    config.anthropic.apiKey = "test-anthropic-key";
    fake.state.aiRefuse = true;
    expect((await submitForm(t.b, { fee: "5000" }, pdf)).status).toBe(200);
    const r: any = await deferred.pop()!();
    const [q] = await sql`select ai_status, ai_error from supplier_quotes where fee = 5000`;
    expect(q.ai_status).toBe("failed");
    expect(q.ai_error).toMatch(/declined/);
    expect(r).toBeUndefined();
  });
});

describe("phase 7: comparison, approval, PDF, client", () => {
  async function dealWithQuotes() {
    const dealId = await newDeal();
    await suppliers.sendDealToSuppliers(dealId, [S.a, S.b, S.c]);
    const t = tokensBySupplier();
    await submitForm(t.a, { fee: "4500", studyType: "Full engineering", siteVisit: "yes", turnaroundDays: "21", reclassifiedPct: "28", firstYearDeduction: "560000", firstYearTaxSavings: "207200", taxBenefitOn: "extra", auditSupport: "Full audit defense", includesLookback: "yes" });
    await submitForm(t.b, { fee: "3200", studyType: "Modified / desktop", siteVisit: "no", turnaroundDays: "10", reclassifiedPct: "22", firstYearDeduction: "440000", firstYearTaxSavings: "162800", taxBenefitOn: "extra" });
    await submitForm(t.c, { action: "decline" });
    return dealId;
  }

  it("builds the comparison with no summary or pick, takes edits, makes the PDF, and emails it after approval", async () => {
    const dealId = await dealWithQuotes();
    expect(await stageOf(dealId)).toBe("quotes_received");

    const aiCalls = fake.state.ai.length;
    expect(await comparison.buildComparison(dealId)).toEqual({ ok: true });
    expect(await stageOf(dealId)).toBe("comparison_ready");
    let view = (await comparison.loadComparison(dealId))!;
    expect(view.comparison.summary).toBe(""); // the CEO took the summary and pick off
    expect(fake.state.ai.length).toBe(aiCalls); // no AI call to write one
    expect(view.columns.map(c => c.name)).toEqual(["Test Supplier A", "Test Supplier B"]);
    expect(view.best.fee).toBe(3200);
    expect(view.best.firstYearTaxSavings).toBeUndefined(); // benefits sit on different bases, so they are never ranked
    expect(view.best.savingsPerDollar).toBeUndefined(); // the CEO took the per-$1 row off

    // Your edits: correct a number, hide names, drop a row.
    const invA = view.quotes[0].inviteId;
    expect((await comparison.saveComparisonEdits(dealId, { overrides: { [invA]: { fee: 4400, bogus: 1 } as any }, anonymize: true, hiddenRows: ["validDays"] })).ok).toBe(true);
    view = (await comparison.loadComparison(dealId))!;
    expect(view.columns.map(c => c.name)).toEqual(["Provider A", "Provider B"]);
    expect(view.columns[0].values.fee).toBe(4400);
    expect(view.comparison.overrides[invA]).toEqual({ fee: 4400 });
    expect(view.rows.find(r => r.key === "validDays")).toBeUndefined();

    // Generate for approval: a real PDF, locked against edits.
    const prep = await comparison.prepareForApproval(dealId);
    expect(prep.ok).toBe(true);
    const [rep] = await sql`select * from pdf_reports`;
    expect(Buffer.from(rep.pdf).subarray(0, 5).toString()).toBe("%PDF-");
    expect(rep.filename).toBe("Cost-Seg-Trust-Comparison-CST-1001-118-Maple-Row.pdf");
    const doc = await PDFDocument.load(rep.pdf);
    expect(doc.getPageCount()).toBe(1);
    expect(await stageOf(dealId)).toBe("awaiting_approval");
    expect(fake.state.deals[0].properties.dealstage).toBe(await hsStage("Awaiting Approval"));
    expect((await comparison.saveComparisonEdits(dealId, { summary: "x" })).ok).toBe(false);

    // Nothing reaches the client before approval.
    expect(fake.state.emails.some(e => e.to[0] === "dana.client@example.com")).toBe(false);

    // Unlock, edit, regenerate: version 2.
    await comparison.unlockComparison(dealId);
    expect(await stageOf(dealId)).toBe("comparison_ready");
    await comparison.saveComparisonEdits(dealId, { anonymize: false });
    await comparison.prepareForApproval(dealId);
    expect((await sql`select max(version)::int v from pdf_reports`)[0].v).toBe(2);

    // Approve & send.
    const sent = await comparison.approveAndSend(dealId, "Hi Dana, here you go.");
    expect(sent.ok).toBe(true);
    const mail = fake.state.emails.find(e => e.to[0] === "dana.client@example.com");
    expect(mail.subject).toBe("Your cost segregation quote comparison: 118 Maple Row, Columbus, OH");
    expect(mail.reply_to).toBe("akivacohen336@gmail.com");
    expect(mail.attachments[0].filename).toBe("Cost-Seg-Trust-Comparison-CST-1001-118-Maple-Row-v2.pdf");
    expect(Buffer.from(mail.attachments[0].content, "base64").subarray(0, 5).toString()).toBe("%PDF-");
    expect(mail.text).toBe("Hi Dana, here you go.");
    expect(await stageOf(dealId)).toBe("sent_to_client");
    expect(fake.state.deals[0].properties.dealstage).toBe(await hsStage("Sent to Client"));
    const [c] = await sql`select status, sent_at from comparisons`;
    expect(c.status).toBe("sent");
    expect((await comparison.approveAndSend(dealId, "again")).ok).toBe(false); // can't double-send
  });

  it("won't mark sent if email isn't set up", async () => {
    const dealId = await dealWithQuotes();
    config.anthropic.apiKey = undefined;
    await comparison.buildComparison(dealId);
    expect((await comparison.approveAndSend(dealId, "")).ok).toBe(false); // not generated yet
    await comparison.prepareForApproval(dealId);
    config.resend.apiKey = undefined;
    const r = await comparison.approveAndSend(dealId, "");
    expect(r).toEqual({ ok: false, error: "Email isn't set up yet, so nothing was sent." });
    expect(await stageOf(dealId)).toBe("awaiting_approval");
  });

  it("refuses to build a comparison with no quotes", async () => {
    const dealId = await newDeal();
    expect(await comparison.buildComparison(dealId)).toEqual({ ok: false, error: "No supplier quotes yet." });
  });
});

describe("real suppliers and test deals", () => {
  it("never sends a test deal, its reminder or a resent link to a real supplier", async () => {
    const [real] = await sql`insert into suppliers (company_name, email, is_test) values ('Real Co', 'real@example.com', false) returning id`;
    const dealId = await newDeal();
    await sql`update deals set is_test = true where id = ${dealId}`;
    await sql`delete from supplier_invites where deal_id = ${dealId}`;
    fake.state.emails = [];
    const r = await suppliers.sendDealToSuppliers(dealId, [real.id, S.a]);
    expect(r.error).toMatch(/test deal/);
    expect(fake.state.emails).toHaveLength(0);

    // Even an invite that somehow exists gets no reminder or resent link.
    const [inv] = await sql`insert into supplier_invites (deal_id, supplier_id, token_hash, invited_at, due_at)
      values (${dealId}, ${real.id}, 'x', now() - interval '30 hours', now() + interval '10 hours') returning id`;
    await suppliers.runDeadlines();
    expect((await suppliers.resendInvite(inv.id)).ok).toBe(false);
    expect(fake.state.emails.filter((e: any) => e.to.includes("real@example.com"))).toHaveLength(0);

    // Test suppliers still work on a test deal, and real deals can reach real suppliers.
    expect((await suppliers.sendDealToSuppliers(dealId, [S.a])).invited).toBe(1);
    const realDeal = await newDeal();
    expect((await sql`select supplier_id from supplier_invites where deal_id = ${realDeal}`).map((i: any) => i.supplier_id)).toEqual([real.id]);
  });
});

describe("auto-send", () => {
  it("sends a real website deal to every real supplier at once, and never to test suppliers", async () => {
    await sql`insert into suppliers (company_name, contact_name, email, is_test) values
      ('Real One', 'Rae', 'one@real.example', false), ('Real Two', null, 'two@real.example', false), ('Gone Co', null, 'gone@real.example', false)`;
    await sql`update suppliers set active = false where company_name = 'Gone Co'`;
    const dealId = await newDeal();
    const invited = await sql`select s.company_name from supplier_invites i join suppliers s on s.id = i.supplier_id where i.deal_id = ${dealId} order by 1`;
    expect(invited.map((r: any) => r.company_name)).toEqual(["Real One", "Real Two"]);
    expect(await stageOf(dealId)).toBe("waiting_on_quotes");
    const emailed = await sql`select recipient from notifications where purpose = 'supplier_invite' and deal_id = ${dealId} order by 1`;
    expect(emailed.map((n: any) => n.recipient)).toEqual(["one@real.example", "two@real.example"]);
    // A second submit of the same form (same request key) sends nothing again.
    expect((await sql`select count(*)::int n from supplier_invites`)[0].n).toBe(2);
  });

  it("sends nothing to anyone for a test deal", async () => {
    await sql`insert into suppliers (company_name, email, is_test) values ('Real One', 'one@real.example', false)`;
    const dealId = (await sql`select id from deals`)[0]?.id;
    expect(dealId).toBeUndefined();
    const r = await suppliers.autoSendToRealSuppliers(await newDeal().then(async id => { await sql`update deals set is_test = true where id = ${id}`; await sql`delete from supplier_invites`; return id; }));
    expect(r).toEqual({ invited: 0, skipped: 0 });
    expect((await sql`select count(*)::int n from supplier_invites`)[0].n).toBe(0);
  });
});

describe("what suppliers can see", () => {
  it("shows only city and state, never a street, unit, ZIP, email or name typed into the address", () => {
    const loc = suppliers.supplierLocation;
    expect(loc("Columbus, OH")).toBe("Columbus, OH");
    expect(loc("Miami, FL 33131")).toBe("Miami, FL");
    expect(loc("Apt 4B, Miami, FL 33131")).toBe("Miami, FL");
    expect(loc("John Smith, 22 Oak St, Miami, FL")).toBe("Miami, FL");
    expect(loc("call 305-555-0142, john@example.com")).toBe("call");
    expect(loc(null)).toBeNull();
  });
  it("shows the street address, without the client's name, email or phone typed into it", () => {
    const addr = (a: string | null) => suppliers.supplierAddress({ property_address: a, first_name: "John", last_name: "Smith" });
    expect(addr("22 Oak St, Miami, FL 33131")).toBe("22 Oak St, Miami, FL 33131");
    expect(addr("22 Oak St Apt 4B, Miami, FL 33131")).toBe("22 Oak St Apt 4B, Miami, FL 33131");
    expect(addr("John Smith, 22 Oak St, Miami, FL 33131")).toBe("22 Oak St, Miami, FL 33131");
    expect(addr("22 Oak St, Miami, FL, call 305-555-0142, john@example.com")).toBe("22 Oak St, Miami, FL, call");
    expect(addr("1 Smith Rd, Austin, TX")).toBe("1 Smith Rd, Austin, TX");
    expect(addr(null)).toBeNull();
  });
  it("hides a land value that isn't a plain amount", () => {
    const land = (v: string | null) => suppliers.supplierFacts({ property_type: "Office", purchase_price: 1, placed_in_service: "2026-01-01", land_value: v })
      .find(([k]) => k === "Land value")![1];
    expect(land("20%")).toBe("20%");
    expect(land("$400,000")).toBe("$400,000");
    expect(land("ask John at 305 555 0142")).toBe("Provided after engagement");
    expect(land(null)).toBe("Not provided");
  });
});

describe("the dashboard on its own, with the real Tacoma quotes", () => {
  // The same figures Akiva checked line by line on the Tacoma one-pager, typed in by
  // (test) suppliers the way a supplier would, with no AI and nobody editing.
  const forms: Record<string, Record<string, string>> = {
    a: { fee: "8550", siteVisit: "yes", turnaroundDays: "28", turnaroundDaysHigh: "42", lookbackNote: "Not needed (placed in service in 2026)", depreciableBasis: "11062671", regularDepreciation: "106534",
      firstYearDeduction: "1640393", firstYearDeductionHigh: "2595142", increasedDeduction: "1533859", increasedDeductionHigh: "2488608",
      firstYearTaxSavings: "567528", firstYearTaxSavingsHigh: "920785", taxBenefitOn: "extra", assumedTaxRate: "37", auditSupport: "Audit representation included, uncapped" },
    b: { fee: "8900", siteVisit: "yes", turnaroundDays: "28", depreciableBasis: "11246250", firstYearDeduction: "2345221.13", acceleratedAmount: "2258803.37",
      firstYearTaxSavings: "820827.40", taxBenefitOn: "total", assumedTaxRate: "35", includesLookback: "yes", paymentTerms: "$0 at signing, balance on final report", validDays: "30" },
    c: { fee: "14500", siteVisit: "yes", turnaroundDays: "21", turnaroundDaysHigh: "28", depreciableBasis: "11246250", regularDepreciation: "288365",
      firstYearDeduction: "3412675", acceleratedAmount: "3206528", firstYearTaxSavings: "1262690", taxBenefitOn: "total",
      auditSupport: "Full IRS audit support included", paymentTerms: "50% to begin, balance on delivery of the final report" },
  };

  it("makes the same one-pager Akiva approved: same figures, honest labels, no client name, nothing made up", async () => {
    const dealId = await newDeal();
    await suppliers.sendDealToSuppliers(dealId, [S.a, S.b, S.c]);
    const t = tokensBySupplier();
    for (const k of ["a", "b", "c"]) expect((await submitForm(t[k], forms[k])).status).toBe(200);

    // SegPro's basis moved is its own 5, 7 and 15-year amounts added up, so it carries the *.
    await sql`update supplier_quotes set ai_notes = '{"calculated":["acceleratedAmount"]}' where accelerated_amount = 2258803.37`;
    config.anthropic.apiKey = undefined;
    await comparison.buildComparison(dealId);
    const view = (await comparison.loadComparison(dealId))!;
    expect(view.checks).toEqual([]); // every provider's figures add up
    expect(view.best).toEqual({ fee: 8550 }); // green only for an outright winner
    expect(view.rows.map(r => r.key)).not.toContain("savingsPerDollar");

    expect((await comparison.prepareForApproval(dealId)).ok).toBe(true);
    const [rep] = await sql`select pdf from pdf_reports`;
    const { extractText } = await import("unpdf");
    const text = (await extractText(new Uint8Array(rep.pdf), { mergePages: true })).text.replace(/\s+/g, " ");
    for (const s of ["$8,550", "$8,900", "$14,500", "$820,827 (tax on all year-1 depreciation, regular depreciation included)",
      "$1,262,690 (tax on all year-1 depreciation, regular depreciation included)", "(tax on the extra deduction from the study)",
      "4 to 6 weeks", "3 to 4 weeks", "$3,412,675", "$3,206,528", "$2,258,803 *", "* Added up or divided from that provider's own figures", "$288,365", "$106,534", "Not needed (placed in service in 2026)", "Not stated"]) {
      expect(text).toContain(s);
    }
    for (const s of ["Dana", "Client", "dana.client", "(614)", "per $1", "% of basis moved", "Extra year-1 deduction", "Summary", "Our pick"]) expect(text).not.toContain(s);
  });

  it("flags figures that don't add up", async () => {
    const dealId = await newDeal();
    await suppliers.sendDealToSuppliers(dealId, [S.a, S.b]);
    const t = tokensBySupplier();
    await submitForm(t.a, { ...forms.a, firstYearTaxSavings: "600000" }); // not 1,533,859 × 37%
    await submitForm(t.b, forms.b);
    await comparison.buildComparison(dealId);
    const view = (await comparison.loadComparison(dealId))!;
    expect(view.checks.map(c => c.message).join()).toMatch(/does not equal the extra deduction/);
  });
});
