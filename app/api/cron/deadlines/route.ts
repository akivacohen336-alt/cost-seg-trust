import { NextResponse } from "next/server";
import { config } from "@/lib/config";
import { runDeadlines } from "@/lib/suppliers";
import { syncAllToHubSpot } from "@/lib/hubspot-sync";
import { hubspotConnected } from "@/lib/hubspot";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

// Called hourly by the scheduler (Vercel Cron sends "Authorization: Bearer <CRON_SECRET>").
export async function GET(req: Request) {
  if (!config.cronSecret || req.headers.get("authorization") !== `Bearer ${config.cronSecret}`) {
    return NextResponse.json({ ok: false }, { status: 401 });
  }
  const result = await runDeadlines();
  const hubspot = (await hubspotConnected()) ? await syncAllToHubSpot({ budgetMs: 60_000 }).catch(e => ({ ok: false, error: (e as Error).message })) : null;
  return NextResponse.json({ ok: true, ...result, hubspot });
}
