import { DocumentBatchPending, parseDocumentBatchState } from "./document-batch";
import { withProviderContext } from "./provider-usage";
import { ProviderRequestError, reservationWasRejected, mayRetryProviderError } from "./provider-errors";
import { mistralOcrModel } from "./mistral-config";
import { and, asc, eq, inArray, lt, lte, ne } from "drizzle-orm";
import { getDb } from "@/lib/db";
import {
  invoiceAuditLogs,
  invoiceDocuments,
  invoiceDuplicateRelations,
  invoices,
  invoiceFieldEvidence,
  invoiceLineItems,
  invoiceProcessingAttempts,
  invoiceProcessingJobs,
  invoiceValidationResults,
  invoiceVatBreakdown,
  supplierMappings,
} from "@/lib/schema";
import { azureConfigured, criticalCount, readDeterministically, readWithAzure, readWithMistral } from "./providers";
import {
  azureAllowedForInput,
  createOcrRunBudget,
  estimateSourcePages,
  getOcrSafetyConfig,
  isPdfInput,
  OcrRunBudgetError,
  OcrSafetyQuotaError,
  providerReservationPages,
  releaseUnusedOcrProviderBudget,
  reserveOcrProviderBudget,
  type OcrProviderBudgetReservation,
  type OcrRunBudget,
} from "./safety";
import { getOcrUsageSummary, OcrCommercialQuotaError } from "./quota";
import { normalizedInvoiceSchema, type NormalizedInvoice, type ReaderResult, type ValidationResult } from "./types";
import { normalizeInvoiceValues, validateInvoice } from "./validation";
import { queueInvoiceDelivery } from "./delivery";
import { measureInvoiceStage } from "./timing";
import { traceInvoiceStage, emitInvoiceTrace } from "./trace";

const CRITICAL_FIELDS = [
  "supplier.name",
  "supplier.vatNumber",
  "invoiceNumber",
  "issueDate",
  "currency",
  "totals.netAmount",
  "totals.vatAmount",
  "totals.grossAmount",
] as const;

export async function processInvoiceDocument(documentId: number, runBudget?: OcrRunBudget, batchJob?: { id: number; batchStateJson: string | null }) {
  const db = getDb();
  const [document] = await db.select().from(invoiceDocuments).where(eq(invoiceDocuments.id, documentId)).limit(1);
  if (!document) throw new Error("Invoice document not found");
  if (!document.originalBase64) {
    if (document.storageObjectKey && document.bulkJobId != null) {
      throw new Error("Storage-backed bulk invoice documents are processed by the bulk extraction pipeline");
    }
    throw new Error("Invoice source content is unavailable");
  }

  await db.update(invoiceDocuments).set({ status: "processing", processingStartedAt: new Date(), updatedAt: new Date() }).where(eq(invoiceDocuments.id, documentId));

  const input = { base64: document.originalBase64, mimeType: document.mimeType, filename: document.filename };
  const safety = getOcrSafetyConfig();
  const estimatedPages = estimateSourcePages(input);
  const batchState = batchJob ? parseDocumentBatchState(batchJob.batchStateJson) : null;
  let reservedProviderPages = batchState?.pages ?? providerReservationPages(input);
  let reservationCreatedThisRun = false;
  let result: ReaderResult | null = null;
  let validation: ValidationResult | null = null;
  let mistralError: unknown = null;
  let mistralReservation: OcrProviderBudgetReservation | null = null;

  const deterministic = await recordAttempt(documentId, "deterministic", "deterministic-v1", async () => traceInvoiceStage("parse", document.byteSize, { document_id: documentId, operation: "deterministic_reader" }, () => readDeterministically(input)));
  if (deterministic) {
    deterministic.invoice = await applySupplierMappings(document.clerkUserId, deterministic.invoice);
    validation = validateInvoice(deterministic.invoice);
    if ((deterministic.model === "xml-parser-v1" || deterministic.model === "hybrid-pdf-xml-v1") && validation.status === "valid") result = deterministic;
  }

  if (!result) {
    try {
      if (!batchState && isPdfInput(input) && estimatedPages == null) {
        const usage = await getOcrUsageSummary(document.clerkUserId);
        const remainingDailyPages = Math.max(0, usage.dailyPageLimit - usage.dayPages);
        reservedProviderPages = Math.max(1, Math.min(
          safety.maxPagesPerDocument,
          usage.remainingPages,
          remainingDailyPages,
          runBudget?.remainingPages ?? safety.maxPagesPerCron,
        ));
      }
      mistralReservation = batchState?.reservation ?? await reserveOcrProviderBudget({ clerkUserId: document.clerkUserId, provider: "mistral", pages: reservedProviderPages, runBudget, ...(batchJob ? { costPerPageMicros: 2500 } : {}) });
      reservationCreatedThisRun = !batchState;
      result = await recordAttempt(documentId, "mistral", mistralOcrModel(), async () => withProviderContext({ clerkUserId: document.clerkUserId, documentId }, () => readWithMistral(input, reservedProviderPages, batchJob ? { jobId: batchJob.id, pages: reservedProviderPages, reservation: mistralReservation! } : undefined)));
      if (result) {
        await releaseUnusedOcrProviderBudget({ reservation: mistralReservation, pages: Number.isFinite(result.pagesProcessed) ? Math.max(0, reservedProviderPages - result.pagesProcessed) : 0, runBudget: reservationCreatedThisRun ? runBudget : undefined });
        mistralReservation = null;
        result.invoice = await applySupplierMappings(document.clerkUserId, result.invoice);
        validation = validateInvoice(result.invoice);
        const wasHardCapped = isPdfInput(input) && (
          (estimatedPages != null && estimatedPages > safety.maxPagesPerDocument) ||
          (estimatedPages == null && result.pagesProcessed >= reservedProviderPages)
        );
        if (wasHardCapped) {
          const warning = estimatedPages == null && reservedProviderPages < safety.maxPagesPerDocument
            ? `OCR processed up to the first ${reservedProviderPages} pages allowed by the remaining OCR quota. Verify whether the document has additional pages.`
            : `OCR processed the first ${safety.maxPagesPerDocument} pages because the document exceeds the technical PDF limit. Verify the remaining pages manually.`;
          result.invoice.warnings.push(warning);
          validation = { ...validation, status: "needs_review", warnings: [...validation.warnings, warning] };
        }
      }
    } catch (error) {
      if (error instanceof DocumentBatchPending) throw error;
      if (mistralReservation && reservationWasRejected(error)) {
        await releaseUnusedOcrProviderBudget({ reservation: mistralReservation, pages: reservedProviderPages, runBudget: reservationCreatedThisRun ? runBudget : undefined })
          .catch((releaseError) => console.error("[invoice-ocr] Failed to release unused Mistral reservation", releaseError));
        mistralReservation = null;
      }
      if (error instanceof OcrCommercialQuotaError) throw error;
      if (isSafetyDeferral(error)) throw error;
      if (error instanceof ProviderRequestError && error.acceptance === "unknown") throw error;
      mistralError = error;
    }
  }

  const mistralLow = result?.provider === "mistral" && !criticalConfidencePasses(result);
  const mistralInvalid = validation?.status === "failed";
  if (azureConfigured() && azureAllowedForInput(input) && (!result || mistralLow || mistralInvalid)) {
    try {
      const azureReservation = await reserveOcrProviderBudget({ clerkUserId: document.clerkUserId, provider: "azure", pages: reservedProviderPages, runBudget });
      const azure = await recordAttempt(documentId, "azure", process.env.AZURE_DOCUMENT_INTELLIGENCE_MODEL || "prebuilt-invoice", async () => readWithAzure(input));
      if (azure) {
        await releaseUnusedOcrProviderBudget({ reservation: azureReservation, pages: Number.isFinite(azure.pagesProcessed) ? Math.max(0, reservedProviderPages - azure.pagesProcessed) : 0, runBudget });
        azure.invoice = await applySupplierMappings(document.clerkUserId, azure.invoice);
        const azureValidation = validateInvoice(azure.invoice);
        if (!result) {
          result = azure;
          validation = azureValidation;
        } else {
          const decision = compareResults(result, validation!, azure, azureValidation);
          result = decision.result;
          validation = decision.validation;
          if (decision.conflict) {
            result.invoice.warnings.push("Mistral and Azure disagree on one or more critical fields; manual review required.");
            validation = { ...validation, status: "needs_review", warnings: [...validation.warnings, "OCR providers disagree on critical fields"] };
          }
        }
      }
    } catch (error) {
      if (error instanceof OcrCommercialQuotaError) throw error;
      if (isSafetyDeferral(error)) throw error;
      if (!result && mistralError) throw new Error(`Mistral failed: ${messageOf(mistralError)}; Azure failed: ${messageOf(error)}`);
    }
  }

  if (!result || !validation) {
    const reason = mistralError ? messageOf(mistralError) : "No invoice reader produced a usable result";
    await db.update(invoiceDocuments).set({ status: "failed", validationStatus: "failed", warningsJson: JSON.stringify([reason]), processedAt: new Date(), updatedAt: new Date() }).where(eq(invoiceDocuments.id, documentId));
    if (mistralError) throw mistralError;
    throw new Error(reason);
  }

  result.invoice = normalizeInvoiceValues(result.invoice);
  const duplicates = await measureInvoiceStage("duplicate_check", { documentId }, () => detectDuplicates(documentId, document.clerkUserId, document.sha256, result.invoice));
  if (duplicates.length) validation = { ...validation, status: "needs_review", warnings: [...validation.warnings, "Possible duplicate invoice detected"] };

  const autoApprove = validation.status === "valid" && duplicates.length === 0 && requiredFieldsPresent(result.invoice) && criticalConfidencePasses(result);
  const finalStatus = autoApprove ? "approved" : "needs_review";
  result.invoice.validationStatus = autoApprove ? "valid" : "needs_review";

  const persistenceStarted = performance.now();
  await traceInvoiceStage("db_write", document.byteSize, { document_id: documentId, operation: "result_detail_tables" }, () => persistResult(documentId, result!, validation!, autoApprove));
  await traceInvoiceStage("db_write", document.byteSize, { document_id: documentId, operation: "usable_document_result" }, () => db.update(invoiceDocuments).set({
    status: finalStatus,
    documentType: result.invoice.documentType,
    documentLanguage: result.invoice.documentLanguage,
    provider: result.provider,
    model: result.model,
    rawText: result.rawText,
    rawProviderResponse: JSON.stringify(result.rawResponse),
    normalizedJson: JSON.stringify(result.invoice),
    approvedJson: autoApprove ? JSON.stringify(result.invoice) : null,
    overallConfidenceBps: result.invoice.confidence.overall == null ? null : Math.round(result.invoice.confidence.overall * 10_000),
    validationStatus: autoApprove ? "valid" : "needs_review",
    warningsJson: JSON.stringify([...result.invoice.warnings, ...validation.warnings, ...validation.errors]),
    processingCostMicros: result.costMicros,
    processedAt: new Date(),
    approvedAt: autoApprove ? new Date() : null,
    updatedAt: new Date(),
  }).where(eq(invoiceDocuments.id, documentId)));
  emitInvoiceTrace("end_to_end", document.byteSize, Date.now() - document.createdAt.getTime(), { document_id: documentId, boundary: "document_created_to_usable_result_persisted", includes_browser_upload: false });

  console.info("invoice_stage_timing", { stage: "persist_result", documentId, ok: true, durationMs: Math.round(performance.now() - persistenceStarted) });

  await db.insert(invoiceAuditLogs).values({
    documentId,
    clerkUserId: document.clerkUserId,
    action: autoApprove ? "auto_approved" : "sent_to_review",
    metadataJson: JSON.stringify({ provider: result.provider, model: result.model, duplicates: duplicates.length, estimatedPages, safetyPageCap: safety.maxPagesPerDocument }),
  });

  // Delivery is separate: never repeat OCR because sending failed.
  if (autoApprove) {
    try { await queueInvoiceDelivery(documentId); }
    catch (error) { console.error("invoice_auto_delivery_enqueue_failed", { documentId, error: String(error) }); }
  }
  return { status: finalStatus, provider: result.provider, validation, duplicates };
}

export async function runQueuedInvoiceJobs(limit = 3, documentId?: number) {
  const db = getDb();
  const now = new Date();
  const safety = getOcrSafetyConfig();
  const safeDocumentLimit = Math.max(1, Math.min(limit, safety.maxDocumentsPerCron));
  const runBudget = createOcrRunBudget();
  const jobs = await db.select().from(invoiceProcessingJobs)
    .where(and(
      documentId === undefined ? undefined : eq(invoiceProcessingJobs.documentId, documentId),
      inArray(invoiceProcessingJobs.status, ["queued", "failed"]),
      lte(invoiceProcessingJobs.availableAt, now),
      // Exclude exhausted jobs BEFORE LIMIT so they cannot starve new uploads.
      lt(invoiceProcessingJobs.attempts, invoiceProcessingJobs.maxAttempts),
      lt(invoiceProcessingJobs.attempts, 2),
    ))
    .orderBy(asc(invoiceProcessingJobs.availableAt))
    .limit(safeDocumentLimit);

  const results: Array<{ jobId: number; documentId: number; ok: boolean; error?: string; deferred?: boolean; retryInMs?: number }> = [];
  for (const job of jobs) {
    const maxAttempts = Math.min(job.maxAttempts, 2);
    if (job.attempts >= maxAttempts) continue;
    const [locked] = await db.update(invoiceProcessingJobs).set({
      status: "processing",
      lockedAt: new Date(),
      attempts: job.attempts + 1,
      maxAttempts,
      updatedAt: new Date(),
    }).where(and(
      eq(invoiceProcessingJobs.id, job.id),
      inArray(invoiceProcessingJobs.status, ["queued", "failed"]),
      lt(invoiceProcessingJobs.attempts, invoiceProcessingJobs.maxAttempts),
      lte(invoiceProcessingJobs.availableAt, new Date()),
      eq(invoiceProcessingJobs.attempts, job.attempts),
    )).returning({ id: invoiceProcessingJobs.id });
    if (!locked) continue;

    console.info("invoice_stage_timing", {
      stage: "queue_wait", documentId: job.documentId, jobId: job.id,
      // Includes intentional retry delays. Compare with availableAt for scheduler lag.
      durationMs: Math.max(0, Date.now() - job.createdAt.getTime()),
      schedulerLagMs: Math.max(0, Date.now() - Math.max(job.createdAt.getTime(), job.availableAt.getTime())),
      attempt: job.attempts + 1,
    });

    try {
      await measureInvoiceStage("document_processing", { documentId: job.documentId, jobId: job.id }, () => processInvoiceDocument(job.documentId, runBudget, job.preferBatch ? { id: job.id, batchStateJson: job.batchStateJson } : undefined));
      await db.update(invoiceProcessingJobs).set({ status: "completed", lastError: null, lockedAt: null, updatedAt: new Date() }).where(eq(invoiceProcessingJobs.id, job.id));
      results.push({ jobId: job.id, documentId: job.documentId, ok: true });
    } catch (error) {
      if (error instanceof DocumentBatchPending) {
        await db.update(invoiceProcessingJobs).set({status:"queued",attempts:job.attempts,lockedAt:null,availableAt:new Date(Date.now()+error.retryInMs),updatedAt:new Date()}).where(eq(invoiceProcessingJobs.id,job.id));
        await db.update(invoiceDocuments).set({status:"queued",validationStatus:"pending",updatedAt:new Date()}).where(eq(invoiceDocuments.id,job.documentId));
        results.push({jobId:job.id,documentId:job.documentId,ok:false,deferred:true,retryInMs:error.retryInMs});
        continue;
      }
      if (error instanceof OcrCommercialQuotaError) {
        const message = messageOf(error).slice(0, 2000);
        await db.update(invoiceProcessingJobs).set({
          status: "failed",
          attempts: job.maxAttempts,
          lastError: message,
          lockedAt: null,
          availableAt: new Date(),
          updatedAt: new Date(),
        }).where(eq(invoiceProcessingJobs.id, job.id));
        await db.update(invoiceDocuments).set({
          status: "failed",
          validationStatus: "failed",
          warningsJson: JSON.stringify([message]),
          processedAt: new Date(),
          updatedAt: new Date(),
        }).where(eq(invoiceDocuments.id, job.documentId));
        await markSourceInvoiceFailed(job.documentId, message);
        await db.insert(invoiceAuditLogs).values({
          documentId: job.documentId,
          clerkUserId: (await db.select({ clerkUserId: invoiceDocuments.clerkUserId }).from(invoiceDocuments).where(eq(invoiceDocuments.id, job.documentId)).limit(1))[0]?.clerkUserId ?? "unknown",
          action: "ocr_plan_limit_reached",
          metadataJson: JSON.stringify({ quotaType: error.quotaType, limit: error.limit, plan: error.plan }),
        });
        results.push({ jobId: job.id, documentId: job.documentId, ok: false, error: message });
        continue;
      }

      if (isSafetyDeferral(error)) {
        const delayMinutes = error instanceof OcrRunBudgetError ? 2 : 60;
        await db.update(invoiceProcessingJobs).set({
          status: "queued",
          attempts: job.attempts,
          lastError: messageOf(error).slice(0, 2000),
          lockedAt: null,
          availableAt: new Date(Date.now() + delayMinutes * 60_000),
          updatedAt: new Date(),
        }).where(eq(invoiceProcessingJobs.id, job.id));
        await db.update(invoiceDocuments).set({
          status: "queued",
          validationStatus: "pending",
          warningsJson: JSON.stringify([messageOf(error)]),
          updatedAt: new Date(),
        }).where(eq(invoiceDocuments.id, job.documentId));
        results.push({ jobId: job.id, documentId: job.documentId, ok: false, deferred: true, retryInMs: delayMinutes * 60_000, error: messageOf(error) });
        break;
      }

      const attempt = job.attempts + 1;
      const retryable = mayRetryProviderError(error, attempt);
      const retryInMs = error instanceof ProviderRequestError ? Math.max(1000, error.retryAfterMs) : 0;
      const message = messageOf(error).slice(0, 2000);
      await db.update(invoiceProcessingJobs).set({
        status: retryable ? "queued" : "failed",
        lastError: message,
        lockedAt: null,
        attempts: retryable ? attempt : maxAttempts,
        availableAt: new Date(Date.now() + retryInMs),
        updatedAt: new Date(),
      }).where(eq(invoiceProcessingJobs.id, job.id));
      if (retryable) await db.update(invoiceDocuments).set({ status: "queued", validationStatus: "pending", processedAt: null, updatedAt: new Date() }).where(eq(invoiceDocuments.id, job.documentId));
      if (!retryable || attempt >= maxAttempts) {
        await db.update(invoiceDocuments).set({
          status: "failed",
          validationStatus: "failed",
          warningsJson: JSON.stringify([message]),
          processedAt: new Date(),
          updatedAt: new Date(),
        }).where(eq(invoiceDocuments.id, job.documentId));
        await markSourceInvoiceFailed(job.documentId, message);
      }
      results.push({ jobId: job.id, documentId: job.documentId, ok: false, error: message, ...(retryable ? { retryInMs } : {}) });
    }
  }
  return results;
}

async function markSourceInvoiceFailed(documentId: number, technicalMessage: string) {
  const db = getDb();
  const [document] = await db.select({ sourceInvoiceId: invoiceDocuments.sourceInvoiceId })
    .from(invoiceDocuments)
    .where(eq(invoiceDocuments.id, documentId))
    .limit(1);
  if (!document?.sourceInvoiceId) return;

  const errorMessage = /(?:429|rate limit)/i.test(technicalMessage)
    ? "OCR storitev je trenutno preobremenjena. Samodejni poskusi so bili izčrpani; izberite Ponovno obdelaj."
    : `OCR obdelava ni uspela: ${technicalMessage}`.slice(0, 2000);

  await db.update(invoices).set({
    status: "failed",
    errorMessage,
  }).where(eq(invoices.id, document.sourceInvoiceId));
}

async function recordAttempt<T extends ReaderResult | null>(documentId: number, provider: "deterministic" | "mistral" | "azure", model: string, fn: () => Promise<T>): Promise<T> {
  const db = getDb();
  const started = Date.now();
  const [attempt] = await db.insert(invoiceProcessingAttempts).values({ documentId, provider, model, status: "processing" }).returning({ id: invoiceProcessingAttempts.id });
  try {
    const result = await measureInvoiceStage(`reader_${provider}`, { documentId, model }, fn);
    await db.update(invoiceProcessingAttempts).set({
      status: result ? "succeeded" : "skipped",
      durationMs: Date.now() - started,
      pagesProcessed: result?.pagesProcessed ?? null,
      costMicros: result?.costMicros ?? null,
      completedAt: new Date(),
    }).where(eq(invoiceProcessingAttempts.id, attempt.id));
    return result;
  } catch (error) {
    await db.update(invoiceProcessingAttempts).set({ status: error instanceof DocumentBatchPending ? "skipped" : "failed", errorMessage: messageOf(error).slice(0, 2000), durationMs: Date.now() - started, completedAt: new Date() }).where(eq(invoiceProcessingAttempts.id, attempt.id));
    throw error;
  }
}

async function persistResult(documentId: number, result: ReaderResult, validation: ValidationResult, autoApprove: boolean) {
  const db = getDb();
  const writes: [Parameters<typeof db.batch>[0][number], ...Parameters<typeof db.batch>[0][number][]] = [
    db.delete(invoiceLineItems).where(eq(invoiceLineItems.documentId, documentId)),
    db.delete(invoiceVatBreakdown).where(eq(invoiceVatBreakdown.documentId, documentId)),
    db.delete(invoiceFieldEvidence).where(eq(invoiceFieldEvidence.documentId, documentId)),
  ];

  if (result.invoice.lineItems.length) writes.push(db.insert(invoiceLineItems).values(result.invoice.lineItems.map((item, i) => ({ documentId, position: i, ...item }))));
  if (result.invoice.vatBreakdown.length) writes.push(db.insert(invoiceVatBreakdown).values(result.invoice.vatBreakdown.map((row, i) => ({ documentId, position: i, ...row }))));
  if (result.evidence.length) writes.push(db.insert(invoiceFieldEvidence).values(result.evidence.map((e) => ({
    documentId,
    fieldPath: e.fieldPath,
    valueText: e.valueText,
    pageNumber: e.pageNumber,
    bboxJson: e.bbox == null ? null : JSON.stringify(e.bbox),
    confidenceBps: e.confidence == null ? null : Math.round(e.confidence * 10_000),
    provider: result.provider,
  }))));

  writes.push(db.insert(invoiceValidationResults).values({
    documentId,
    status: autoApprove ? "valid" : validation.status === "failed" ? "needs_review" : validation.status,
    warningsJson: JSON.stringify(validation.warnings),
    errorsJson: JSON.stringify(validation.errors),
    differencesJson: JSON.stringify(validation.differences),
  }));
  await db.batch(writes);
}

async function detectDuplicates(documentId: number, clerkUserId: string, sha256: string, invoice: NormalizedInvoice) {
  const db = getDb();
  // Duplicate matching never needs original file bytes, raw OCR or evidence.
  // Previously SELECT * transferred up to 250 archived PDFs on every upload.
  const candidates = await db.select({
    id: invoiceDocuments.id,
    sha256: invoiceDocuments.sha256,
    normalizedJson: invoiceDocuments.normalizedJson,
  }).from(invoiceDocuments)
    .where(and(eq(invoiceDocuments.clerkUserId, clerkUserId), ne(invoiceDocuments.id, documentId)))
    .limit(250);
  const matches: Array<{ id: number; reason: string }> = [];
  for (const candidate of candidates) {
    let reason: string | null = null;
    if (candidate.sha256 === sha256) reason = "file_checksum";
    else if (candidate.normalizedJson) {
      try {
        const other = normalizedInvoiceSchema.parse(JSON.parse(candidate.normalizedJson));
        const tuple = [invoice.supplier.vatNumber, invoice.invoiceNumber, invoice.issueDate, invoice.totals.grossAmount, invoice.currency];
        const otherTuple = [other.supplier.vatNumber, other.invoiceNumber, other.issueDate, other.totals.grossAmount, other.currency];
        if (tuple.every((v, i) => v != null && v !== "" && v === otherTuple[i])) reason = "supplier_invoice_date_total_currency";
      } catch { /* legacy/bad row: ignore */ }
    }
    if (reason) matches.push({ id: candidate.id, reason });
  }
  for (const match of matches) {
    await db.insert(invoiceDuplicateRelations).values({ documentId, duplicateOfDocumentId: match.id, reason: match.reason }).onConflictDoNothing();
  }
  return matches;
}

function requiredFieldsPresent(invoice: NormalizedInvoice) {
  return criticalCount(invoice) >= 7 && Boolean(invoice.supplier.name && invoice.invoiceNumber && invoice.issueDate && invoice.currency && invoice.totals.netAmount && invoice.totals.vatAmount && invoice.totals.grossAmount);
}

function criticalConfidencePasses(result: ReaderResult) {
  if (result.provider === "deterministic" && (result.model === "xml-parser-v1" || result.model === "hybrid-pdf-xml-v1")) return true;
  const threshold = Number(process.env.INVOICE_CONFIDENCE_THRESHOLD ?? 0.92);
  const evidence = new Map(result.evidence.map((e) => [e.fieldPath, e.confidence]));
  return CRITICAL_FIELDS.every((path) => {
    const value = getPath(result.invoice, path);
    if (value == null || value === "") return false;
    const score = evidence.get(path) ?? result.invoice.confidence.fields[path] ?? result.invoice.confidence.overall ?? 0;
    return score >= threshold;
  });
}

function compareResults(primary: ReaderResult, primaryValidation: ValidationResult, fallback: ReaderResult, fallbackValidation: ValidationResult) {
  const score = (result: ReaderResult, validation: ValidationResult) =>
    (validation.status === "valid" ? 100 : validation.status === "needs_review" ? 40 : 0) + criticalCount(result.invoice) * 4 + (criticalConfidencePasses(result) ? 20 : 0);
  const conflict = CRITICAL_FIELDS.some((path) => {
    const a = getPath(primary.invoice, path);
    const b = getPath(fallback.invoice, path);
    return a != null && b != null && String(a).trim() !== String(b).trim();
  });
  return score(fallback, fallbackValidation) > score(primary, primaryValidation)
    ? { result: fallback, validation: fallbackValidation, conflict }
    : { result: primary, validation: primaryValidation, conflict };
}

async function applySupplierMappings(clerkUserId: string, invoice: NormalizedInvoice) {
  const supplierKey = invoice.supplier.vatNumber || invoice.supplier.name?.toLowerCase().trim();
  if (!supplierKey) return invoice;
  const db = getDb();
  const mappings = await db.select().from(supplierMappings).where(and(eq(supplierMappings.clerkUserId, clerkUserId), eq(supplierMappings.supplierKey, supplierKey)));
  for (const mapping of mappings) setPath(invoice as unknown as Record<string, unknown>, mapping.fieldPath, mapping.correctedValue);
  return invoice;
}

function getPath(obj: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((value, key) => value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined, obj);
}

function setPath(obj: Record<string, unknown>, path: string, value: unknown) {
  const keys = path.split(".");
  let current = obj;
  for (let i = 0; i < keys.length - 1; i += 1) {
    const next = current[keys[i]];
    if (!next || typeof next !== "object") current[keys[i]] = {};
    current = current[keys[i]] as Record<string, unknown>;
  }
  current[keys[keys.length - 1]] = value;
}

function isSafetyDeferral(error: unknown): error is OcrRunBudgetError | OcrSafetyQuotaError {
  return error instanceof OcrRunBudgetError || error instanceof OcrSafetyQuotaError;
}

function messageOf(error: unknown) { return error instanceof Error ? error.message : String(error); }

