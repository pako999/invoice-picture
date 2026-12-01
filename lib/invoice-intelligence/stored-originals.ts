import { BULK_PDF_GATEWAY_URL } from "@/lib/bulk-invoices/config";
import { createProviderFileUrl } from "@/lib/bulk-invoices/provider-file";
import { MAX_ORIGINAL_ATTACHMENT_BYTES, type OriginalAttachmentSource } from "./delivery-format";

export type StoredOriginalSource = OriginalAttachmentSource & {
  clerkUserId: string;
  storageObjectKey: string | null;
};

/** Bulk-upload invoices keep their PDF in private storage instead of inline
 * base64. Download those server-side through the bulk gateway's HMAC-signed
 * provider-file endpoint so they can be attached to structured delivery
 * emails. Downloads stop once the total would exceed the attachment cap;
 * failures leave the source without content so the email still goes out. */
export async function loadStoredOriginals(
  sources: StoredOriginalSource[],
  options: { secret?: string; fetchImpl?: typeof fetch; maxBytes?: number; gatewayUrl?: string } = {},
): Promise<OriginalAttachmentSource[]> {
  const secret = options.secret ?? process.env.BULK_INTERNAL_SECRET ?? "";
  const fetchImpl = options.fetchImpl ?? fetch;
  const maxBytes = options.maxBytes ?? MAX_ORIGINAL_ATTACHMENT_BYTES;
  const gatewayUrl = options.gatewayUrl ?? BULK_PDF_GATEWAY_URL;
  let usedBytes = sources.reduce((sum, s) => sum + (s.originalBase64 ? Math.floor((s.originalBase64.length * 3) / 4) : 0), 0);
  const out: OriginalAttachmentSource[] = [];
  for (const source of sources) {
    const base = { filename: source.filename, mimeType: source.mimeType, originalBase64: source.originalBase64 };
    if (source.originalBase64 || !source.storageObjectKey || !secret || !isOwnedKey(source.storageObjectKey, source.clerkUserId) || usedBytes >= maxBytes) {
      out.push(base);
      continue;
    }
    try {
      const url = createProviderFileUrl(gatewayUrl, source.storageObjectKey, secret);
      const response = await fetchImpl(url, { signal: AbortSignal.timeout(60_000) });
      if (!response.ok) throw new Error(`status ${response.status}`);
      const declared = Number(response.headers.get("content-length") || 0);
      if (declared && usedBytes + declared > maxBytes) { out.push(base); continue; }
      const bytes = Buffer.from(await response.arrayBuffer());
      if (usedBytes + bytes.length > maxBytes || bytes.subarray(0, 4).toString() !== "%PDF") { out.push(base); continue; }
      usedBytes += bytes.length;
      out.push({ ...base, mimeType: "application/pdf", originalBase64: bytes.toString("base64") });
    } catch (error) {
      console.error("structured_delivery_original_download_failed", { key: source.storageObjectKey, error: error instanceof Error ? error.message : String(error) });
      out.push(base);
    }
  }
  return out;
}

function isOwnedKey(key: string, userId: string) {
  return key.startsWith(`bulk/${userId}/`) && key.length <= 1024 && !key.split("/").some((part) => part === ".." || part === ".");
}
