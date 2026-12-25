import { NextRequest, NextResponse } from "next/server";
import { Webhook } from "svix";
import { getOrCreateSubscription } from "@/lib/subscription";
import { getDb } from "@/lib/db";
import {
  userSettings,
  subscriptions,
  companies,
  invoices,
  invoiceAuditLogs,
  invoiceDocuments,
  supplierMappings,
} from "@/lib/schema";
import { eq } from "drizzle-orm";
import { getResend } from "@/lib/resend";
import { brandedEmail } from "@/lib/email-template";

type ClerkUser = {
  id: string;
  primary_email_address_id?: string | null;
  email_addresses?: Array<{ id: string; email_address: string }>;
  first_name?: string | null;
  last_name?: string | null;
  created_at?: number | null;
  external_accounts?: Array<{ provider?: string | null }>;
};

type WebhookEvent = { type: string; data: ClerkUser };

function primaryEmailOf(user: ClerkUser): string | null {
  const emails = user.email_addresses ?? [];
  if (emails.length === 0) return null;
  const primary = emails.find((e) => e.id === user.primary_email_address_id);
  return (primary ?? emails[0]).email_address ?? null;
}

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** Notify the site owner that a new account was created. Never throws: a
 *  failed notification must not make Clerk retry the whole webhook. */
async function notifyAdminOfSignup(user: ClerkUser, email: string | null, eventId: string) {
  try {
    const to = process.env.SIGNUP_NOTIFY_EMAIL || "info@posljiracun.si";
    const from = process.env.RESEND_FROM ?? "onboarding@resend.dev";
    const name = [user.first_name, user.last_name].filter(Boolean).join(" ").trim();
    const provider = user.external_accounts?.[0]?.provider?.replace(/^oauth_/, "") || "e-pošta";
    const created = new Date(user.created_at ?? Date.now()).toLocaleString("sl-SI", { timeZone: "Europe/Ljubljana" });
    const row = (l: string, v: string) =>
      `<tr><td style="padding:8px 12px;color:#64748b;border-bottom:1px solid #e2e8f0">${l}</td><td style="padding:8px 12px;font-weight:600;border-bottom:1px solid #e2e8f0">${esc(v)}</td></tr>`;
    const details = `${row("E-pošta", email ?? "ni podana")}${row("Ime", name || "ni podano")}${row("Prijava prek", provider)}${row("Čas registracije", created)}${row("Clerk uporabnik", user.id)}`;
    const res = await getResend().emails.send(
      {
        from,
        to,
        ...(email ? { replyTo: email } : {}),
        subject: `Nov uporabnik – ${email ?? user.id}`,
        html: brandedEmail({
          preheader: `Nov uporabnik: ${esc(email ?? user.id)}`,
          eyebrow: "Administrativno obvestilo",
          title: "Nova registracija",
          introHtml: "<p style=\"margin:0\">V aplikaciji Pošlji račun se je registriral nov uporabnik.</p>",
          contentHtml: `<table style="width:100%;border-collapse:collapse;background:#f8fafc;border:1px solid #e2e8f0;margin:20px 0">${details}</table>`,
          cta: { label: "Odpri administracijo", url: `https://www.posljiracun.si/admin/subscriptions${email ? `?email=${encodeURIComponent(email)}` : ""}` },
        }),
      },
      // Clerk/Svix retries reuse the same svix-id, so this prevents duplicates.
      { idempotencyKey: `signup-notify/${eventId}` },
    );
    if (res.error) console.warn("[clerk-webhook] signup notification failed:", res.error.message);
  } catch (e) {
    console.warn("[clerk-webhook] signup notification failed:", e instanceof Error ? e.message : "unknown");
  }
}

export async function POST(req: NextRequest) {
  const secret = process.env.CLERK_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "CLERK_WEBHOOK_SECRET not set" }, { status: 500 });

  const svixId = req.headers.get("svix-id");
  const svixTimestamp = req.headers.get("svix-timestamp");
  const svixSignature = req.headers.get("svix-signature");
  if (!svixId || !svixTimestamp || !svixSignature) return NextResponse.json({ error: "Missing Svix headers" }, { status: 400 });

  const body = await req.text();
  let event: WebhookEvent;
  try {
    event = new Webhook(secret).verify(body, {
      "svix-id": svixId,
      "svix-timestamp": svixTimestamp,
      "svix-signature": svixSignature,
    }) as WebhookEvent;
  } catch {
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
  }

  if (event.type === "user.created") {
    const user = event.data;
    await getOrCreateSubscription(user.id);
    const email = primaryEmailOf(user);
    if (email) {
      try {
        const db = getDb();
        const existing = await db.select().from(userSettings).where(eq(userSettings.clerkUserId, user.id)).limit(1);
        if (existing.length === 0) await db.insert(userSettings).values({ clerkUserId: user.id, recipientEmail: email });
      } catch (e) {
        console.warn("[clerk-webhook] failed to seed default email:", e instanceof Error ? e.message : "unknown");
      }
    }
    await notifyAdminOfSignup(user, email, svixId);
  }

  if (event.type === "user.deleted") {
    const userId = event.data.id;
    if (userId) {
      try {
        const db = getDb();
        // New invoice-intelligence child tables cascade from invoiceDocuments.
        // Audit logs and supplier mappings are keyed directly by Clerk user and
        // must be removed explicitly for a complete GDPR erasure.
        await db.delete(invoiceAuditLogs).where(eq(invoiceAuditLogs.clerkUserId, userId));
        await db.delete(supplierMappings).where(eq(supplierMappings.clerkUserId, userId));
        await db.delete(invoiceDocuments).where(eq(invoiceDocuments.clerkUserId, userId));
        await db.delete(invoices).where(eq(invoices.clerkUserId, userId));
        await db.delete(companies).where(eq(companies.clerkUserId, userId));
        await db.delete(userSettings).where(eq(userSettings.clerkUserId, userId));
        await db.delete(subscriptions).where(eq(subscriptions.clerkUserId, userId));
        console.log("[clerk-webhook] purged deleted user data");
      } catch (e) {
        console.warn("[clerk-webhook] failed to purge user data:", e instanceof Error ? e.message : "unknown");
      }
    }
  }

  return NextResponse.json({ received: true });
}
