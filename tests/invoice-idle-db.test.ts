import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { bulkJobNeedsKick, documentNeedsKick } from "../lib/invoice-intelligence/kick";

test("idle invoice processing is not scheduled while Neon should stay asleep", () => {
  const vercel = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8")) as {
    crons?: Array<{ path: string; schedule: string }>;
  };
  assert.equal(vercel.crons?.some((cron) => cron.path === "/api/cron/process-invoices"), false);
  assert.match(readFileSync(new URL("../app/api/cron/process-invoices/route.ts", import.meta.url), "utf8"), /Manual recovery only/);
});

test("bulk jobs are kicked only while a user-visible import is active and unlocked", () => {
  const now = Date.parse("2026-12-22T06:00:00Z");
  assert.equal(bulkJobNeedsKick({ stage: "ocr", lockedAt: null, updatedAt: new Date(now - 30_000) }, now), true);
  assert.equal(bulkJobNeedsKick({ stage: "ocr", lockedAt: null, updatedAt: new Date(now - 5_000) }, now), false);
  assert.equal(bulkJobNeedsKick({ stage: "ocr", lockedAt: new Date(now - 60_000), updatedAt: new Date(now - 60_000) }, now), false);
  assert.equal(bulkJobNeedsKick({ stage: "ocr", lockedAt: new Date(now - 11 * 60_000), updatedAt: new Date(now - 11 * 60_000) }, now), true);
  for (const stage of ["completed", "failed", "boundary_review", "quota_wait"]) {
    assert.equal(bulkJobNeedsKick({ stage, lockedAt: null, updatedAt: new Date(now - 60_000) }, now), false);
  }
});

test("document polling continues only for in-progress OCR states", () => {
  assert.equal(documentNeedsKick("queued"), true);
  assert.equal(documentNeedsKick("processing"), true);
  assert.equal(documentNeedsKick("needs_review"), false);
  assert.equal(documentNeedsKick("approved"), false);
  assert.equal(documentNeedsKick("failed"), false);
});

test("status kicks keep retryable original-email delivery moving", () => {
  const source = readFileSync(new URL("../app/api/invoice-processing/status/route.ts", import.meta.url), "utf8");
  assert.match(source, /invoice\.delivery\.status/);
  assert.match(readFileSync(new URL("../lib/invoice-intelligence/kick.ts", import.meta.url), "utf8"), /ownedInvoiceIds/);
});

test("bulk list keeps retryable structured deliveries pending", () => {
  const source = readFileSync(new URL("../app/api/bulk-invoices/jobs/route.ts", import.meta.url), "utf8");
  assert.match(source, /dj\."status"='failed' AND dj\."attempts"<dj\."maxAttempts"/);
});
