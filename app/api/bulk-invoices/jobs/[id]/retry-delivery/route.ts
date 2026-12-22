import { NextResponse } from "next/server";
import { workspaceAuth as auth } from "@/lib/workspace";
import { bulkSql } from "@/lib/bulk-invoices/service";
import { dispatchBulkJob } from "@/lib/bulk-invoices/dispatch";
import { kickUserInvoiceWork } from "@/lib/invoice-intelligence/kick";

export const maxDuration = 300;

export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { userId, getToken } = await auth();
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const jobId = Number((await params).id);
  if (!Number.isInteger(jobId) || jobId <= 0) return NextResponse.json({ error: "Invalid id" }, { status: 400 });

  const sql = bulkSql();
  const jobs = await sql`SELECT "id","deliveryMode" FROM "bulkInvoiceJobs" WHERE "id"=${jobId} AND "clerkUserId"=${userId} LIMIT 1`;
  if (!jobs.length) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const retried = await sql`
    UPDATE "bulkInvoiceGroups"
    SET "deliveryStatus"='pending',"deliveryError"=NULL,"updatedAt"=now()
    WHERE "jobId"=${jobId} AND "deliveryStatus"='failed'
      AND (${String(jobs[0].deliveryMode)}='split_pdf_email' OR "documentId" IS NOT NULL)
    RETURNING "id"
  `;
  const structuredRetried = await sql`
    UPDATE "invoiceDeliveryJobs" dj
    SET "status"='queued',"attempts"=0,"availableAt"=now(),"lockedAt"=NULL,"lastError"=NULL,"updatedAt"=now()
    FROM "invoiceDocuments" d
    WHERE dj."documentId"=d."id" AND d."bulkJobId"=${jobId} AND dj."status"='failed'
    RETURNING dj."id"
  `;
  if (!retried.length && !structuredRetried.length) return NextResponse.json({ error: "No failed deliveries to retry" }, { status: 409 });

  if (retried.length) await sql`
    UPDATE "bulkInvoiceJobs"
    SET "status"='processing',"stage"='extract',"lockedAt"=NULL,"lastError"=NULL,"completedAt"=NULL,"updatedAt"=now()
    WHERE "id"=${jobId}
  `;
  const token = await getToken();
  if (retried.length && token) dispatchBulkJob(jobId, userId, token);
  if (structuredRetried.length) kickUserInvoiceWork({ userId, token, bulkJobIds: [jobId] });
  return NextResponse.json({ success: true, retried: retried.length + structuredRetried.length });
}
