import { and, asc, eq } from "drizzle-orm";
import { neon } from "@neondatabase/serverless";
import { getDb } from "@/lib/db";
import { bulkInvoiceJobs, companies, invoiceAuditLogs, invoiceDocuments, invoices } from "@/lib/schema";
import { getResend } from "@/lib/resend";
import { brandedEmail } from "@/lib/email-template";
import { normalizedInvoiceSchema } from "./types";
import { buildInvoiceApiPayload, resolveXmlDelivery } from "./delivery-format";
import { getCompanyDeliverySettings, getDeliverySecret } from "./delivery-settings";
import { createZip } from "@/lib/zip";
import { dispatchInvoiceDelivery } from "./dispatch";
import { BULK_PDF_GATEWAY_URL } from "@/lib/bulk-invoices/config";
import { createProviderFileUrl } from "@/lib/bulk-invoices/provider-file";
import { buildOriginalAttachment } from "./original-attachment";

export async function queuePendingApprovedDeliveries(limit = 100) {
  const sql = rawDb();

  // Self-heal jobs that exhausted retries because older code rejected eSLOG
  // selection for PDF/image sources. After the fallback fix these deliveries
  // are safe to retry and will either forward a real eSLOG or send UBL 2.1.
  await sql`
    UPDATE "invoiceDeliveryJobs" j
    SET "status" = 'queued', "attempts" = 0, "availableAt" = now(),
        "lockedAt" = NULL, "lastError" = NULL, "updatedAt" = now()
    FROM "invoiceDocuments" d
    JOIN "companyDeliverySettings" s
      ON s."companyId" = d."companyId" AND s."clerkUserId" = d."clerkUserId"
    WHERE j."documentId" = d."id"
      AND d."status" = 'approved'
      AND s."mode" = 'xml_email'
      AND s."xmlFormat" = 'eslog_2_0_original'
      AND j."status" = 'failed'
      AND j."lastError" LIKE 'eSLOG 2.0 delivery requires%'
  `;

  const rows = await sql`
    INSERT INTO "invoiceDeliveryJobs" ("documentId", "status", "attempts", "availableAt", "createdAt", "updatedAt")
    SELECT d."id", 'queued', 0, now(), now(), now()
    FROM "invoiceDocuments" d
    JOIN "companyDeliverySettings" s ON s."companyId" = d."companyId" AND s."clerkUserId" = d."clerkUserId"
    LEFT JOIN "invoiceDeliveryJobs" j ON j."documentId" = d."id"
    WHERE d."status" = 'approved'
      AND d."approvedJson" IS NOT NULL
      AND s."mode" IN ('api_json', 'xml_email', 'xml_zip_email')
      AND j."id" IS NULL
    ORDER BY d."approvedAt" ASC NULLS LAST, d."id" ASC
    LIMIT ${Math.max(1, Math.min(500, limit))}
    ON CONFLICT ("documentId") DO NOTHING
    RETURNING "documentId"
  `;
  return rows.length;
}

/** Resend a user's XML e-mails from today (Europe/Ljubljana) that went out
 * before the original PDF was attached. A delivery counts as done once its
 * success audit records `originalAttached`, so each invoice is resent once. */
export async function resendTodaysXmlDeliveriesWithOriginal(clerkUserId: string, limit = 100) {
  const sql = rawDb();
  const rows = await sql`
    UPDATE "invoiceDeliveryJobs" j
    SET "status" = 'queued', "attempts" = 0, "availableAt" = now(),
        "lockedAt" = NULL, "lastError" = NULL, "updatedAt" = now()
    WHERE j."id" IN (
      SELECT j2."id" FROM "invoiceDeliveryJobs" j2
      JOIN "invoiceDocuments" d ON d."id" = j2."documentId"
      JOIN "companyDeliverySettings" s
        ON s."companyId" = d."companyId" AND s."clerkUserId" = d."clerkUserId"
      WHERE j2."status" = 'completed'
      AND d."clerkUserId" = ${clerkUserId}
      AND j2."updatedAt" >= (date_trunc('day', now() AT TIME ZONE 'Europe/Ljubljana') AT TIME ZONE 'Europe/Ljubljana')
      AND d."status" = 'approved'
      AND (d."originalBase64" IS NOT NULL OR d."storageObjectKey" IS NOT NULL)
      AND d."mimeType" NOT ILIKE '%xml%'
      AND s."mode" = 'xml_email'
      AND NOT EXISTS (
        SELECT 1 FROM "invoiceAuditLogs" a
        WHERE a."documentId" = d."id" AND a."action" = 'structured_delivery_success'
          AND a."metadataJson" LIKE '%"originalAttached"%'
      )
      ORDER BY j2."updatedAt" ASC
      LIMIT ${Math.max(1, Math.min(200, limit))}
    )
    RETURNING j."documentId"
  `;
  // Also pick up today's jobs left queued/failed by an interrupted earlier run.
  const pending = await sql`
    SELECT j."documentId" FROM "invoiceDeliveryJobs" j
    JOIN "invoiceDocuments" d ON d."id" = j."documentId"
    WHERE d."clerkUserId" = ${clerkUserId}
      AND j."status" IN ('queued', 'failed') AND j."attempts" < j."maxAttempts"
      AND j."updatedAt" >= (date_trunc('day', now() AT TIME ZONE 'Europe/Ljubljana') AT TIME ZONE 'Europe/Ljubljana')
  `;
  const documentIds = Array.from(new Set([...rows, ...pending].map((row) => Number(row.documentId))));
  return { requeued: rows.length, documentIds };
}

/** Send the given queued delivery jobs now, one by one. */
export async function runDeliveryJobsFor(documentIds: number[]) {
  const results = [];
  for (const documentId of documentIds) {
    await makeJobAvailableNow(documentId);
    results.push(...await runQueuedDeliveryJobs(1, documentId));
  }
  console.log("xml_pdf_resend_finished", { documents: documentIds.length, sent: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).map((r) => ({ documentId: r.documentId, error: r.error })) });
  return results;
}

async function makeJobAvailableNow(documentId: number) {
  const sql = rawDb();
  await sql`UPDATE "invoiceDeliveryJobs" SET "availableAt" = now() WHERE "documentId" = ${documentId} AND "status" IN ('queued', 'failed')`;
}

/** Today's (Europe/Ljubljana) XML e-mail deliveries for a user, with PDF status. */
export async function todaysXmlDeliveryStatus(clerkUserId: string) {
  const sql = rawDb();
  const rows = await sql`
    SELECT j."documentId", j."status", j."lastError", d."filename",
      EXISTS (
        SELECT 1 FROM "invoiceAuditLogs" a
        WHERE a."documentId" = d."id" AND a."action" = 'structured_delivery_success'
          AND a."metadataJson" LIKE '%"originalAttached":true%'
      ) AS "withPdf"
    FROM "invoiceDeliveryJobs" j
    JOIN "invoiceDocuments" d ON d."id" = j."documentId"
    JOIN "companyDeliverySettings" s ON s."companyId" = d."companyId" AND s."clerkUserId" = d."clerkUserId"
    WHERE d."clerkUserId" = ${clerkUserId} AND s."mode" = 'xml_email'
      AND j."updatedAt" >= (date_trunc('day', now() AT TIME ZONE 'Europe/Ljubljana') AT TIME ZONE 'Europe/Ljubljana')
    ORDER BY j."updatedAt" DESC
    LIMIT 200
  `;
  const items = rows.map((r) => ({ documentId: Number(r.documentId), filename: String(r.filename), status: String(r.status), withPdf: Boolean(r.withPdf), error: r.lastError ? String(r.lastError).slice(0, 300) : null }));
  return {
    total: items.length,
    withPdf: items.filter((i) => i.status === "completed" && i.withPdf).length,
    withoutPdf: items.filter((i) => i.status === "completed" && !i.withPdf).length,
    pending: items.filter((i) => i.status === "queued" || i.status === "processing").length,
    failed: items.filter((i) => i.status === "failed"),
  };
}

export async function queueInvoiceDelivery(documentId: number) {
  const sql = rawDb();
  const queued = await sql`
    INSERT INTO "invoiceDeliveryJobs" ("documentId", "status", "attempts", "availableAt", "createdAt", "updatedAt")
    SELECT d."id", 'queued', 0, now(), now(), now()
    FROM "invoiceDocuments" d
    JOIN "companyDeliverySettings" s ON s."companyId"=d."companyId" AND s."clerkUserId"=d."clerkUserId"
    WHERE d."id"=${documentId} AND d."status"='approved' AND d."approvedJson" IS NOT NULL
      AND s."mode" IN ('api_json','xml_email','xml_zip_email')
    ON CONFLICT ("documentId") DO UPDATE SET
      "status" = CASE WHEN "invoiceDeliveryJobs"."status" = 'completed' THEN 'completed' ELSE 'queued' END,
      "availableAt" = CASE WHEN "invoiceDeliveryJobs"."status" = 'completed' THEN "invoiceDeliveryJobs"."availableAt" ELSE now() END,
      "lastError" = CASE WHEN "invoiceDeliveryJobs"."status" = 'completed' THEN "invoiceDeliveryJobs"."lastError" ELSE NULL END,
      "lockedAt" = NULL,
      "updatedAt" = now()
    WHERE "invoiceDeliveryJobs"."status" NOT IN ('processing', 'completed')
    RETURNING "id"
  `;
  if (queued.length) dispatchInvoiceDelivery(documentId);
}

export async function runQueuedDeliveryJobs(limit = 5, targetDocumentId?: number) {
  const sql = rawDb();
  const rows = await sql`
    SELECT "id", "documentId", "attempts", "maxAttempts"
    FROM "invoiceDeliveryJobs"
    WHERE "status" IN ('queued', 'failed') AND "availableAt" <= now() AND "attempts" < "maxAttempts"
      AND (${targetDocumentId === undefined} OR "documentId" = ${targetDocumentId ?? 0})
    ORDER BY "availableAt" ASC
    LIMIT ${Math.max(1, Math.min(20, limit))}
  `;
  const results: Array<{ jobId: number; documentId: number; ok: boolean; error?: string }> = [];
  for (const row of rows) {
    const jobId = Number(row.id);
    const documentId = Number(row.documentId);
    const attempt = Number(row.attempts) + 1;
    const locked = await sql`
      UPDATE "invoiceDeliveryJobs"
      SET "status" = 'processing', "attempts" = ${attempt}, "lockedAt" = now(), "updatedAt" = now()
      WHERE "id" = ${jobId} AND "status" IN ('queued', 'failed')
        AND "availableAt" <= now() AND "attempts" = ${Number(row.attempts)} AND "attempts" < "maxAttempts"
      RETURNING "id"
    `;
    if (!locked.length) continue;
    try {
      await deliverInvoiceDocument(documentId);
      await sql`UPDATE "invoiceDeliveryJobs" SET "status" = 'completed', "lockedAt" = NULL, "lastError" = NULL, "updatedAt" = now() WHERE "id" = ${jobId}`;
      results.push({ jobId, documentId, ok: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const delayMinutes = Math.min(120, 2 ** Math.min(attempt, 7));
      await sql`
        UPDATE "invoiceDeliveryJobs"
        SET "status" = 'failed', "lockedAt" = NULL, "lastError" = ${message.slice(0, 2000)},
            "availableAt" = now() + (${delayMinutes} || ' minutes')::interval, "updatedAt" = now()
        WHERE "id" = ${jobId}
      `;
      await markSourceInvoice(documentId, false, message);
      await audit(documentId, "structured_delivery_failed", { error: message, attempt });
      console.error("structured_delivery_failed", { documentId, attempt, error: message });
      results.push({ jobId, documentId, ok: false, error: message });
    }
  }
  return results;
}

export async function deliverInvoiceDocument(documentId: number) {
  const db = getDb();
  const [document] = await db.select().from(invoiceDocuments).where(eq(invoiceDocuments.id, documentId)).limit(1);
  if (!document) throw new Error("Invoice document not found");
  if (!document.companyId) return { mode: "email_ocr" as const, skipped: true };
  if (!document.approvedJson) throw new Error("Invoice is not approved yet");

  const settings = await getCompanyDeliverySettings(document.companyId, document.clerkUserId);
  if (settings.mode === "email_ocr" || settings.mode === "split_pdf_email") return { mode: settings.mode, skipped: true };
  const invoice = normalizedInvoiceSchema.parse(JSON.parse(document.approvedJson));
  const [company] = await db.select().from(companies)
    .where(and(eq(companies.id, document.companyId), eq(companies.clerkUserId, document.clerkUserId)))
    .limit(1);
  if (!company) throw new Error("Company not found");

  if (settings.mode === "xml_zip_email") {
    const documents = document.bulkJobId
      ? await db.select().from(invoiceDocuments).where(eq(invoiceDocuments.bulkJobId, document.bulkJobId)).orderBy(asc(invoiceDocuments.bulkGroupIndex))
      : [document];
    if (document.bulkJobId) {
      const [job] = await db.select({ totalInvoices: bulkInvoiceJobs.totalInvoices }).from(bulkInvoiceJobs).where(eq(bulkInvoiceJobs.id, document.bulkJobId)).limit(1);
      if (!job || documents.length < job.totalInvoices || documents.some((item) => item.status !== "approved" || !item.approvedJson)) return { mode: settings.mode, waitingForApproval: true };
    }
    if (documents.some((item) => item.status !== "approved" || !item.approvedJson)) return { mode: settings.mode, waitingForApproval: true };
    const entries=documents.map((item,index)=>{const parsed=normalizedInvoiceSchema.parse(JSON.parse(item.approvedJson!));const resolved=resolveXmlDelivery({format:settings.xmlFormat,invoice:parsed,originalBase64:item.originalBase64,originalMimeType:item.mimeType,originalFilename:item.filename});return{name:`${String(index+1).padStart(3,"0")}-${resolved.filename}`,data:resolved.xml};});
    const zip=createZip(entries);
    const result=await getResend().emails.send({from:process.env.RESEND_FROM??"onboarding@resend.dev",to:company.recipientEmail,subject:`ZIP e-računov · ${entries.length} računov`,html:brandedEmail({preheader:`${entries.length} strukturiranih računov v ZIP datoteki`,eyebrow:"Pošlji račun · ZIP",title:"ZIP za skupinski uvoz računov",introHtml:`<p style="margin:0">V priponki je ZIP z <strong>${entries.length} ločenimi XML računi</strong> za skupinski uvoz v E-računi ali drug združljiv računovodski program.</p>`,noticeHtml:"Vsak račun je v ZIP arhivu shranjen kot samostojna UBL/eSLOG XML datoteka."}),attachments:[{filename:`e-racuni-${document.bulkJobId??document.id}.zip`,content:zip.toString("base64"),contentType:"application/zip"}]},{idempotencyKey:`xml-zip/${document.clerkUserId}/${document.bulkJobId??document.id}`});
    if(result.error)throw new Error(`XML ZIP email delivery failed: ${result.error.message}`);
    for(const item of documents){await markSourceInvoice(item.id,true);await audit(item.id,"structured_zip_delivery_success",{mode:settings.mode,bulkJobId:document.bulkJobId,invoices:entries.length,to:company.recipientEmail});}
    return {mode:settings.mode,invoices:entries.length};
  }

  if (settings.mode === "api_json") {
    if (!settings.apiEndpoint) throw new Error("JSON API endpoint is not configured");
    const token = await getDeliverySecret(document.companyId, document.clerkUserId);
    const payload = buildInvoiceApiPayload({
      documentId,
      companyId: document.companyId,
      sourceInvoiceId: document.sourceInvoiceId,
      invoice,
      source: { filename: document.filename, mimeType: document.mimeType, sha256: document.sha256, base64: document.originalBase64, storageObjectKey: document.storageObjectKey },
    });
    const response = await fetch(settings.apiEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "SlikajRacun/1.0",
        "X-SlikajRacun-Event": "invoice.approved",
        "X-SlikajRacun-Document-Id": String(documentId),
        "Idempotency-Key": `invoice-api/${document.clerkUserId}/${documentId}`,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error(`Accounting API rejected invoice (${response.status}): ${(await response.text()).slice(0, 500)}`);
    await markSourceInvoice(documentId, true);
    await audit(documentId, "structured_delivery_success", { mode: settings.mode, endpointHost: new URL(settings.apiEndpoint).hostname });
    return { mode: settings.mode, status: response.status };
  }

  const resolved = resolveXmlDelivery({
    format: settings.xmlFormat,
    invoice,
    originalBase64: document.originalBase64,
    originalMimeType: document.mimeType,
    originalFilename: document.filename,
  });

  // Accounting programs (e.g. e-računi) expect the human-readable invoice next
  // to the structured XML, so attach the original PDF/image whenever we have it.
  const original = await loadOriginalAttachment(document, resolved.filename);

  const formatLabel = resolved.format === "ubl_2_1" ? "UBL 2.1" : "eSLOG 2.0";
  const fallbackNotice = resolved.format === "eslog_2_0"
    ? "eSLOG 2.0 XML je bil pripravljen iz potrjenih podatkov računa oziroma je bil originalni eSLOG posredovan nespremenjen."
    : "UBL 2.1 XML je bil pripravljen iz potrjenih podatkov računa. Originalni dokument ostane shranjen v Pošlji račun.";

  const result = await getResend().emails.send({
    from: process.env.RESEND_FROM ?? "onboarding@resend.dev",
    to: company.recipientEmail,
    subject: `Strukturiran račun ${invoice.invoiceNumber || ""}`.trim(),
    html: brandedEmail({
      preheader: "Strukturiran XML račun",
      eyebrow: "Pošlji račun · XML",
      title: "Strukturiran račun za uvoz",
      introHtml: original
        ? `<p style="margin:0">V priponki je <strong>${formatLabel}</strong> XML za uvoz v računovodski sistem in originalni račun (${original.contentType === "application/pdf" ? "PDF" : "slika"}).</p>`
        : `<p style="margin:0">V priponki je <strong>${formatLabel}</strong> XML za uvoz v računovodski sistem.</p>`,
      noticeHtml: fallbackNotice,
    }),
    attachments: [
      { filename: resolved.filename, content: Buffer.from(resolved.xml, "utf8").toString("base64"), contentType: "application/xml; charset=utf-8" },
      ...(original ? [original] : []),
    ],
  }, { idempotencyKey: `invoice-xml-pdf/${document.clerkUserId}/${documentId}` });
  if (result.error) throw new Error(`XML email delivery failed: ${result.error.message}`);
  await markSourceInvoice(documentId, true);
  await audit(documentId, "structured_delivery_success", {
    mode: settings.mode,
    requestedXmlFormat: settings.xmlFormat,
    xmlFormat: resolved.format,
    fallback: resolved.fallback,
    originalAttached: Boolean(original),
    to: company.recipientEmail,
  });
  return { mode: settings.mode, xmlFormat: resolved.format, fallback: resolved.fallback };
}

async function loadOriginalAttachment(document: typeof invoiceDocuments.$inferSelect, xmlFilename: string) {
  try {
    if (document.originalBase64) {
      return buildOriginalAttachment({ base64: document.originalBase64, mimeType: document.mimeType, filename: document.filename, xmlFilename });
    }
    // Bulk-split invoices keep their PDF in private storage, not in the DB row.
    const secret = process.env.BULK_INTERNAL_SECRET;
    if (document.storageObjectKey && secret) {
      const response = await fetch(createProviderFileUrl(BULK_PDF_GATEWAY_URL, document.storageObjectKey, secret), { signal: AbortSignal.timeout(30_000) });
      if (!response.ok) throw new Error(`storage download failed (${response.status})`);
      const base64 = Buffer.from(await response.arrayBuffer()).toString("base64");
      return buildOriginalAttachment({ base64, mimeType: "application/pdf", filename: document.filename, xmlFilename });
    }
  } catch (error) {
    // The XML is what the accounting program imports; never block it on the PDF.
    console.error("structured_delivery_original_attachment_failed", { documentId: document.id, error: error instanceof Error ? error.message : String(error) });
  }
  return null;
}

async function markSourceInvoice(documentId: number, success: boolean, error?: string) {
  const db = getDb();
  const [doc] = await db.select({ sourceInvoiceId: invoiceDocuments.sourceInvoiceId }).from(invoiceDocuments).where(eq(invoiceDocuments.id, documentId)).limit(1);
  if (!doc?.sourceInvoiceId) return;
  await db.update(invoices).set(success
    ? { status: "sent", sentAt: new Date(), errorMessage: null }
    : { status: "failed", errorMessage: error?.slice(0, 2000) || "Structured delivery failed" })
    .where(eq(invoices.id, doc.sourceInvoiceId));
}

async function audit(documentId: number, action: string, metadata: Record<string, unknown>) {
  const db = getDb();
  const [doc] = await db.select({ clerkUserId: invoiceDocuments.clerkUserId }).from(invoiceDocuments).where(eq(invoiceDocuments.id, documentId)).limit(1);
  if (!doc) return;
  await db.insert(invoiceAuditLogs).values({ documentId, clerkUserId: doc.clerkUserId, action, metadataJson: JSON.stringify(metadata) });
}

function rawDb() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set");
  return neon(process.env.DATABASE_URL);
}

