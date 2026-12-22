import { NextResponse } from "next/server";
import { workspaceAuth as auth } from "@/lib/workspace";
import { bulkSql } from "@/lib/bulk-invoices/service";
import { bulkJobNeedsKick, kickUserInvoiceWork } from "@/lib/invoice-intelligence/kick";
export const maxDuration = 300;
export async function GET() {
  const { userId, getToken } = await auth();
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const sql = bulkSql();
  const rows = await sql`
    SELECT j."id",j."filename",j."byteSize",j."status",j."stage",j."pageCount",j."ocrNextPage",
           j."boundaryReviewRequired",j."totalInvoices",j."processedInvoices",j."lastError",j."createdAt",j."updatedAt",j."completedAt",
           j."deliveryMode",j."lockedAt",
           count(g."id") FILTER (WHERE
             (j."deliveryMode" IN ('email_ocr','split_pdf_email') AND g."deliveryStatus"='completed') OR
             (j."deliveryMode" IN ('xml_email','xml_zip_email','api_json') AND dj."status"='completed')
           )::int AS "deliveredInvoices",
           count(g."id") FILTER (WHERE
             (j."deliveryMode" IN ('email_ocr','split_pdf_email') AND g."deliveryStatus"='failed') OR
             (j."deliveryMode" IN ('xml_email','xml_zip_email','api_json') AND dj."status"='failed')
           )::int AS "failedDeliveries",
           count(g."id") FILTER (WHERE
             (j."deliveryMode" IN ('email_ocr','split_pdf_email') AND g."deliveryStatus" IN ('pending','sending')) OR
             (j."deliveryMode" IN ('xml_email','xml_zip_email','api_json') AND d."status"='approved' AND (
               COALESCE(dj."status",'queued') IN ('queued','processing')
               OR (dj."status"='failed' AND dj."attempts"<dj."maxAttempts")
             ))
           )::int AS "pendingDeliveries",
           count(g."id") FILTER (WHERE j."deliveryMode" IN ('xml_email','xml_zip_email','api_json') AND d."status" IS DISTINCT FROM 'approved')::int AS "awaitingApproval"
    FROM "bulkInvoiceJobs" j
    LEFT JOIN "bulkInvoiceGroups" g ON g."jobId"=j."id"
    LEFT JOIN "invoiceDocuments" d ON d."id"=g."documentId"
    LEFT JOIN "invoiceDeliveryJobs" dj ON dj."documentId"=d."id"
    WHERE j."clerkUserId"=${userId}
    GROUP BY j."id"
    ORDER BY j."createdAt" DESC LIMIT 100
  `;
  const activeIds = rows.filter((row) => bulkJobNeedsKick(row) || Number(row.pendingDeliveries) > 0).map((row) => Number(row.id));
  if (activeIds.length) kickUserInvoiceWork({ userId, token: await getToken(), bulkJobIds: activeIds });
  return NextResponse.json({ jobs: rows.map(({ lockedAt: _lockedAt, ...job }) => job) }, { headers: { "Cache-Control": "no-store" } });
}
