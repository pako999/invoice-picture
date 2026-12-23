import { after, NextResponse } from "next/server";
import { workspaceAuth as auth } from "@/lib/workspace";
import { resendTodaysXmlDeliveriesWithOriginal, runDeliveryJobsFor, todaysXmlDeliveryStatus } from "@/lib/invoice-intelligence/delivery";

export const maxDuration = 300;

/** Today's XML e-mail deliveries of the signed-in workspace and whether the PDF was attached. */
export async function GET() {
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  return NextResponse.json(await todaysXmlDeliveryStatus(userId), { headers: { "Cache-Control": "no-store" } });
}

/** Signed-in user only: resend today's XML e-mails that went out without the
 * original PDF. Each invoice is resent at most once. Sending runs in the
 * background so a phone browser does not have to keep the request open. */
export async function POST() {
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { requeued, documentIds } = await resendTodaysXmlDeliveriesWithOriginal(userId);
  console.log("xml_pdf_resend_started", { userId, requeued, documents: documentIds.length });
  if (documentIds.length) after(async () => { await runDeliveryJobsFor(documentIds); });
  return NextResponse.json({ requeued, sending: documentIds.length }, { headers: { "Cache-Control": "no-store" } });
}
