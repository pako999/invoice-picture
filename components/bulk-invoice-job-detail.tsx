"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";

type Locale = "sl" | "en";

type Range = {
  startPage: number;
  endPage: number;
  boundaryConfidence: number | null;
  needsBoundaryReview: boolean;
};

type Group = {
  groupIndex: number;
  startPage: number;
  endPage: number;
  boundaryConfidenceBps: number | null;
  needsBoundaryReview: boolean;
  status: string;
  deliveryStatus: string;
  deliveryError: string | null;
  documentId: number | null;
  hasPreview: boolean;
  documentStatus: string | null;
  validationStatus: string | null;
  overallConfidenceBps: number | null;
  documentFilename: string | null;
  structuredDeliveryStatus: string | null;
  structuredDeliveryError: string | null;
  structuredDeliveryAttempts?: number | null;
  structuredDeliveryMaxAttempts?: number | null;
};

type Job = {
  id: number;
  filename: string;
  byteSize: number;
  status: string;
  stage: string;
  pageCount: number | null;
  ocrNextPage: number;
  classifyCursor: number;
  ranges: Range[] | null;
  boundaryReviewRequired: boolean;
  totalInvoices: number;
  processedInvoices: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  deliveryMode: "email_ocr" | "split_pdf_email" | "xml_email" | "xml_zip_email" | "api_json";
};

export function BulkInvoiceJobDetail({ id, locale }: { id: number; locale: Locale }) {
  const [job, setJob] = useState<Job | null>(null);
  const [groups, setGroups] = useState<Group[]>([]);
  const [ranges, setRanges] = useState<Array<{ startPage: number; endPage: number }>>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [openPreviews, setOpenPreviews] = useState<number[]>([]);
  const [previewUrls, setPreviewUrls] = useState<Record<number, string>>({});
  const [previewLoading, setPreviewLoading] = useState<number | null>(null);
  const prefix = locale === "en" ? "/en" : "";

  const load = useCallback(async () => {
    const response = await fetch(`/api/bulk-invoices/jobs/${id}`, { cache: "no-store" });
    const body = await response.json().catch(() => ({})) as { job?: Job; groups?: Group[]; error?: string };
    if (!response.ok) {
      setMessage(body.error ?? (locale === "sl" ? "Paketa ni mogoče naložiti." : "Could not load batch."));
      return;
    }
    if (body.job) {
      setJob(body.job);
      setGroups(Array.isArray(body.groups) ? body.groups : []);
      if (body.job.stage === "boundary_review" && Array.isArray(body.job.ranges)) {
        setRanges((current) =>
          current.length
            ? current
            : body.job!.ranges!.map((range) => ({ startPage: range.startPage, endPage: range.endPage })),
        );
      }
    }
  }, [id, locale]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const retryingDelivery = groups.some((group) =>
      ["pending", "sending"].includes(group.deliveryStatus)
      || ["queued", "processing"].includes(group.structuredDeliveryStatus ?? "")
      || (group.structuredDeliveryStatus === "failed" && Number(group.structuredDeliveryAttempts ?? 0) < Number(group.structuredDeliveryMaxAttempts ?? 0)),
    );
    if (!job || ((["completed", "failed", "boundary_review", "quota_wait"].includes(job.stage)) && !retryingDelivery)) return;
    const timer = window.setInterval(() => void load(), 3000);
    return () => window.clearInterval(timer);
  }, [job, groups, load]);

  const progress = useMemo(() => {
    if (!job) return 0;
    if (job.stage === "completed") return 100;
    if (job.stage === "ocr" && job.pageCount) return Math.min(99, Math.round((job.ocrNextPage / job.pageCount) * 100));
    if (job.stage === "classify" && job.pageCount) return Math.min(99, Math.round((job.classifyCursor / job.pageCount) * 100));
    if (job.stage === "extract" && job.totalInvoices) return Math.min(99, Math.round((job.processedInvoices / job.totalInvoices) * 100));
    if (job.stage === "split") return 75;
    if (job.stage === "boundary_review") return 70;
    return 5;
  }, [job]);

  const displayedGroups = useMemo(() => {
    if (!job?.ranges?.length || job.stage === "boundary_review") return groups;
    const existing = new Map(groups.map((group) => [group.groupIndex, group]));
    return job.ranges.map((range, groupIndex) => existing.get(groupIndex) ?? {
      groupIndex,
      startPage: range.startPage,
      endPage: range.endPage,
      boundaryConfidenceBps: range.boundaryConfidence == null ? null : Math.round(range.boundaryConfidence * 10000),
      needsBoundaryReview: range.needsBoundaryReview,
      status: "pending",
      deliveryStatus: "pending",
      deliveryError: null,
      documentId: null,
      hasPreview: false,
      documentStatus: null,
      validationStatus: null,
      overallConfidenceBps: null,
      documentFilename: null,
      structuredDeliveryStatus: null,
      structuredDeliveryError: null,
    });
  }, [groups, job]);

  function splitRange(index: number) {
    setRanges((current) => {
      const range = current[index];
      if (!range || range.startPage >= range.endPage) return current;
      const splitAt = Math.floor((range.startPage + range.endPage) / 2);
      return [
        ...current.slice(0, index),
        { startPage: range.startPage, endPage: splitAt },
        { startPage: splitAt + 1, endPage: range.endPage },
        ...current.slice(index + 1),
      ];
    });
  }

  function mergeWithPrevious(index: number) {
    if (index <= 0) return;
    setRanges((current) => {
      const previous = current[index - 1];
      const currentRange = current[index];
      if (!previous || !currentRange) return current;
      return [
        ...current.slice(0, index - 1),
        { startPage: previous.startPage, endPage: currentRange.endPage },
        ...current.slice(index + 1),
      ];
    });
  }

  async function saveRanges() {
    setBusy(true);
    setMessage("");
    try {
      const response = await fetch(`/api/bulk-invoices/jobs/${id}/ranges`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ranges }),
      });
      const body = await response.json().catch(() => ({})) as { error?: string };
      if (!response.ok) throw new Error(body.error ?? "Napaka");
      setMessage(locale === "sl" ? "Razdelitev je potrjena. Obdelava se nadaljuje." : "Split confirmed. Processing continues.");
      await load();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Napaka");
    } finally {
      setBusy(false);
    }
  }

  async function resumeQuota() {
    setBusy(true);
    setMessage("");
    try {
      const response = await fetch(`/api/bulk-invoices/jobs/${id}/resume`, { method: "POST" });
      const body = await response.json().catch(() => ({})) as { error?: string };
      if (!response.ok) throw new Error(body.error ?? "Napaka");
      await load();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Napaka");
    } finally {
      setBusy(false);
    }
  }

  const canRetryProvider = job?.stage === "failed" && (
    job.lastError?.startsWith("[rate-limit:") || job.lastError?.startsWith("[provider-access]")
  );

  async function retryFailedDeliveries() {
    setBusy(true);
    setMessage("");
    try {
      const response = await fetch(`/api/bulk-invoices/jobs/${id}/retry-delivery`, { method: "POST" });
      const body = await response.json().catch(() => ({})) as { error?: string; retried?: number };
      if (!response.ok) throw new Error(body.error ?? "Napaka");
      setMessage(locale === "sl"
        ? `${body.retried ?? 0} e-poštnih sporočil je ponovno dodanih v čakalno vrsto.`
        : `${body.retried ?? 0} email messages were queued again.`);
      await load();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Napaka");
    } finally {
      setBusy(false);
    }
  }

  async function togglePreview(group: Group) {
    if (openPreviews.includes(group.groupIndex)) {
      setOpenPreviews((current) => current.filter((index) => index !== group.groupIndex));
      return;
    }
    if (!group.documentId && !group.hasPreview) return;
    setPreviewLoading(group.groupIndex);
    setMessage("");
    try {
      const response = await fetch(
        group.documentId
          ? `/api/invoice-reader/${group.documentId}`
          : `/api/bulk-invoices/jobs/${id}/groups/${group.groupIndex}/preview`,
        { cache: "no-store" },
      );
      const body = await response.json().catch(() => ({})) as { fileUrl?: string; error?: string };
      if (!response.ok || !body.fileUrl) throw new Error(body.error ?? (locale === "sl" ? "Predogleda ni mogoče odpreti." : "Could not open preview."));
      setPreviewUrls((current) => ({ ...current, [group.groupIndex]: body.fileUrl! }));
      setOpenPreviews((current) => [...current.filter((index) => index !== group.groupIndex), group.groupIndex]);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : (locale === "sl" ? "Predogleda ni mogoče odpreti." : "Could not open preview."));
    } finally {
      setPreviewLoading(null);
    }
  }

  if (!job) {
    return <div className="mx-auto max-w-6xl px-4 py-10 text-slate-500">{message || "…"}</div>;
  }

  const structuredDelivery = job.deliveryMode === "api_json" || job.deliveryMode === "xml_email" || job.deliveryMode === "xml_zip_email";
  const pageSplitDelivery = job.deliveryMode === "split_pdf_email";
  const deliveredCount = groups.filter((group) => structuredDelivery ? group.structuredDeliveryStatus === "completed" : group.deliveryStatus === "completed").length;
  const failedDeliveryCount = groups.filter((group) => structuredDelivery ? group.structuredDeliveryStatus === "failed" : group.deliveryStatus === "failed").length;
  const awaitingApprovalCount = groups.filter((group) => structuredDelivery && group.documentStatus !== "approved").length;

  return (
    <div className="mx-auto max-w-6xl px-4 py-10">
      <div className="mb-6">
        <Link href={`${prefix}/bulk-invoices`} className="text-sm font-bold text-blue-600 hover:underline">
          ← {locale === "sl" ? "PDF paketi" : "PDF batches"}
        </Link>
      </div>

      <section className="rounded-3xl border border-slate-200 bg-white p-6 shadow-sm dark:border-slate-700 dark:bg-slate-900">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <h1 className="truncate text-2xl font-extrabold text-slate-950 dark:text-white">{job.filename}</h1>
            <p className="mt-1 text-sm text-slate-500">{stageLabel(job.stage, locale, job.deliveryMode)}</p>
          </div>
          <button onClick={() => void load()} className="rounded-xl border border-slate-200 px-4 py-2 text-sm font-bold dark:border-slate-700">
            ↻ {locale === "sl" ? "Osveži" : "Refresh"}
          </button>
        </div>

        <div className="mt-6 h-3 overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
          <div className="h-full rounded-full bg-blue-600 transition-all" style={{ width: `${progress}%` }} />
        </div>

        <div className="mt-5 grid grid-cols-2 gap-3 sm:grid-cols-4">
          <Stat label={locale === "sl" ? "Strani" : "Pages"} value={job.pageCount ?? "—"} />
          <Stat label={pageSplitDelivery ? (locale === "sl" ? "Ločeni PDF-ji" : "Separate PDFs") : (locale === "sl" ? "Najdeni računi" : "Invoices")} value={job.totalInvoices || "—"} />
          <Stat label={locale === "sl" ? "Obdelano" : "Processed"} value={job.processedInvoices} />
          <Stat label={locale === "sl" ? "Napredek" : "Progress"} value={`${progress}%`} />
        </div>

        {job.stage === "completed" && deliveredCount > 0 && (
          <div className="mt-5 rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-sm font-semibold text-emerald-900 dark:border-emerald-800 dark:bg-emerald-950/30 dark:text-emerald-200">
            {job.deliveryMode === "api_json"
              ? (locale === "sl" ? `✓ ${deliveredCount} računov je bilo ločeno poslanih v API.` : `✓ ${deliveredCount} invoices were delivered separately to the API.`)
              : job.deliveryMode === "xml_zip_email"
                ? (locale === "sl" ? `✓ ZIP vsebuje ${deliveredCount} ločenih XML računov za skupinski uvoz.` : `✓ The ZIP contains ${deliveredCount} separate XML invoices for bulk import.`)
              : job.deliveryMode === "xml_email"
                ? (locale === "sl" ? `✓ ${deliveredCount} potrjenih računov je bilo poslanih kot ${deliveredCount} ločenih XML e-poštnih sporočil.` : `✓ ${deliveredCount} approved invoices were sent as ${deliveredCount} separate XML emails.`)
                : pageSplitDelivery
                  ? (locale === "sl" ? `✓ PDF je bil razdeljen po prepoznanih mejah in poslan kot ${deliveredCount} ločenih PDF sporočil, brez zajema podatkov računov.` : `✓ The PDF was split at detected invoice boundaries and sent as ${deliveredCount} separate PDF emails, without extracting invoice fields.`)
                  : (locale === "sl" ? `✓ ${deliveredCount} računov je bilo poslanih na nastavljeni e-mail kot ${deliveredCount} ločenih sporočil.` : `✓ ${deliveredCount} invoices were sent to the configured email as ${deliveredCount} separate messages.`)}
          </div>
        )}
        {awaitingApprovalCount > 0 && (
          <div className="mt-5 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-200">
            {locale === "sl"
              ? `${awaitingApprovalCount} računov čaka na potrditev. Pri vsakem računu kliknite »Preglej in potrdi«, preverite podatke in nato spodaj izberite »Potrdi račun«. Potrjeni račun bo samodejno dodan v vrsto in poslan ločeno.`
              : `${awaitingApprovalCount} invoices await approval. Click “Review and confirm” for each invoice, verify the data, then select “Confirm invoice” at the bottom. Each approved invoice is automatically queued and delivered separately.`}
          </div>
        )}
        {failedDeliveryCount > 0 && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void retryFailedDeliveries()}
            className="mt-4 rounded-xl bg-red-600 px-5 py-3 text-sm font-bold text-white hover:bg-red-700 disabled:opacity-50"
          >
            {locale === "sl" ? `Ponovno pošlji neuspešne (${failedDeliveryCount})` : `Retry failed emails (${failedDeliveryCount})`}
          </button>
        )}

        {job.lastError && (
          <div className="mt-5 rounded-xl bg-amber-50 p-4 text-sm text-amber-900 dark:bg-amber-950/30 dark:text-amber-200">
            {job.lastError}
          </div>
        )}
        {canRetryProvider && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void resumeQuota()}
            className="mt-4 rounded-xl bg-blue-600 px-5 py-3 text-sm font-bold text-white hover:bg-blue-700 disabled:opacity-50"
          >
            {locale === "sl" ? "Ponovno zaženi OCR" : "Retry OCR processing"}
          </button>
        )}
        {message && (
          <div className="mt-4 rounded-xl bg-blue-50 p-3 text-sm text-blue-800 dark:bg-blue-950/30 dark:text-blue-200">{message}</div>
        )}
      </section>

      {job.stage === "boundary_review" && (
        <section className="mt-6 rounded-3xl border border-amber-200 bg-amber-50 p-6 dark:border-amber-900 dark:bg-amber-950/20">
          <h2 className="text-xl font-extrabold text-amber-950 dark:text-amber-200">
            {locale === "sl" ? "Preverite razdelitev računov" : "Review invoice split"}
          </h2>
          <p className="mt-2 text-sm text-amber-900 dark:text-amber-300">
            {locale === "sl"
              ? "AI ni dovolj prepričan o eni ali več mejah dokumentov. Po potrebi popravite strani in nato potrdite razdelitev."
              : "AI is uncertain about one or more document boundaries. Adjust page ranges if needed, then confirm the split."}
          </p>

          <div className="mt-4 space-y-2">
            {ranges.map((range, index) => (
              <div key={index} className="grid gap-3 rounded-xl bg-white p-3 sm:grid-cols-[100px_1fr_1fr] dark:bg-slate-900">
                <strong className="self-center text-sm">
                  {locale === "sl" ? "Račun" : "Invoice"} {index + 1}
                </strong>
                <label className="text-xs text-slate-500">
                  {locale === "sl" ? "Od strani" : "From page"}
                  <input
                    type="number"
                    min={1}
                    max={job.pageCount ?? 500}
                    value={range.startPage + 1}
                    onChange={(event) => {
                      const value = Math.max(0, Number(event.target.value) - 1);
                      setRanges((current) => current.map((item, i) => i === index ? { ...item, startPage: value } : item));
                    }}
                    className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm text-slate-900"
                  />
                </label>
                <label className="text-xs text-slate-500">
                  {locale === "sl" ? "Do strani" : "To page"}
                  <input
                    type="number"
                    min={1}
                    max={job.pageCount ?? 500}
                    value={range.endPage + 1}
                    onChange={(event) => {
                      const value = Math.max(0, Number(event.target.value) - 1);
                      setRanges((current) => current.map((item, i) => i === index ? { ...item, endPage: value } : item));
                    }}
                    className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm text-slate-900"
                  />
                </label>
                <div className="flex flex-wrap gap-2 sm:col-span-3">
                  {range.startPage < range.endPage && (
                    <button
                      type="button"
                      onClick={() => splitRange(index)}
                      className="rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-xs font-bold text-blue-700 hover:bg-blue-100"
                    >
                      {locale === "sl" ? "＋ Razdeli ta razpon" : "＋ Split this range"}
                    </button>
                  )}
                  {index > 0 && (
                    <button
                      type="button"
                      onClick={() => mergeWithPrevious(index)}
                      className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50"
                    >
                      {locale === "sl" ? "↔ Združi s prejšnjim" : "↔ Merge with previous"}
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>

          <button
            disabled={busy}
            onClick={() => void saveRanges()}
            className="mt-5 rounded-xl bg-amber-700 px-5 py-3 font-bold text-white disabled:opacity-50"
          >
            {locale === "sl" ? "Potrdi razdelitev in nadaljuj" : "Confirm split and continue"}
          </button>
        </section>
      )}

      {job.stage === "quota_wait" && (
        <section className="mt-6 rounded-3xl border border-red-200 bg-red-50 p-6 dark:border-red-900 dark:bg-red-950/20">
          <h2 className="text-xl font-extrabold text-red-900 dark:text-red-200">
            {locale === "sl" ? "OCR limit paketa je prenizek" : "OCR plan limit reached"}
          </h2>
          <div className="mt-4 flex flex-wrap gap-3">
            <Link href={locale === "sl" ? "/cenik" : "/en/pricing"} className="rounded-xl bg-blue-600 px-5 py-3 font-bold text-white">
              {locale === "sl" ? "Nadgradi paket" : "Upgrade plan"}
            </Link>
            <button
              disabled={busy}
              onClick={() => void resumeQuota()}
              className="rounded-xl border border-red-300 bg-white px-5 py-3 font-bold text-red-800 disabled:opacity-50"
            >
              {locale === "sl" ? "Ponovno preveri limit" : "Check limit again"}
            </button>
          </div>
        </section>
      )}

      {displayedGroups.length > 0 && (
        <section className="mt-6">
          <h2 className="mb-3 text-xl font-extrabold text-slate-950 dark:text-white">
            {pageSplitDelivery ? (locale === "sl" ? "Posamezni PDF-ji" : "Individual PDFs") : (locale === "sl" ? "Posamezni računi" : "Individual invoices")} ({displayedGroups.length})
          </h2>
          <div className="space-y-2">
            {displayedGroups.map((group) => {
              const previewOpen = openPreviews.includes(group.groupIndex);
              return (
              <article
                key={group.groupIndex}
                className="overflow-hidden rounded-2xl border border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-900"
              >
                <div className="flex flex-wrap items-center justify-between gap-3 p-4">
                  <div>
                    <div className="font-bold text-slate-950 dark:text-white">
                      {pageSplitDelivery ? "PDF" : (locale === "sl" ? "Račun" : "Invoice")} {group.groupIndex + 1} · {locale === "sl" ? "strani" : "pages"} {group.startPage + 1}–{group.endPage + 1}
                    </div>
                    <div className="mt-1 text-xs text-slate-500">
                      {group.documentStatus ?? group.status} · {structuredDelivery ? (group.structuredDeliveryStatus ?? (group.documentStatus === "approved" ? "queued" : "awaiting approval")) : group.deliveryStatus}
                      {group.overallConfidenceBps != null ? ` · ${Math.round(group.overallConfidenceBps / 100)}%` : ""}
                    </div>
                    {group.deliveryError && <div className="mt-1 text-xs text-red-600">{group.deliveryError}</div>}
                    {group.structuredDeliveryError && <div className="mt-1 text-xs text-red-600">{group.structuredDeliveryError}</div>}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {(group.documentId || group.hasPreview) && (
                      <button
                        type="button"
                        disabled={previewLoading === group.groupIndex}
                        onClick={() => void togglePreview(group)}
                        className="rounded-xl border border-slate-300 px-4 py-2 text-sm font-bold text-slate-700 hover:bg-slate-50 dark:border-slate-600 dark:text-slate-200 dark:hover:bg-slate-800"
                      >
                        {previewLoading === group.groupIndex ? "…" : previewOpen ? (locale === "sl" ? "Skrij predogled" : "Hide preview") : (locale === "sl" ? "Predogled" : "Preview")}
                      </button>
                    )}
                    {group.documentId ? (
                      <Link
                        href={`/invoice-review/${group.documentId}`}
                        className="rounded-xl bg-blue-600 px-4 py-2 text-sm font-bold text-white hover:bg-blue-700"
                      >
                        {group.documentStatus === "approved"
                          ? (locale === "sl" ? "Odpri potrjen račun" : "Open approved invoice")
                          : (locale === "sl" ? "Preglej in potrdi" : "Review and confirm")}
                      </Link>
                    ) : pageSplitDelivery ? (
                      <span className={`text-xs font-bold ${group.deliveryStatus === "completed" ? "text-emerald-600" : group.deliveryStatus === "failed" ? "text-red-600" : "text-slate-400"}`}>
                        {group.deliveryStatus === "completed" ? (locale === "sl" ? "Poslano" : "Sent") : group.deliveryStatus === "failed" ? (locale === "sl" ? "Napaka pri pošiljanju" : "Delivery failed") : (locale === "sl" ? "Pošiljanje…" : "Sending…")}
                      </span>
                    ) : (
                      <span className="text-xs font-semibold text-slate-400">{locale === "sl" ? "V obdelavi…" : "Processing…"}</span>
                    )}
                  </div>
                </div>
                {previewOpen && previewUrls[group.groupIndex] && (
                  <div className="border-t border-slate-200 bg-slate-100 p-2 dark:border-slate-700 dark:bg-slate-950">
                    <iframe
                      src={previewUrls[group.groupIndex]}
                      title={`${locale === "sl" ? "Predogled računa" : "Invoice preview"} ${group.groupIndex + 1}`}
                      className="h-[62vh] min-h-[420px] w-full rounded-xl bg-white"
                    />
                  </div>
                )}
              </article>
            )})}
          </div>
        </section>
      )}
    </div>
  );
}

function stageLabel(stage: string, locale: Locale, deliveryMode: Job["deliveryMode"]) {
  if (deliveryMode === "split_pdf_email") {
    if (stage === "ocr") return locale === "sl" ? "Prepoznavanje strani za pravilno razdelitev" : "Reading pages to detect invoice boundaries";
    if (stage === "classify") return locale === "sl" ? "Ugotavljanje, katere strani spadajo k istemu računu" : "Grouping pages that belong to the same invoice";
    if (stage === "extract") return locale === "sl" ? "Pošiljanje ločenih PDF-jev brez zajema podatkov" : "Sending separate PDFs without extracting fields";
  }
  const sl: Record<string, string> = {
    queued: "V čakalni vrsti — obdelava se začne samodejno, ko se sprosti mesto.",
    uploaded: "Priprava PDF-ja",
    ocr: "OCR vseh strani",
    classify: "AI prepoznava meje posameznih računov",
    boundary_review: "Potrebna je potrditev razdelitve",
    split: "PDF se deli na posamezne račune",
    extract: "OCR in validacija posameznih računov",
    quota_wait: "Čaka na nadgradnjo paketa",
    completed: "Obdelava je končana",
    failed: "Obdelava ni uspela",
  };
  const en: Record<string, string> = {
    queued: "Queued — processing starts automatically when a slot is available.",
    uploaded: "Preparing PDF",
    ocr: "OCR of all pages",
    classify: "AI is detecting individual invoice boundaries",
    boundary_review: "Split confirmation required",
    split: "Splitting PDF into individual invoices",
    extract: "OCR and validation of individual invoices",
    quota_wait: "Waiting for plan upgrade",
    completed: "Processing completed",
    failed: "Processing failed",
  };
  return (locale === "sl" ? sl : en)[stage] ?? stage;
}

function Stat({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="rounded-xl bg-slate-50 p-3 dark:bg-slate-800">
      <div className="text-[11px] font-bold uppercase tracking-wide text-slate-400">{label}</div>
      <div className="mt-1 font-extrabold text-slate-900 dark:text-white">{value}</div>
    </div>
  );
}
