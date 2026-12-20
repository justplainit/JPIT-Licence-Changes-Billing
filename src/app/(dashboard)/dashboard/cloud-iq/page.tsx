"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";
import {
  datePart,
  dayBefore,
  formatYmd,
  LICENCE_OPTIONS,
  licenceOptionValue,
  parseLicenceOption,
  renewalDateFor,
  type BillingFrequency,
  type TermType,
} from "@/lib/subscription-terms";

interface NotificationResult {
  notification: {
    time: string;
    event: string;
    changedBy: string;
    organization: string;
    cloudAccount: string;
    domain: string;
    subscriptionName: string;
    product: string;
    quantity: number;
    subscriptionId: string;
  };
  match: {
    customerId: string | null;
    customerName: string | null;
    subscriptionDbId: string | null;
    productId: string | null;
    productName: string | null;
    currentSeatCount: number | null;
    seatDifference: number | null;
    status: "matched" | "partial" | "new" | "no_change" | "cancellation" | "suspension" | "reactivation" | "new_subscription" | "duplicate" | "product_change";
    details: string;
    outOfSync?: { cloudIqFrom: number; appSeatCount: number };
    productIsNew?: boolean;
    productChange?: {
      fromProductName: string;
      toProductId: string | null;
      toProductName: string;
      toProductIsNew: boolean;
    };
    appliedChange?: {
      id: string;
      previousSeatCount: number | null;
      newSeatCount: number | null;
      status: string;
      appliedOn: string;
      partly: boolean;
    };
  };
}

interface ApplyResult {
  changeType: "ADD_SEATS" | "REMOVE_SEATS" | "CANCELLATION" | "NEW_SUBSCRIPTION" | "UPGRADE";
  applyType?: "cancellation" | "suspension" | "seat_change";
  customerName: string;
  productName: string;
  previousMonthlyAmount?: number;
  previousSeatCount: number;
  newSeatCount: number;
  proRataAmount?: number;
  creditAmount?: number;
  isGracePeriodReversal?: boolean;
  currency?: string;
  withinWindow?: boolean;
  scheduledFor?: string;
  message?: string;
  tasks: Array<{
    description: string;
    actionByDate: string;
    reason: string;
  }>;
  invoiceDraft?: string;
}

interface NewSubTerms {
  termType: TermType | "";
  billingFrequency: BillingFrequency;
  aligned: boolean;
  renewalDate: string; // YYYY-MM-DD
}

/** Renewal date for a new subscription from the email's (UTC) date. */
function defaultRenewalDate(time: string, termType: TermType, aligned: boolean): string {
  const start = datePart(time);
  return start ? renewalDateFor(start, termType, aligned) : "";
}

export default function CloudIQPage() {
  const [text, setText] = useState("");
  const [results, setResults] = useState<NotificationResult[]>([]);
  const [loading, setLoading] = useState(false);
  const [parsed, setParsed] = useState(false);
  const [applyingIndex, setApplyingIndex] = useState<number | null>(null);
  const [appliedResults, setAppliedResults] = useState<
    Record<number, ApplyResult>
  >({});
  const [undoingIndex, setUndoingIndex] = useState<number | null>(null);
  const [newSubTerms, setNewSubTerms] = useState<Record<number, NewSubTerms>>({});

  const termsFor = (index: number): NewSubTerms =>
    newSubTerms[index] ?? { termType: "", billingFrequency: "MONTHLY", aligned: true, renewalDate: "" };

  const updateTerms = (index: number, time: string, change: Partial<NewSubTerms>) => {
    setNewSubTerms((prev) => {
      const next = { ...(prev[index] ?? { termType: "", billingFrequency: "MONTHLY", aligned: true, renewalDate: "" }), ...change };
      // Re-work the renewal date when the term or alignment changes; a date
      // typed in by hand is kept until then.
      if ((change.termType !== undefined || change.aligned !== undefined) && next.termType) {
        next.renewalDate = defaultRenewalDate(time, next.termType, next.aligned);
      }
      return { ...prev, [index]: next };
    });
  };

  const handleParse = async () => {
    if (!text.trim()) {
      toast.error("Please paste the Cloud-iQ notification email content.");
      return;
    }

    setLoading(true);
    setAppliedResults({});
    setNewSubTerms({});
    try {
      const res = await fetch("/api/cloud-iq/parse", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      });

      const data = await res.json();

      if (!res.ok) {
        toast.error(data.error || "Failed to parse notification");
        return;
      }

      setResults(data.results);
      setParsed(true);

      const matched = data.results.filter(
        (r: NotificationResult) => r.match.status === "matched"
      ).length;
      const noChange = data.results.filter(
        (r: NotificationResult) => r.match.status === "no_change"
      ).length;
      const duplicates = data.results.filter(
        (r: NotificationResult) => r.match.status === "duplicate"
      ).length;

      const partlyApplied = data.results.filter(
        (r: NotificationResult) => r.match.appliedChange?.partly
      ).length;

      const productChanges = data.results.filter(
        (r: NotificationResult) => r.match.status === "product_change"
      ).length;

      if (partlyApplied > 0) {
        toast.warning(
          `${partlyApplied} email(s) were only partly applied earlier — see the note on each.`
        );
      } else if (matched > 0 || productChanges > 0) {
        toast.success(
          [
            matched > 0 && `${matched} subscription(s) with seat changes`,
            productChanges > 0 && `${productChanges} product change(s)`,
          ].filter(Boolean).join(" and ") + " found."
        );
      } else if (duplicates > 0 && duplicates === data.results.length) {
        toast.info("Already applied — nothing to do.");
      } else if (noChange > 0) {
        toast.info("Notifications parsed. No seat changes detected.");
      } else {
        toast.warning(
          "Notifications parsed but no matching subscriptions found."
        );
      }
    } catch {
      toast.error("Failed to parse notification");
    } finally {
      setLoading(false);
    }
  };

  const handleApply = async (index: number, result: NotificationResult) => {
    const isCancellation = result.match.status === "cancellation";
    const isSuspension = result.match.status === "suspension";
    const isNewSubscription = result.match.status === "new_subscription";
    const productChange = result.match.status === "product_change" ? result.match.productChange : undefined;
    const isSeatChange = result.match.status === "matched" &&
      result.match.seatDifference !== null &&
      result.match.seatDifference !== 0;

    if (!isCancellation && !isSuspension && !isSeatChange && !isNewSubscription && !productChange) return;
    if (!isNewSubscription && !result.match.subscriptionDbId) return;

    const terms = termsFor(index);
    if (isNewSubscription && (!terms.termType || !terms.renewalDate)) {
      toast.error("Choose the licence option and renewal date before creating the subscription.");
      return;
    }

    const outOfSync = result.match.outOfSync;
    if (
      outOfSync &&
      !window.confirm(
        `The app is out of sync with Cloud-iQ for this subscription.\n\n` +
          `Cloud-iQ changed it FROM ${outOfSync.cloudIqFrom} seats, but the app has ${outOfSync.appSeatCount}.\n\n` +
          `This usually means an earlier notification was missed, undone, or this is an older email. ` +
          `Applying it will start from the app's ${outOfSync.appSeatCount} seats.\n\nApply anyway?`
      )
    ) {
      return;
    }

    setApplyingIndex(index);
    try {
      const res = await fetch("/api/cloud-iq/apply", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          subscriptionDbId: result.match.subscriptionDbId || "",
          newQuantity: result.notification.quantity || 1,
          notificationTime: result.notification.time,
          notificationEvent: result.notification.event,
          notificationSubscriptionId: result.notification.subscriptionId,
          notificationChangedBy: result.notification.changedBy,
          applyType: productChange ? "product_change" : isNewSubscription ? "new_subscription" : isCancellation ? "cancellation" : isSuspension ? "suspension" : "seat_change",
          ...(isNewSubscription && {
            customerId: result.match.customerId,
            productId: result.match.productId,
            ...(!result.match.productId && { productName: result.match.productName }),
            termType: terms.termType,
            billingFrequency: terms.billingFrequency,
            renewalDate: terms.renewalDate,
          }),
          ...(productChange && (productChange.toProductId
            ? { newProductId: productChange.toProductId }
            : { newProductName: productChange.toProductName })),
        }),
      });

      const data = await res.json();

      if (!res.ok) {
        toast.error(data.error || "Failed to apply change");
        return;
      }

      setAppliedResults((prev) => ({ ...prev, [index]: data }));
      toast.success(
        `Change applied for ${result.match.customerName}. ${data.tasks.length} task(s) created for your accounting team.`
      );
    } catch {
      toast.error("Failed to apply change");
    } finally {
      setApplyingIndex(null);
    }
  };

  // Undo the change already recorded from this email, then parse again so
  // the email can be applied under the current rules.
  const handleUndoApplied = async (index: number, result: NotificationResult) => {
    const applied = result.match.appliedChange;
    if (!applied) return;
    if (
      !window.confirm(
        `Undo the change recorded on ${applied.appliedOn} (${applied.previousSeatCount ?? "–"} → ${applied.newSeatCount ?? "–"} seats)?\n\n` +
          `Seats go back to ${applied.previousSeatCount ?? "the previous count"}, and the tasks and schedules it created are closed. ` +
          `The email is then parsed again so you can apply it under the current rules.\n\n` +
          `Only do this if nothing else has changed this subscription since then.`
      )
    ) {
      return;
    }

    setUndoingIndex(index);
    try {
      const res = await fetch(`/api/changes/${applied.id}/revert`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "Undone from Cloud-iQ to re-apply the email under the current rules" }),
      });
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error || "Failed to undo the change");
        return;
      }
      toast.success("Change undone. Parsing the email again…");
      await handleParse();
    } catch {
      toast.error("Failed to undo the change");
    } finally {
      setUndoingIndex(null);
    }
  };

  const handleClear = () => {
    setText("");
    setResults([]);
    setParsed(false);
    setAppliedResults({});
  };

  const statusColors: Record<string, string> = {
    matched: "bg-blue-50 border-blue-200",
    no_change: "bg-gray-50 border-gray-200",
    partial: "bg-amber-50 border-amber-200",
    new: "bg-red-50 border-red-200",
    cancellation: "bg-red-50 border-red-300",
    suspension: "bg-orange-50 border-orange-200",
    reactivation: "bg-green-50 border-green-200",
    new_subscription: "bg-emerald-50 border-emerald-200",
    duplicate: "bg-slate-50 border-slate-300",
    product_change: "bg-violet-50 border-violet-200",
  };

  const statusLabels: Record<string, string> = {
    matched: "Change Detected",
    no_change: "No Change",
    partial: "Partial Match",
    new: "Not Found",
    cancellation: "Expired / Cancelled",
    suspension: "Suspended",
    reactivation: "Reactivated",
    new_subscription: "New Subscription",
    duplicate: "Already Applied",
    product_change: "Product Change",
  };

  const statusBadgeColors: Record<string, string> = {
    matched: "bg-blue-100 text-blue-800",
    no_change: "bg-gray-100 text-gray-800",
    partial: "bg-amber-100 text-amber-800",
    new: "bg-red-100 text-red-800",
    cancellation: "bg-red-200 text-red-900",
    suspension: "bg-orange-100 text-orange-800",
    reactivation: "bg-green-100 text-green-800",
    new_subscription: "bg-emerald-100 text-emerald-800",
    duplicate: "bg-slate-200 text-slate-700",
    product_change: "bg-violet-100 text-violet-800",
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-slate-900">
          Cloud-iQ Notifications
        </h1>
        <p className="mt-1 text-sm text-slate-500">
          Paste Cloud-iQ (Crayon) change notification emails to detect licence
          changes, apply them to the database, and generate billing tasks.
        </p>
      </div>

      {/* Input area */}
      <div className="space-y-3">
        <label
          htmlFor="notification-text"
          className="block text-sm font-medium text-slate-700"
        >
          Paste notification email content
        </label>
        <textarea
          id="notification-text"
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={`Paste the Cloud-iQ notification email here...\n\nExample:\nTime: 2026-03-17 12:31:03 UTC\nEvent: State changed from Pending to Active\nChanged by: Partner Center synchronization by Crayon\nOrganization: MTN – StreamGroup – Just Plain IT (Pty) Ltd\nCloud Account: Dr Christelle Nel\nDomain: drcnel.onmicrosoft.com\nSubscription Name: Microsoft 365 Business Premium\nProduct: Microsoft 365 Business Premium\nQuantity of licenses: 2\nSubscription Id: b887e192-091c-44da-dfa4-c407cbe3c593`}
          rows={12}
          className="w-full rounded-lg border border-slate-300 px-4 py-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500 font-mono"
        />
        <div className="flex gap-2">
          <Button onClick={handleParse} disabled={loading || !text.trim()}>
            {loading ? "Parsing..." : "Parse Notification"}
          </Button>
          {(text || parsed) && (
            <Button variant="outline" onClick={handleClear}>
              Clear
            </Button>
          )}
        </div>
      </div>

      {/* Results */}
      {parsed && results.length > 0 && (
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-lg font-semibold text-slate-900">
              Results ({results.length} notification
              {results.length !== 1 ? "s" : ""})
            </h2>
            <div className="flex gap-2 text-xs">
              <span className="rounded-full bg-blue-100 px-2 py-1 text-blue-800">
                {results.filter((r) => r.match.status === "matched").length}{" "}
                Changes
              </span>
              <span className="rounded-full bg-gray-100 px-2 py-1 text-gray-800">
                {results.filter((r) => r.match.status === "no_change").length}{" "}
                No Change
              </span>
              <span className="rounded-full bg-amber-100 px-2 py-1 text-amber-800">
                {results.filter((r) => r.match.status === "partial").length}{" "}
                Partial
              </span>
              <span className="rounded-full bg-red-200 px-2 py-1 text-red-900">
                {results.filter((r) => r.match.status === "cancellation").length}{" "}
                Expired
              </span>
              <span className="rounded-full bg-emerald-100 px-2 py-1 text-emerald-800">
                {results.filter((r) => r.match.status === "new_subscription").length}{" "}
                New Sub
              </span>
              <span className="rounded-full bg-red-100 px-2 py-1 text-red-800">
                {results.filter((r) => r.match.status === "new").length} New
              </span>
              <span className="rounded-full bg-violet-100 px-2 py-1 text-violet-800">
                {results.filter((r) => r.match.status === "product_change").length}{" "}
                Product Change
              </span>
              <span className="rounded-full bg-slate-200 px-2 py-1 text-slate-700">
                {results.filter((r) => r.match.status === "duplicate").length}{" "}
                Already Applied
              </span>
            </div>
          </div>

          {results.map((result, index) => (
            <div
              key={index}
              className={`rounded-lg border p-4 ${
                appliedResults[index]
                  ? "bg-green-50 border-green-200"
                  : result.match.appliedChange?.partly
                    ? "bg-amber-50 border-amber-300"
                    : statusColors[result.match.status]
              }`}
            >
              <div className="flex items-start justify-between">
                <div className="space-y-2 flex-1">
                  {/* Header */}
                  <div className="flex items-center gap-2">
                    {appliedResults[index] ? (
                      <span className="rounded-full px-2 py-0.5 text-xs font-medium bg-green-100 text-green-800">
                        Applied
                      </span>
                    ) : result.match.appliedChange?.partly ? (
                      <span className="rounded-full px-2 py-0.5 text-xs font-medium bg-amber-100 text-amber-800">
                        Partly Applied
                      </span>
                    ) : (
                      <span
                        className={`rounded-full px-2 py-0.5 text-xs font-medium ${statusBadgeColors[result.match.status]}`}
                      >
                        {statusLabels[result.match.status]}
                      </span>
                    )}
                    <span className="text-xs text-slate-500">
                      {result.notification.time}
                    </span>
                  </div>

                  {/* Customer & Product */}
                  <div>
                    <p className="font-medium text-slate-900">
                      {result.notification.cloudAccount}
                    </p>
                    <p className="text-sm text-slate-600">
                      {result.notification.product}
                    </p>
                    <p className="text-xs text-slate-500">
                      {result.notification.domain}
                    </p>
                  </div>

                  {/* Event */}
                  <p className="text-sm text-slate-600">
                    <span className="font-medium">Event:</span>{" "}
                    {result.notification.event}
                  </p>

                  {/* Seat comparison */}
                  {result.match.status === "matched" &&
                    result.match.seatDifference !== null && (
                      <div className="rounded-md bg-white/70 p-3 text-sm">
                        <div className="grid grid-cols-3 gap-4 text-center">
                          <div>
                            <p className="text-xs text-slate-500">
                              Current (App)
                            </p>
                            <p className="text-lg font-bold text-slate-900">
                              {result.match.currentSeatCount}
                            </p>
                          </div>
                          <div>
                            <p className="text-xs text-slate-500">
                              Cloud-iQ
                            </p>
                            <p className="text-lg font-bold text-slate-900">
                              {result.notification.quantity}
                            </p>
                          </div>
                          <div>
                            <p className="text-xs text-slate-500">
                              Difference
                            </p>
                            <p
                              className={`text-lg font-bold ${
                                result.match.seatDifference > 0
                                  ? "text-green-600"
                                  : "text-red-600"
                              }`}
                            >
                              {result.match.seatDifference > 0 ? "+" : ""}
                              {result.match.seatDifference}
                            </p>
                          </div>
                        </div>
                      </div>
                    )}

                  {/* Out-of-sync warning */}
                  {result.match.outOfSync && !appliedResults[index] && (
                    <div className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
                      <p className="font-semibold">
                        ⚠ Out of sync with Cloud-iQ — review before applying
                      </p>
                      <p className="mt-1">
                        Cloud-iQ changed this subscription <strong>from {result.match.outOfSync.cloudIqFrom}</strong> seats,
                        but the app has <strong>{result.match.outOfSync.appSeatCount}</strong>. An earlier
                        notification may have been missed or undone, or this is an older email. Applying it
                        will calculate from the app&apos;s {result.match.outOfSync.appSeatCount} seats.
                      </p>
                    </div>
                  )}

                  {result.match.status === "no_change" &&
                    result.match.currentSeatCount !== null && (
                      <p className="text-sm text-slate-500">
                        Seats: {result.match.currentSeatCount} (matches
                        Cloud-iQ)
                      </p>
                    )}

                  {/* Cancellation/Expiry display */}
                  {(result.match.status === "cancellation" || result.match.status === "suspension") &&
                    result.match.currentSeatCount !== null && (
                      <div className="rounded-md bg-white/70 p-3 text-sm">
                        <div className="grid grid-cols-2 gap-4">
                          <div>
                            <p className="text-xs text-slate-500">Product</p>
                            <p className="font-medium text-slate-900">{result.match.productName}</p>
                          </div>
                          <div>
                            <p className="text-xs text-slate-500">Seats to remove from billing</p>
                            <p className="text-lg font-bold text-red-600">{result.match.currentSeatCount}</p>
                          </div>
                        </div>
                      </div>
                    )}

                  {/* Product change details */}
                  {result.match.status === "product_change" && result.match.productChange && (
                    <div className="rounded-md bg-white/70 p-3 text-sm">
                      <div className="grid grid-cols-3 gap-4">
                        <div>
                          <p className="text-xs text-slate-500">From (App)</p>
                          <p className="font-medium text-slate-900">{result.match.productChange.fromProductName}</p>
                        </div>
                        <div>
                          <p className="text-xs text-slate-500">To (Cloud-iQ)</p>
                          <p className="font-medium text-violet-800">{result.match.productChange.toProductName}</p>
                          {result.match.productChange.toProductIsNew && (
                            <p className="mt-0.5 text-xs text-amber-700">New product — will be added to the system</p>
                          )}
                        </div>
                        <div>
                          <p className="text-xs text-slate-500">Seats</p>
                          <p className="text-lg font-bold text-slate-900">{result.match.currentSeatCount}</p>
                        </div>
                      </div>
                    </div>
                  )}

                  {/* New subscription details */}
                  {result.match.status === "new_subscription" && (
                    <div className="rounded-md bg-white/70 p-3 text-sm">
                      <div className="grid grid-cols-2 gap-4">
                        <div>
                          <p className="text-xs text-slate-500">Product</p>
                          <p className="font-medium text-slate-900">{result.match.productName}</p>
                          {result.match.productIsNew && (
                            <p className="mt-0.5 text-xs text-amber-700">New product — will be added to the system</p>
                          )}
                        </div>
                        <div>
                          <p className="text-xs text-slate-500">Quantity</p>
                          <p className="text-lg font-bold text-emerald-600">{result.notification.quantity || 1} seat{(result.notification.quantity || 1) !== 1 ? "s" : ""}</p>
                        </div>
                      </div>

                      {/* Term and renewal date — not in the email, so ask */}
                      {!appliedResults[index] && (() => {
                        const terms = termsFor(index);
                        const time = result.notification.time;
                        return (
                          <div className="mt-3 border-t border-emerald-200 pt-3 space-y-2">
                            <p className="text-xs font-semibold text-slate-700">
                              Licence option and renewal date (as chosen on Crayon)
                            </p>
                            <div className="flex flex-wrap items-end gap-3">
                              <label className="text-xs text-slate-500">
                                Licence option
                                <select
                                  value={terms.termType ? licenceOptionValue(terms.termType, terms.billingFrequency) : ""}
                                  onChange={(e) => {
                                    const option = parseLicenceOption(e.target.value);
                                    if (option) updateTerms(index, time, option);
                                  }}
                                  className={`mt-1 block rounded-md border px-2 py-1.5 text-sm text-slate-900 ${terms.termType ? "border-slate-300" : "border-amber-400 bg-amber-50"}`}
                                >
                                  <option value="" disabled>Choose licence option…</option>
                                  {LICENCE_OPTIONS.map((o) => (
                                    <option key={o.value} value={o.value}>
                                      {o.label}{o.hint ? ` (${o.hint})` : ""}
                                    </option>
                                  ))}
                                </select>
                              </label>
                              <label className="text-xs text-slate-500">
                                Renewal date
                                <input
                                  type="date"
                                  value={terms.renewalDate}
                                  disabled={!terms.termType}
                                  onChange={(e) => updateTerms(index, time, { renewalDate: e.target.value })}
                                  className="mt-1 block rounded-md border border-slate-300 px-2 py-1 text-sm text-slate-900 disabled:bg-slate-100"
                                />
                              </label>
                              <label className="flex items-center gap-2 pb-1.5 text-xs text-slate-700">
                                <input
                                  type="checkbox"
                                  checked={terms.aligned}
                                  onChange={(e) => updateTerms(index, time, { aligned: e.target.checked })}
                                />
                                End date aligned to calendar month (our standard)
                              </label>
                            </div>
                            {terms.termType && terms.renewalDate ? (
                              <p className="text-xs text-slate-600">
                                First term ends <strong>{formatYmd(dayBefore(terms.renewalDate))}</strong>, renews{" "}
                                <strong>{formatYmd(terms.renewalDate)}</strong>
                                {!terms.renewalDate.endsWith("-01") && (
                                  <span className="text-amber-700"> — not on the 1st: billing won&apos;t follow the calendar month</span>
                                )}
                                {terms.billingFrequency === "ANNUAL" && (
                                  <span className="block text-amber-700">
                                    Annual billing: Crayon invoices the year in advance, so the monthly pro-rata figures won&apos;t match its invoice.
                                  </span>
                                )}
                              </p>
                            ) : (
                              <p className="text-xs text-amber-700">Choose the licence option to work out the renewal date.</p>
                            )}
                          </div>
                        );
                      })()}
                    </div>
                  )}

                  {/* Match details */}
                  <p className="text-xs text-slate-500">
                    {result.match.details}
                  </p>

                  {/* Subscription ID */}
                  <p className="text-xs text-slate-400 font-mono">
                    Sub ID: {result.notification.subscriptionId}
                  </p>

                  {/* Matched DB info */}
                  {result.match.customerName && (
                    <p className="text-xs text-slate-500">
                      Matched to: {result.match.customerName}
                      {result.match.productName &&
                        ` / ${result.match.productName}`}
                    </p>
                  )}
                </div>

                {/* Undo the change already recorded from this email */}
                {result.match.status === "duplicate" &&
                  result.match.appliedChange &&
                  !appliedResults[index] && (
                    <div className="ml-4">
                      <Button
                        variant="outline"
                        onClick={() => handleUndoApplied(index, result)}
                        disabled={undoingIndex !== null || loading}
                        className={
                          result.match.appliedChange.partly
                            ? "border-amber-400 text-amber-900 hover:bg-amber-100"
                            : ""
                        }
                      >
                        {undoingIndex === index ? "Undoing..." : "Undo that change"}
                      </Button>
                    </div>
                  )}

                {/* Action button for seat changes */}
                {result.match.status === "matched" &&
                  result.match.seatDifference !== null &&
                  result.match.seatDifference !== 0 &&
                  !appliedResults[index] && (
                    <div className="ml-4">
                      <Button
                        onClick={() => handleApply(index, result)}
                        disabled={applyingIndex === index}
                        className="bg-green-600 hover:bg-green-700 text-white"
                      >
                        {applyingIndex === index
                          ? "Applying..."
                          : "Apply Change"}
                      </Button>
                    </div>
                  )}

                {/* Action button for cancellation/expiry */}
                {result.match.status === "cancellation" &&
                  !appliedResults[index] && (
                    <div className="ml-4">
                      <Button
                        onClick={() => handleApply(index, result)}
                        disabled={applyingIndex === index}
                        className="bg-red-600 hover:bg-red-700 text-white"
                      >
                        {applyingIndex === index
                          ? "Applying..."
                          : "Apply Cancellation"}
                      </Button>
                    </div>
                  )}

                {/* Action button for suspension */}
                {result.match.status === "suspension" &&
                  !appliedResults[index] && (
                    <div className="ml-4">
                      <Button
                        onClick={() => handleApply(index, result)}
                        disabled={applyingIndex === index}
                        className="bg-orange-600 hover:bg-orange-700 text-white"
                      >
                        {applyingIndex === index
                          ? "Applying..."
                          : "Apply Suspension"}
                      </Button>
                    </div>
                  )}

                {/* Action button for product change */}
                {result.match.status === "product_change" &&
                  !appliedResults[index] && (
                    <div className="ml-4">
                      <Button
                        onClick={() => handleApply(index, result)}
                        disabled={applyingIndex === index}
                        className="bg-violet-600 hover:bg-violet-700 text-white"
                      >
                        {applyingIndex === index
                          ? "Applying..."
                          : "Apply Product Change"}
                      </Button>
                    </div>
                  )}

                {/* Action button for new subscription */}
                {result.match.status === "new_subscription" &&
                  !appliedResults[index] && (
                    <div className="ml-4">
                      <Button
                        onClick={() => handleApply(index, result)}
                        disabled={applyingIndex === index || !termsFor(index).termType || !termsFor(index).renewalDate}
                        className="bg-emerald-600 hover:bg-emerald-700 text-white"
                      >
                        {applyingIndex === index
                          ? "Creating..."
                          : "Create Subscription"}
                      </Button>
                    </div>
                  )}
              </div>

              {/* Applied result: Tasks for accounting */}
              {appliedResults[index] && (
                <div className="mt-4 space-y-3 border-t border-green-200 pt-4">
                  {/* Summary */}
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-sm font-semibold text-green-800">
                      {appliedResults[index].isGracePeriodReversal
                        ? "Grace period reversal — no billing changes needed"
                        : appliedResults[index].changeType === "UPGRADE"
                          ? "Product change applied and billing tasks generated"
                        : appliedResults[index].changeType === "NEW_SUBSCRIPTION"
                          ? "Subscription created and billing tasks generated"
                          : appliedResults[index].changeType === "CANCELLATION"
                            ? (appliedResults[index].applyType === "suspension"
                              ? "Suspension recorded"
                              : "Cancellation applied — subscription marked as cancelled")
                            : "Change applied successfully"}
                    </span>
                    {appliedResults[index].proRataAmount !== undefined && (
                      <span className="text-xs rounded-full bg-green-100 px-2 py-0.5 text-green-700">
                        Pro-rata: R{appliedResults[index].proRataAmount!.toFixed(2)}
                      </span>
                    )}
                    {appliedResults[index].creditAmount !== undefined && (
                      <span className="text-xs rounded-full bg-amber-100 px-2 py-0.5 text-amber-700">
                        Credit: R{appliedResults[index].creditAmount!.toFixed(2)}
                      </span>
                    )}
                    {appliedResults[index].previousMonthlyAmount !== undefined &&
                      appliedResults[index].previousMonthlyAmount! > 0 && (
                      <span className="text-xs rounded-full bg-red-100 px-2 py-0.5 text-red-700">
                        Remove R{appliedResults[index].previousMonthlyAmount!.toFixed(2)}/mo from billing
                      </span>
                    )}
                    {appliedResults[index].scheduledFor && (
                      <span className="text-xs rounded-full bg-orange-100 px-2 py-0.5 text-orange-700">
                        Scheduled: {appliedResults[index].scheduledFor}
                      </span>
                    )}
                  </div>

                  {appliedResults[index].message && (
                    <p className="text-sm text-amber-700 bg-amber-50 rounded-md p-2">
                      {appliedResults[index].message}
                    </p>
                  )}

                  {/* Tasks */}
                  <div>
                    <h4 className="text-sm font-semibold text-slate-700 mb-2">
                      Billing Tasks Created ({appliedResults[index].tasks.length})
                    </h4>
                    <div className="space-y-2">
                      {appliedResults[index].tasks.map((task, taskIdx) => (
                        <div
                          key={taskIdx}
                          className="rounded-md border border-slate-200 bg-white p-3"
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div className="flex-1">
                              <pre className="text-xs text-slate-700 whitespace-pre-wrap font-sans leading-relaxed">
                                {task.description}
                              </pre>
                            </div>
                            <div className="text-right shrink-0">
                              <p className="text-xs font-medium text-slate-500">
                                Action by
                              </p>
                              <p className="text-xs text-slate-700">
                                {new Date(task.actionByDate).toLocaleDateString("en-ZA")}
                              </p>
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                    <p className="mt-2 text-xs text-slate-500">
                      These tasks have been added to the{" "}
                      <a
                        href="/dashboard/amendments"
                        className="text-blue-600 underline hover:text-blue-800"
                      >
                        Amendment Queue
                      </a>
                      . Your accounting team can tick them off as they complete each action.
                    </p>
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {parsed && results.length === 0 && (
        <div className="flex items-center justify-center py-12">
          <div className="text-sm text-slate-500">
            No notifications could be parsed from the text.
          </div>
        </div>
      )}
    </div>
  );
}
