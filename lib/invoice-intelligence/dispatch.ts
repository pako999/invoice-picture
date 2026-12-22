import { after } from "next/server";

const DISPATCH_BUDGET_MS = 240_000;

/** Document-scoped wakeup; no idle loop or cross-user queue scan.
 * User upload/poll requests own recovery; nothing runs while the app is idle.
 */
export function dispatchInvoiceProcessing(documentId: number) {
  after(async () => {
    try {
      await runInvoiceProcessingUntilSettled(documentId);
    } catch (error) {
      console.error("invoice_immediate_processing_failed", { documentId, error: String(error) });
    }
  });
}

export async function runInvoiceProcessingUntilSettled(documentId: number, budgetMs = DISPATCH_BUDGET_MS) {
  const { runQueuedInvoiceJobs } = await import("./processor");
  const deadline = Date.now() + budgetMs;
  for (;;) {
    const results = await runQueuedInvoiceJobs(1, documentId);
    const retryInMs = nextRetryDelayMs(results);
    if (retryInMs == null || Date.now() + retryInMs >= deadline) return results;
    await new Promise(resolve => setTimeout(resolve, retryInMs));
  }
}

function nextRetryDelayMs(results: Array<{ deferred?: boolean; retryInMs?: number }> | undefined) {
  const pending = results?.find(result => result.retryInMs != null || result.deferred);
  if (!pending) return null;
  return Math.max(1_000, pending.retryInMs ?? 60_000);
}

export function dispatchInvoiceDelivery(documentId: number) {
  after(async () => {
    try {
      const { runQueuedDeliveryJobs } = await import("./delivery");
      await runQueuedDeliveryJobs(1, documentId);
    } catch (error) {
      console.error("invoice_immediate_delivery_failed", { documentId, error: String(error) });
    }
  });
}
