import { after } from "next/server";
import { BULK_PDF_GATEWAY_URL } from "./config";

const BULK_DISPATCH_BUDGET_MS = 240_000;
const PROVIDER_POLL_MS = 30_000;

/** Capture the existing user's credential before the response. Never expose an internal secret. */
export function dispatchBulkJob(jobId: number, ownerId: string, token: string) {
  after(async () => {
    try {
      await runBulkJobUntilSettled(jobId, ownerId, token);
    } catch (error) { console.error("bulk_immediate_dispatch_failed", { jobId, error: String(error) }); }
  });
}

export async function runBulkJobUntilSettled(jobId: number, ownerId: string, token: string, budgetMs = BULK_DISPATCH_BUDGET_MS) {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    const remaining = Math.max(1_000, deadline - Date.now());
    const response = await fetch(`${BULK_PDF_GATEWAY_URL}/run`, {
      method: "POST", redirect: "error",
      headers: { Authorization: `Bearer ${token}`, "x-workspace-owner": ownerId, "Content-Type": "application/json" },
      body: JSON.stringify({ jobId }), signal: AbortSignal.timeout(Math.min(260_000, remaining)),
    });
    const body = await response.json().catch(() => ({})) as { idle?: boolean; providerPending?: boolean; continuation?: boolean };
    if (!response.ok) throw new Error(`Bulk dispatch HTTP ${response.status}`);
    if (body.idle || (!body.providerPending && !body.continuation)) return body;
    if (body.providerPending) {
      if (Date.now() + PROVIDER_POLL_MS >= deadline) return body;
      await new Promise(resolve => setTimeout(resolve, PROVIDER_POLL_MS));
    }
  }
}
