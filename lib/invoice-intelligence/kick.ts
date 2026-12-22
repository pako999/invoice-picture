import { after } from "next/server";
import { bulkSql } from "@/lib/bulk-invoices/service";
import { runBulkJobUntilSettled } from "@/lib/bulk-invoices/dispatch";
import { runQueuedUploadJobs } from "@/lib/invoice-upload-queue";
import { runQueuedDeliveryJobs } from "./delivery";
import { runOriginalInvoiceEmails } from "./original-delivery";
import { runInvoiceProcessingUntilSettled } from "./dispatch";

const recentKicks = new Map<string, number>();
const ACTIVE_DOCUMENT_STATUSES = new Set(["uploaded", "queued", "processing"]);
const PAUSED_BULK_STAGES = new Set(["boundary_review", "quota_wait", "completed", "failed"]);

export type UserInvoiceWork = {
  userId: string;
  token?: string | null;
  invoiceIds?: number[];
  documentIds?: number[];
  bulkJobIds?: number[];
};

/** Continue this user's in-progress import after a status poll. Idle polls do no work. */
export function kickUserInvoiceWork(input: UserInvoiceWork) {
  after(async () => {
    try { await runUserInvoiceWork(input); }
    catch (error) { console.error("invoice_user_kick_failed", { error: String(error) }); }
  });
}

export async function runUserInvoiceWork(input: UserInvoiceWork) {
  const requestedInvoiceIds = uniqueIds(input.invoiceIds);
  const requestedDocumentIds = uniqueIds(input.documentIds);
  const bulkJobIds = uniqueIds(input.bulkJobIds);
  if (!requestedInvoiceIds.length && !requestedDocumentIds.length && !bulkJobIds.length) return;

  const sql = bulkSql();
  const invoiceIds = await ownedInvoiceIds(sql, input.userId, requestedInvoiceIds);
  const documentIds = await ownedDocumentIds(sql, input.userId, requestedDocumentIds);
  if (!invoiceIds.length && !documentIds.length && !bulkJobIds.length) return;
  if (invoiceIds.length) {
    await recoverStaleUploads(sql, input.userId, invoiceIds);
    for (const invoiceId of invoiceIds) {
      if (!claimKick(`upload:${invoiceId}`, 5_000)) continue;
      await runQueuedUploadJobs(1, 1, invoiceId);
      await runOriginalInvoiceEmails(1, invoiceId);
    }
  }

  const scopedDocumentIds = uniqueIds([
    ...documentIds,
    ...(invoiceIds.length || bulkJobIds.length ? await documentIdsForScope(sql, input.userId, invoiceIds, bulkJobIds) : []),
  ]);
  if (scopedDocumentIds.length) {
    await recoverStaleDocuments(sql, input.userId, scopedDocumentIds);
    const jobs = await sql`
      SELECT j."documentId"
      FROM "invoiceProcessingJobs" j
      JOIN "invoiceDocuments" d ON d."id"=j."documentId"
      WHERE d."clerkUserId"=${input.userId}
        AND j."documentId"=ANY(${scopedDocumentIds}::int[])
        AND j."status" IN ('queued','failed')
        AND j."availableAt"<=now()
        AND j."attempts"<LEAST(j."maxAttempts",2)
    `;
    for (const row of jobs) {
      const documentId = Number(row.documentId);
      if (!claimKick(`ocr:${documentId}`, 5_000)) continue;
      await runInvoiceProcessingUntilSettled(documentId);
    }
    const deliveries = await sql`
      SELECT j."documentId"
      FROM "invoiceDeliveryJobs" j
      JOIN "invoiceDocuments" d ON d."id"=j."documentId"
      WHERE d."clerkUserId"=${input.userId}
        AND j."documentId"=ANY(${scopedDocumentIds}::int[])
        AND j."status" IN ('queued','failed')
        AND j."availableAt"<=now()
        AND j."attempts"<j."maxAttempts"
    `;
    for (const row of deliveries) {
      const documentId = Number(row.documentId);
      if (!claimKick(`delivery:${documentId}`, 5_000)) continue;
      await runQueuedDeliveryJobs(1, documentId);
    }
  }

  if (bulkJobIds.length && input.token) {
    const jobs = await sql`
      SELECT "id","stage","lockedAt","updatedAt"
      FROM "bulkInvoiceJobs"
      WHERE "clerkUserId"=${input.userId} AND "id"=ANY(${bulkJobIds}::int[])
    `;
    for (const job of jobs) {
      if (!bulkJobNeedsKick(job)) continue;
      const jobId = Number(job.id);
      if (!claimKick(`bulk:${jobId}`, 25_000)) continue;
      await runBulkJobUntilSettled(jobId, input.userId, input.token);
    }
  }
}

export function bulkJobNeedsKick(job: { stage?: unknown; lockedAt?: unknown; updatedAt?: unknown }, now = Date.now()) {
  if (PAUSED_BULK_STAGES.has(String(job.stage ?? ""))) return false;
  const lockedAt = timestampMs(job.lockedAt);
  if (lockedAt != null && now - lockedAt < 10 * 60_000) return false;
  const updatedAt = timestampMs(job.updatedAt) ?? 0;
  if (lockedAt == null && now - updatedAt < 25_000) return false;
  return true;
}

export function documentNeedsKick(status: unknown) {
  return ACTIVE_DOCUMENT_STATUSES.has(String(status ?? ""));
}

async function ownedInvoiceIds(sql: ReturnType<typeof bulkSql>, userId: string, invoiceIds: number[]) {
  if (!invoiceIds.length) return [];
  const rows = await sql`SELECT "id" FROM "invoices" WHERE "clerkUserId"=${userId} AND "id"=ANY(${invoiceIds}::int[])`;
  return uniqueIds(rows.map((row) => Number(row.id)));
}

async function ownedDocumentIds(sql: ReturnType<typeof bulkSql>, userId: string, documentIds: number[]) {
  if (!documentIds.length) return [];
  const rows = await sql`SELECT "id" FROM "invoiceDocuments" WHERE "clerkUserId"=${userId} AND "id"=ANY(${documentIds}::int[])`;
  return uniqueIds(rows.map((row) => Number(row.id)));
}

async function documentIdsForScope(sql: ReturnType<typeof bulkSql>, userId: string, invoiceIds: number[], bulkJobIds: number[]) {
  const rows = await sql`
    SELECT "id" FROM "invoiceDocuments"
    WHERE "clerkUserId"=${userId}
      AND ("sourceInvoiceId"=ANY(${invoiceIds}::int[]) OR "bulkJobId"=ANY(${bulkJobIds}::int[]))
  `;
  return uniqueIds(rows.map((row) => Number(row.id)));
}

async function recoverStaleUploads(sql: ReturnType<typeof bulkSql>, userId: string, invoiceIds: number[]) {
  await sql`
    UPDATE "invoiceUploadJobs"
    SET "status"='failed',"lockedAt"=NULL,"availableAt"=now(),
        "lastError"=coalesce("lastError", 'Worker timeout; safely requeued'),"updatedAt"=now()
    WHERE "clerkUserId"=${userId} AND "invoiceId"=ANY(${invoiceIds}::int[])
      AND "status"='processing' AND "lockedAt"<now()-interval '15 minutes'
  `;
}

async function recoverStaleDocuments(sql: ReturnType<typeof bulkSql>, userId: string, documentIds: number[]) {
  await sql`
    UPDATE "invoiceProcessingJobs" j SET
      "status"=CASE WHEN d."status" IN ('approved','needs_review') THEN 'completed'::invoice_processing_job_status ELSE 'failed'::invoice_processing_job_status END,
      "attempts"=CASE WHEN d."status" NOT IN ('approved','needs_review') AND EXISTS(SELECT 1 FROM "invoiceProcessingAttempts" a WHERE a."documentId"=d."id" AND a."provider"='mistral' AND a."status"='processing') AND (j."batchStateJson" IS NULL OR j."batchStateJson"::jsonb->>'id' LIKE 'submitting:%') THEN j."maxAttempts" ELSE j."attempts" END,
      "lastError"=CASE WHEN EXISTS(SELECT 1 FROM "invoiceProcessingAttempts" a WHERE a."documentId"=d."id" AND a."provider"='mistral' AND a."status"='processing') THEN 'Provider completion is unknown after interruption; review before manually retrying' ELSE j."lastError" END,
      "lockedAt"=NULL,"availableAt"=now(),"updatedAt"=now()
    FROM "invoiceDocuments" d
    WHERE j."documentId"=d."id" AND d."clerkUserId"=${userId} AND d."id"=ANY(${documentIds}::int[])
      AND j."status"='processing' AND j."lockedAt"<now()-interval '10 minutes'
  `;
  await sql`
    UPDATE "invoiceDocuments" d SET "status"='failed',"validationStatus"='failed',"updatedAt"=now(),
      "warningsJson"='["Obdelava je bila prekinjena. Ponovno zaženite OCR."]'
    FROM "invoiceProcessingJobs" j
    WHERE j."documentId"=d."id" AND d."clerkUserId"=${userId} AND d."id"=ANY(${documentIds}::int[])
      AND j."status"='failed' AND j."attempts">=j."maxAttempts" AND d."status" IN ('queued','processing')
  `;
  await sql`
    UPDATE "invoiceDeliveryJobs" j SET "status"='failed',"lockedAt"=NULL,"availableAt"=now(),
      "lastError"='Delivery interrupted; retrying with the same idempotency key',"updatedAt"=now()
    FROM "invoiceDocuments" d
    WHERE j."documentId"=d."id" AND d."clerkUserId"=${userId} AND d."id"=ANY(${documentIds}::int[])
      AND j."status"='processing' AND j."lockedAt"<now()-interval '10 minutes'
  `;
}

function uniqueIds(values: number[] | undefined) {
  return [...new Set((values ?? []).filter((value) => Number.isSafeInteger(value) && value > 0))];
}

function claimKick(key: string, minIntervalMs: number) {
  const now = Date.now();
  if ((recentKicks.get(key) ?? 0) + minIntervalMs > now) return false;
  recentKicks.set(key, now);
  return true;
}

function timestampMs(value: unknown) {
  if (value == null || value === "") return null;
  const time = value instanceof Date ? value.getTime() : new Date(String(value)).getTime();
  return Number.isFinite(time) ? time : null;
}
