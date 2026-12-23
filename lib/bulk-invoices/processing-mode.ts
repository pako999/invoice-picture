/** Default page limit for processing a bulk package immediately (real-time). */
export const DEFAULT_BULK_REALTIME_MAX_PAGES = 50;

/** Small bulk packages are processed in real time so customers get results
 * right after upload. Mistral Batch can queue work for hours, so it is kept
 * for large packages (and explicit preferBatch collections). Operators can set
 * MISTRAL_BULK_REALTIME_MAX_PAGES=0 to restore batch-only handling.
 */
export function bulkRealtimeMaxPages() {
  const raw = process.env.MISTRAL_BULK_REALTIME_MAX_PAGES;
  if (raw == null || raw.trim() === "") return DEFAULT_BULK_REALTIME_MAX_PAGES;
  const configured = Number(raw);
  return Number.isInteger(configured) && configured >= 0 && configured <= 500 ? configured : DEFAULT_BULK_REALTIME_MAX_PAGES;
}

export function useRealtimeBulkProcessing(pageCount: number, preferBatch = false) {
  if (preferBatch) return false;
  const limit = bulkRealtimeMaxPages();
  return limit > 0 && Number.isInteger(pageCount) && pageCount > 0 && pageCount <= limit;
}
