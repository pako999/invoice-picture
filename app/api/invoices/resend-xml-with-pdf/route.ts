import { NextResponse } from "next/server";
import { workspaceAuth as auth } from "@/lib/workspace";
import { resendTodaysXmlDeliveriesWithOriginal } from "@/lib/invoice-intelligence/delivery";

export const maxDuration = 300;

/** Signed-in user only: resend today's XML e-mails that went out without the
 * original PDF. Each invoice is resent at most once. */
export async function POST() {
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const result = await resendTodaysXmlDeliveriesWithOriginal(userId);
  return NextResponse.json(result, { headers: { "Cache-Control": "no-store" } });
}
