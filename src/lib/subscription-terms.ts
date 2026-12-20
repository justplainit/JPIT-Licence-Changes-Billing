/**
 * Term and renewal-date helpers for new subscriptions. Pure date maths on
 * "YYYY-MM-DD" strings in UTC (Microsoft dates terms in UTC), so the same
 * results come out in the browser and on the server.
 */

export type TermType = "MONTHLY" | "ANNUAL" | "THREE_YEAR";

export const TERM_MONTHS: Record<TermType, number> = { MONTHLY: 1, ANNUAL: 12, THREE_YEAR: 36 };

export const TERM_LABELS: Record<TermType, string> = {
  MONTHLY: "Monthly",
  ANNUAL: "Annual",
  THREE_YEAR: "3-year",
};

/** The date part of "2026-10-05", "2026-10-05 09:12:00 UTC" or an ISO string. */
export function datePart(value: string): string | null {
  const match = value.match(/(\d{4})-(\d{2})-(\d{2})/);
  return match ? `${match[1]}-${match[2]}-${match[3]}` : null;
}

const split = (ymd: string) => ymd.split("-").map(Number) as [number, number, number];
const ymdUTC = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/**
 * Renewal date of a new subscription starting on `start`.
 *
 * With end date alignment to the calendar month (our standard on Crayon) the
 * first term ends on the last day of a month, as close to the full term as
 * possible without exceeding it, so it renews on the 1st: monthly bought
 * 5 Oct renews 1 Nov; annual bought 5 Oct 2026 renews 1 Oct 2027. Without
 * alignment it renews on the anniversary (5 Nov / 5 Oct 2027).
 */
export function renewalDateFor(start: string, termType: TermType, aligned: boolean): string {
  const [y, m, d] = split(start);
  const months = TERM_MONTHS[termType];
  if (aligned) return ymdUTC(Date.UTC(y, m - 1 + months, 1));
  const lastDay = new Date(Date.UTC(y, m + months, 0)).getUTCDate();
  return ymdUTC(Date.UTC(y, m - 1 + months, Math.min(d, lastDay)));
}

/**
 * Why a chosen renewal date can't be right, or null if it can. It must be
 * after the start, and no later than the end of the month the full term
 * ends in (Crayon's alignment can end an annual bought on 19 Oct on 31 Oct
 * the next year). Anything later isn't a single term.
 */
export function renewalDateProblem(start: string, termType: TermType, renewal: string): string | null {
  const anniversary = renewalDateFor(start, termType, false);
  const [y, m] = split(anniversary);
  const latest = anniversary.endsWith("-01") ? anniversary : ymdUTC(Date.UTC(y, m, 1));
  if (renewal <= start) return `The renewal date must be after the start date (${formatYmd(start)}).`;
  if (renewal > latest) {
    return `The renewal date can't be later than ${formatYmd(latest)} for a ${TERM_LABELS[termType].toLowerCase()} term starting ${formatYmd(start)}.`;
  }
  return null;
}

/** The renewal date is later than a full term from the start (only possible with alignment). */
export function isLongerThanTerm(start: string, termType: TermType, renewal: string): boolean {
  return renewal > renewalDateFor(start, termType, false);
}

export function dayBefore(ymd: string): string {
  const [y, m, d] = split(ymd);
  return ymdUTC(Date.UTC(y, m - 1, d - 1));
}

/**
 * The next renewal on or after `today`. A stored renewal date only moves when
 * someone edits it, so a month-to-month subscription's date from October is
 * still "1 Nov" in December: step it forward a term at a time, keeping its day.
 */
export function nextRenewalOnOrAfter(renewal: string, termType: TermType, today: string): string {
  const [y, m, d] = split(renewal);
  const step = TERM_MONTHS[termType];
  let candidate = renewal;
  for (let k = 1; candidate < today && k < 1200; k++) {
    const lastDay = new Date(Date.UTC(y, m - 1 + step * k + 1, 0)).getUTCDate();
    candidate = ymdUTC(Date.UTC(y, m - 1 + step * k, Math.min(d, lastDay)));
  }
  return candidate;
}

// ---------------------------------------------------------------------------
// Crayon licence options
// ---------------------------------------------------------------------------

export type BillingFrequency = "MONTHLY" | "ANNUAL";

/**
 * The licence options as Crayon offers them. Each is a commitment term plus
 * how often Crayon invoices it. The app stores the two separately.
 */
export const LICENCE_OPTIONS: {
  value: string;
  label: string;
  termType: TermType;
  billingFrequency: BillingFrequency;
  hint?: string;
}[] = [
  { value: "MONTHLY:MONTHLY", label: "Month to month", termType: "MONTHLY", billingFrequency: "MONTHLY" },
  { value: "ANNUAL:MONTHLY", label: "Annual commit, monthly billing", termType: "ANNUAL", billingFrequency: "MONTHLY" },
  {
    value: "ANNUAL:ANNUAL",
    label: "Annual commit, annual billing",
    termType: "ANNUAL",
    billingFrequency: "ANNUAL",
    hint: "not used at JPIT",
  },
];

/** The option for a stored term + billing frequency (a 3-year term is shown as-is). */
export function licenceOptionValue(termType: string, billingFrequency: string): string {
  return `${termType}:${billingFrequency}`;
}

export function licenceOptionLabel(termType: string, billingFrequency: string): string {
  const option = LICENCE_OPTIONS.find((o) => o.value === licenceOptionValue(termType, billingFrequency));
  if (option) return option.label;
  if (termType === "MONTHLY") return "Month to month (billed annually?)";
  const term = termType === "THREE_YEAR" ? "3-year commit" : "Annual commit";
  return `${term}, ${billingFrequency === "ANNUAL" ? "annual" : "monthly"} billing`;
}

/** Split an option value back into term and billing frequency, or null if it isn't one. */
export function parseLicenceOption(value: string): { termType: TermType; billingFrequency: BillingFrequency } | null {
  const [termType, billingFrequency] = value.split(":");
  if (!(termType in TERM_MONTHS)) return null;
  if (billingFrequency !== "MONTHLY" && billingFrequency !== "ANNUAL") return null;
  return { termType: termType as TermType, billingFrequency };
}

/** Why a term + billing frequency combination doesn't exist on Crayon, or null if it does. */
export function licenceOptionProblem(termType: string, billingFrequency: string): string | null {
  if (termType === "MONTHLY" && billingFrequency === "ANNUAL") {
    return "A month-to-month subscription is always billed monthly. Choose annual billing only with an annual commit.";
  }
  return null;
}

/**
 * Lines for a billing task on an annually billed subscription. Crayon invoices
 * those once a year up front, and seats added mid-term for the rest of the
 * year in one go, so the app's month-by-month figures don't match its invoice.
 */
export function annualBillingWarning(billingFrequency: string): string[] {
  if (billingFrequency !== "ANNUAL") return [];
  return [
    ``,
    `⚠ ANNUAL BILLING: Crayon invoices this subscription once a year in advance, and seats added`,
    `mid-term for the rest of the year in one go. The figures above assume monthly billing —`,
    `check them against Crayon's invoice before invoicing the customer.`,
  ];
}

export function formatYmd(ymd: string): string {
  const [y, m, d] = split(ymd);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-ZA", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
}
