CREATE INDEX IF NOT EXISTS "invoiceDocuments_source_invoice_idx"
  ON "invoiceDocuments" ("sourceInvoiceId");
CREATE INDEX IF NOT EXISTS "bulkInvoiceGroups_document_idx"
  ON "bulkInvoiceGroups" ("documentId");
CREATE INDEX IF NOT EXISTS "invoiceProcessingJobs_stale_idx"
  ON "invoiceProcessingJobs" ("status", "lockedAt");
