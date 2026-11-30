"use server";

import bcrypt from "bcryptjs";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { config } from "@/lib/config";
import { db, logEvent } from "@/lib/db";
import { setDealStage, syncDealToHubSpot } from "@/lib/deals";
import { hubspotConnected, saveHubSpotToken } from "@/lib/hubspot";
import { syncAllToHubSpot, type SyncResult } from "@/lib/hubspot-sync";
import { sendEmail } from "@/lib/notify";
import { SESSION_COOKIE, createSessionToken, sessionCookieOptions } from "@/lib/session";
import { requireAdmin } from "@/lib/admin-auth";
import { isStageKey } from "@/lib/stages";
import { checkTeamLogin } from "@/lib/team";


export async function login(_: unknown, form: FormData): Promise<{ error?: string; email?: string }> {
  const email = String(form.get("email") ?? "").trim().toLowerCase();
  const password = String(form.get("password") ?? "");
  if (!config.admin.passwordHash || !config.admin.sessionSecret) {
    return { email, error: "Admin login isn't set up yet. Add ADMIN_PASSWORD_HASH and SESSION_SECRET to the server settings." };
  }
  const ok = email === config.admin.email.toLowerCase()
    ? await bcrypt.compare(password, config.admin.passwordHash)
    : await checkTeamLogin(email, password).catch(() => false);
  if (!ok) {
    await new Promise(r => setTimeout(r, 800)); // slow down guessing
    return { email, error: "That email and password don't match." };
  }
  const jar = await cookies();
  jar.set(SESSION_COOKIE, await createSessionToken(email), sessionCookieOptions);
  redirect("/admin");
}

export async function logout() {
  const jar = await cookies();
  jar.delete(SESSION_COOKIE);
  redirect("/admin/login");
}

export async function changeStage(form: FormData) {
  await requireAdmin();
  const id = String(form.get("dealId"));
  const stage = String(form.get("stage"));
  const outcome = String(form.get("outcome") ?? "");
  if (!isStageKey(stage)) return;
  await setDealStage(id, stage, outcome === "won" || outcome === "lost" ? outcome : null);
  revalidatePath(`/admin/deals/${id}`);
}

export async function saveNotes(form: FormData) {
  await requireAdmin();
  const id = String(form.get("dealId"));
  await db()`update deals set admin_notes = ${String(form.get("notes") ?? "").slice(0, 5000)} where id = ${id}`;
  await logEvent(id, "notes_updated");
  revalidatePath(`/admin/deals/${id}`);
}

export async function retryHubSpot(form: FormData) {
  await requireAdmin();
  const id = String(form.get("dealId"));
  await syncDealToHubSpot(id);
  revalidatePath(`/admin/deals/${id}`);
}

export async function addSupplier(form: FormData) {
  await requireAdmin();
  const name = String(form.get("companyName") ?? "").trim();
  const email = String(form.get("email") ?? "").trim().toLowerCase();
  if (!name || !/^\S+@\S+\.\S+$/.test(email)) return;
  await db()`insert into suppliers (company_name, contact_name, email, phone, description, is_test)
             values (${name}, ${String(form.get("contactName") ?? "").trim() || null}, ${email},
                     ${String(form.get("phone") ?? "").trim() || null}, ${String(form.get("description") ?? "").trim() || null},
                     ${form.get("isTest") === "on"})
             on conflict (email) do nothing`;
  revalidatePath("/admin/suppliers");
}

export async function toggleSupplier(form: FormData) {
  await requireAdmin();
  await db()`update suppliers set active = not active where id = ${String(form.get("id"))}`;
  revalidatePath("/admin/suppliers");
}

/** Saves the HubSpot key pasted on Settings, then sends everything over. */
export async function connectHubSpot(_: unknown, form: FormData): Promise<{ ok: boolean; message: string }> {
  await requireAdmin();
  const token = String(form.get("token") ?? "").trim();
  if (!token) return { ok: false, message: "Paste the key from HubSpot first." };
  const error = await saveHubSpotToken(token);
  if (error) return { ok: false, message: error };
  revalidatePath("/admin/settings");
  const r = await syncAllToHubSpot();
  return { ok: r.ok, message: `HubSpot is connected. ${syncSummary(r)}` };
}

export async function runHubSpotSync(): Promise<{ ok: boolean; message: string }> {
  await requireAdmin();
  if (!(await hubspotConnected())) return { ok: false, message: "Connect HubSpot first." };
  const r = await syncAllToHubSpot();
  revalidatePath("/admin/settings");
  return { ok: r.ok, message: syncSummary(r) };
}

function syncSummary(r: SyncResult) {
  if (r.error && !r.vendors && !r.deals) return r.error;
  const parts = [
    [r.deals, "deal"], [r.vendors, "vendor"], [r.partners, "partner"], [r.messages, "website message"],
    [r.quotes, "supplier quote"], [r.emails, "email"],
  ].filter(([n]) => (n as number) > 0).map(([n, w]) => `${n} ${w}${n === 1 ? "" : "s"}`);
  return [
    parts.length ? `Sent to HubSpot: ${parts.join(", ")}.` : "HubSpot was already up to date.",
    r.more ? "There is more; press Sync again (it also continues by itself)." : "",
    r.failed ? `${r.failed} item${r.failed === 1 ? "" : "s"} failed and will be retried.` : "",
    r.error ?? "",
  ].filter(Boolean).join(" ");
}

export async function sendTestAlert(): Promise<{ ok: boolean; message: string }> {
  await requireAdmin();
  const email = await sendEmail({
    to: config.owner.emails, subject: "Cost Seg Trust test alert", purpose: "test",
    text: "This is a test alert from your Cost Seg Trust admin.", html: "<p>This is a test alert from your Cost Seg Trust admin.</p>",
  });
  return { ok: email.status === "sent", message: `Email ${email.status === "sent" ? `sent to ${config.owner.emails.join(" and ")}` : `${email.status}${email.error ? ` (${email.error})` : ""}`}.` };
}

/** Fills in a purchase price or in-service date a website lead arrived without. */
export async function setDealFacts(form: FormData) {
  await requireAdmin();
  const dealId = String(form.get("dealId"));
  if (!/^[0-9a-f-]{36}$/i.test(dealId)) return;
  const price = Number(String(form.get("purchasePrice") ?? "").replace(/[$,\s]/g, ""));
  const date = String(form.get("placedInService") ?? "");
  const okPrice = String(form.get("purchasePrice") ?? "").trim() !== "" && isFinite(price) && price > 0 && price <= 1e10;
  const okDate = /^\d{4}-\d{2}-\d{2}$/.test(date);
  if (!okPrice && !okDate) return;
  await db()`update deals set
    purchase_price = coalesce(${okPrice ? price : null}::numeric, purchase_price),
    placed_in_service = coalesce(${okDate ? date : null}::date, placed_in_service)
    where id = ${dealId}`;
  await logEvent(dealId, "facts_updated", { ...(okPrice ? { purchasePrice: price } : {}), ...(okDate ? { placedInService: date } : {}) });
  revalidatePath(`/admin/deals/${dealId}`);
  revalidatePath("/admin");
}
