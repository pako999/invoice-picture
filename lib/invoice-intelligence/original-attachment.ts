const ATTACHABLE_TYPES: Record<string, string> = {
  "application/pdf": ".pdf",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/heic": ".heic",
  "image/heif": ".heif",
};

// Resend rejects emails above 40 MB after base64 encoding.
const MAX_ORIGINAL_BYTES = 25 * 1024 * 1024;

/** Build the email attachment for the original invoice that accompanies the
 * structured XML. Returns null when the original is itself XML (forwarded
 * eSLOG) or is not a document type an accounting program can show. */
export function buildOriginalAttachment(args: { base64: string; mimeType: string; filename: string; xmlFilename: string }) {
  const mimeType = (args.mimeType || "").toLowerCase().split(";")[0].trim();
  const pdfByName = /\.pdf$/i.test(args.filename);
  const contentType = ATTACHABLE_TYPES[mimeType] ? (mimeType === "image/jpg" ? "image/jpeg" : mimeType) : pdfByName ? "application/pdf" : null;
  if (!contentType) return null;
  if (!args.base64 || Buffer.byteLength(args.base64, "base64") > MAX_ORIGINAL_BYTES) return null;
  const ext = ATTACHABLE_TYPES[contentType];
  const base = args.xmlFilename.replace(/\.(eslog|ubl)\.xml$/i, "").replace(/\.xml$/i, "") || "invoice";
  return { filename: `${base}${ext}`, content: args.base64, contentType };
}
