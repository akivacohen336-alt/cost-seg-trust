"use client";

import { useActionState, useState, useTransition } from "react";
import { connectHubSpot, runHubSpotSync, sendTestAlert } from "@/app/admin/actions";
import { checkDeadlinesNow } from "@/app/admin/deal-actions";

export default function SettingsActions({ alerts }: { alerts: boolean }) {
  const [msg, setMsg] = useState<{ ok: boolean; message: string } | null>(null);
  const [pending, start] = useTransition();
  return (
    <div className="card" style={{ display: "grid", gap: 12 }}>
      <h3>Checks</h3>
      <div className="row">
        <button className="btn" disabled={!alerts || pending} onClick={() => start(async () => setMsg(await sendTestAlert()))}>
          Send me a test alert
        </button>
      </div>
      {pending ? <p className="small muted" style={{ margin: 0 }}>Working…</p> : null}
      {msg ? <p className={`notice ${msg.ok ? "ok" : "bad"}`} style={{ margin: 0 }}>{msg.message}</p> : null}
    </div>
  );
}

export function DeadlineCheck() {
  const [msg, setMsg] = useState<{ ok: boolean; message: string } | null>(null);
  const [pending, start] = useTransition();
  return (
    <div className="card" style={{ display: "grid", gap: 12 }}>
      <h3>Supplier deadlines</h3>
      <div><button className="btn" disabled={pending} onClick={() => start(async () => setMsg(await checkDeadlinesNow()))}>Check deadlines now</button></div>
      <p className="small muted" style={{ margin: 0 }}>Sends any due reminders and closes any quote windows that have run out. Running it twice never double-sends.</p>
      {msg ? <p className={`notice ${msg.ok ? "ok" : "bad"}`} style={{ margin: 0 }}>{msg.message}</p> : null}
    </div>
  );
}

/** Connect HubSpot (paste the key) and sync everything on demand. */
export function HubSpotCard({ connected, lastSync }: { connected: boolean; lastSync: string | null }) {
  const [state, action, saving] = useActionState(connectHubSpot, null);
  const [msg, setMsg] = useState<{ ok: boolean; message: string } | null>(null);
  const [pending, start] = useTransition();
  return (
    <div className="card" style={{ display: "grid", gap: 12 }} id="hubspot">
      <h3>HubSpot</h3>
      <p className="small" style={{ margin: 0 }}>
        Sends your clients, vendors, referral partners, deals, website messages, supplier quotes and every email the site sends to a client or vendor into HubSpot.
        It keeps going by itself. Test deals and test suppliers stay out.
      </p>
      {connected ? (
        <div className="row">
          <button className="btn dark" disabled={pending} onClick={() => start(async () => setMsg(await runHubSpotSync()))}>
            {pending ? "Syncing…" : "Sync everything now"}
          </button>
          {lastSync ? <span className="small muted">Last sync: {lastSync}</span> : null}
        </div>
      ) : null}
      {!connected ? (
        <ol className="small" style={{ margin: 0, paddingLeft: 18, display: "grid", gap: 4 }}>
          <li>In HubSpot, click the gear icon (top right) and search <b>private apps</b> (it may be called Legacy apps). Create one named Cost Seg Trust.</li>
          <li>Under Scopes, tick read and write for <b>contacts</b>, <b>companies</b> and <b>deals</b>, plus <b>sales-email-read</b>. (The crm.schemas boxes for the same three are a nice extra.)</li>
          <li>Click Create, copy the access token, paste it here and press Connect HubSpot.</li>
        </ol>
      ) : null}
      <form action={action} className="row" style={{ gap: 12, alignItems: "end" }}>
        <label className="field" style={{ flex: 1, minWidth: 240 }}>
          {connected ? "Replace the HubSpot key" : "Paste your HubSpot key"}
          <input type="password" name="token" autoComplete="off" placeholder="pat-na1-…" />
        </label>
        <button className="btn primary" type="submit" disabled={saving}>{saving ? "Connecting…" : "Connect HubSpot"}</button>
      </form>
      {state ? <p className={`notice ${state.ok ? "ok" : "bad"}`} role="status" style={{ margin: 0 }}>{state.message}</p> : null}
      {msg ? <p className={`notice ${msg.ok ? "ok" : "bad"}`} role="status" style={{ margin: 0 }}>{msg.message}</p> : null}
    </div>
  );
}
