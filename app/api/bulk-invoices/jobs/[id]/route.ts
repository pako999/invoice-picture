import { NextResponse } from "next/server";
import { workspaceAuth as auth } from "@/lib/workspace";
import { bulkSql } from "@/lib/bulk-invoices/service";
import { bulkJobNeedsKick, kickUserInvoiceWork } from "@/lib/invoice-intelligence/kick";
export const maxDuration = 300;
export async function GET(_req: Request,{params}:{params:Promise<{id:string}>}) {
  const { userId, getToken } = await auth();
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const id=Number((await params).id); if(!Number.isInteger(id)) return NextResponse.json({error:"Invalid id"},{status:400});
  const sql=bulkSql();
  const jobs=await sql`
    SELECT "id","filename","byteSize","status","stage","pageCount","ocrNextPage","classifyCursor","rangesJson",
           "boundaryReviewRequired","totalInvoices","processedInvoices","lastError","createdAt","updatedAt","completedAt","deliveryMode","lockedAt"
    FROM "bulkInvoiceJobs" WHERE "id"=${id} AND "clerkUserId"=${userId} LIMIT 1
  `;
  if(!jobs.length)return NextResponse.json({error:"Not found"},{status:404});
  const groups=await sql`
    SELECT g."groupIndex",g."startPage",g."endPage",g."boundaryConfidenceBps",g."needsBoundaryReview",
           g."status",g."deliveryStatus",g."deliveryError",g."documentId",
           (g."objectKey" IS NOT NULL) AS "hasPreview",
           d."status" AS "documentStatus",d."validationStatus",d."overallConfidenceBps",d."filename" AS "documentFilename",
           dj."status" AS "structuredDeliveryStatus",dj."lastError" AS "structuredDeliveryError",
           dj."attempts" AS "structuredDeliveryAttempts",dj."maxAttempts" AS "structuredDeliveryMaxAttempts"
    FROM "bulkInvoiceGroups" g
    LEFT JOIN "invoiceDocuments" d ON d."id"=g."documentId"
    LEFT JOIN "invoiceDeliveryJobs" dj ON dj."documentId"=d."id"
    WHERE g."jobId"=${id} ORDER BY g."groupIndex"
  `;
  const job:any=jobs[0];
  if (bulkJobNeedsKick(job) || groups.some((group: { deliveryStatus?: string; structuredDeliveryStatus?: string; structuredDeliveryAttempts?: number; structuredDeliveryMaxAttempts?: number }) =>
    (["pending", "sending"].includes(String(group.deliveryStatus ?? "")) && !["boundary_review", "quota_wait", "failed"].includes(String(job.stage)))
    || ["queued", "processing"].includes(String(group.structuredDeliveryStatus ?? ""))
    || (group.structuredDeliveryStatus === "failed" && Number(group.structuredDeliveryAttempts ?? 0) < Number(group.structuredDeliveryMaxAttempts ?? 0))
  )) {
    kickUserInvoiceWork({ userId, token: await getToken(), bulkJobIds: [id] });
  }
  return NextResponse.json({
    job:{...job,ranges:parse(job.rangesJson),rangesJson:undefined,lockedAt:undefined},
    groups
  },{headers:{"Cache-Control":"no-store"}});
}
function parse(v:any){if(!v)return null;try{return JSON.parse(String(v));}catch{return null;}}
