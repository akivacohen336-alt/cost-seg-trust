import { after } from "next/server";
import AdminHeader from "@/components/AdminHeader";
import { requireAdmin } from "@/lib/admin-auth";
import { ensureSchema } from "@/lib/migrate";
import { runDeadlines } from "@/lib/suppliers";
import { queueHubSpotSync } from "@/lib/hubspot-sync";

export const dynamic = "force-dynamic";
export const metadata = { title: "Cost Seg Trust · Admin", robots: { index: false } };

// Backup for the hourly scheduler: opening the dashboard also runs the
// 40-hour clock (at most every 10 minutes per server instance).
let lastRun = 0;

export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  // Normally done at startup; retried here in case the database was unreachable then.
  await ensureSchema().catch(e => console.error("Database setup failed:", (e as Error).message));
  await requireAdmin(); // a removed login is signed out on its next page
  if (Date.now() - lastRun > 10 * 60_000) {
    lastRun = Date.now();
    after(() => runDeadlines().catch(e => console.error("runDeadlines", e)));
  }
  // Keeps HubSpot current with anything done on the dashboard (at most every 2 minutes).
  queueHubSpotSync();
  return (
    <>
      <AdminHeader />
      <main className="admin-main">{children}</main>
    </>
  );
}
