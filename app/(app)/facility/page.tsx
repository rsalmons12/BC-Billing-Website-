import Link from "next/link";
import { redirect } from "next/navigation";
import { requireProfile } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";
import { selectAll } from "@/lib/supabase/page";
import Header from "@/components/Header";
import MoneyOutlookPanel from "@/components/overview/MoneyOutlookPanel";
import CensusPanel from "@/components/overview/CensusPanel";
import MyRecapButton from "@/components/facility/MyRecapButton";
import ExportButton, { type ExportRow } from "@/components/overview/ExportButton";
import { censusByFacility, missedGroupDetail } from "@/lib/report/census";
import { computeBelowFloor, type BelowFloorRow } from "@/lib/report/facilityRecap";
import { money } from "@/lib/format";
import { arBalance, isExcludedMember, isRiskPayer, isStaleClaim } from "@/lib/claims";
import { periodOf } from "@/lib/import/parseTrackers";
import { computeOutlooks } from "@/lib/report/moneyOutlook";
import type {
  Claim,
  Payment,
  Negotiation,
  BilledClaim,
  Authorization,
  Census,
  Facility,
} from "@/lib/types";

type RepriceRow = {
  facility_id: string | null;
  total_amount: number | null;
  amount_paid: number | null;
  claim_status: string | null;
};

// Share of outstanding AR we expect to collect (facility projection rule).
const EXPECTED_RATE = 0.33;
// Negotiated dollars are expected ~14 days after the approval/signed date.
const NEG_PAY_LAG_DAYS = 14;

// Pull the payer out of a claim status like "Claim at BCBS" / "Denied at
// Aetna". Everything after the last " at " is the payer; otherwise "Other".
function payerFromStatus(status: unknown): string {
  const t = String(status ?? "").trim();
  if (!t) return "Unassigned";
  const m = t.match(/\bat\s+(.+)$/i);
  if (!m) return "Other";
  const p = m[1].split(/\s{2,}|[|,;]/)[0].trim();
  return p ? p.toUpperCase() : "Other";
}

function parseDate(v: unknown): Date | null {
  const s = String(v ?? "").trim();
  if (!s) return null;
  const t = Date.parse(s);
  return isNaN(t) ? null : new Date(t);
}

export default async function FacilityDashboard({
  searchParams,
}: {
  searchParams: { facility?: string; month?: string };
}) {
  const { profile, email } = await requireProfile();
  if (profile.role !== "facility") redirect("/");

  const supabase = createClient();
  const now = new Date();
  // Which month the dashboard's "this month" figures show. Defaults to the
  // current month; ?month=YYYY-MM lets a facility look back at prior months.
  const monthParam = /^\d{4}-\d{2}$/.test(searchParams.month ?? "")
    ? (searchParams.month as string)
    : "";
  const viewMonth = monthParam
    ? new Date(Number(monthParam.slice(0, 4)), Number(monthParam.slice(5, 7)) - 1, 1)
    : now;
  const monthLabel = viewMonth.toLocaleString("en-US", { month: "long", year: "numeric" });
  const viewMonthKey = `${viewMonth.getFullYear()}-${String(viewMonth.getMonth() + 1).padStart(2, "0")}`;

  // Apples-to-apples month comparison. When looking at the CURRENT month (only
  // partway through), compare BOTH months through the same day-of-month — e.g.
  // on Aug 21 it's Aug 1–21 vs Jul 1–21, not a partial August against a full
  // July. A past month is viewed in full (cutoff past its last day).
  const isCurrentMonthView =
    viewMonth.getFullYear() === now.getFullYear() && viewMonth.getMonth() === now.getMonth();
  const cutoffDay = isCurrentMonthView ? now.getDate() : 32;
  const dayRange = isCurrentMonthView ? ` (1–${now.getDate()})` : "";
  // True if a date is in `target`'s month AND on/before the cutoff day.
  const inMonthWindow = (v: unknown, target: Date): boolean => {
    const d = parseDate(v);
    return (
      !!d &&
      d.getFullYear() === target.getFullYear() &&
      d.getMonth() === target.getMonth() &&
      d.getDate() <= cutoffDay
    );
  };

  // The exact set of facilities THIS login may see: its primary facility plus
  // any explicitly granted via assignments. Computed in-app so the dashboard
  // never depends on the facilities table's RLS to scope what's shown.
  const { data: asgData } = await supabase
    .from("assignments")
    .select("facility_id")
    .eq("profile_id", profile.id);
  const accessibleIds = new Set<string>(
    [
      profile.facility_id,
      ...((asgData ?? []).map((a) => (a as { facility_id: string }).facility_id)),
    ].filter(Boolean) as string[]
  );

  // Resilient fetch: one table erroring (RLS/permission/missing) must NOT crash
  // the whole dashboard — that section just shows nothing.
  const safeAll = <T,>(
    build: (f: number, t: number) => PromiseLike<{ data: T[] | null; error: unknown }>,
    concurrency = 5
  ) => selectAll<T>(build as never, 1000, concurrency).catch(() => [] as T[]);

  // Big tables page in with higher concurrency so they finish in fewer round-trip
  // waves (payments especially is ~140k rows).
  const [
    { data: facList },
    allClaimsRaw,
    allPaymentsRaw,
    allNegRaw,
    allBilledRaw,
    allAuthsRaw,
    allCensusRaw,
    allRepricingRaw,
  ] = await Promise.all([
    supabase.from("facilities").select("*").order("name", { ascending: true }),
    safeAll<Claim>((f, t) =>
      supabase.from("claims").select("*").eq("present", true).range(f, t), 8
    ),
    safeAll<Payment>((f, t) => supabase.from("payments").select("*").range(f, t), 12),
    safeAll<Negotiation>((f, t) => supabase.from("negotiations").select("*").range(f, t)),
    safeAll<BilledClaim>((f, t) => supabase.from("billed_claims").select("*").range(f, t), 8),
    safeAll<Authorization>((f, t) => supabase.from("authorizations").select("*").range(f, t)),
    safeAll<Census>((f, t) => supabase.from("census").select("*").range(f, t)),
    safeAll<RepriceRow>((f, t) => supabase.from("repricing").select("*").range(f, t)),
  ]);

  // Hard scope everything to this login's facilities.
  const inScope = <T extends { facility_id?: string | null }>(rows: T[]): T[] =>
    rows.filter((r) => r.facility_id != null && accessibleIds.has(r.facility_id));

  const facilities = ((facList as Facility[]) ?? []).filter((f) =>
    accessibleIds.has(f.id)
  );
  const allClaims = inScope(allClaimsRaw);
  const allPayments = inScope(allPaymentsRaw);
  const allNegotiations = inScope(allNegRaw);
  const allBilled = inScope(allBilledRaw);
  const allAuths = inScope(allAuthsRaw);
  const allCensus = inScope(allCensusRaw);
  const allRepricing = inScope(allRepricingRaw);
  const multi = facilities.length > 1;

  // Money Outlook — month-over-month forecast with the reasons behind it, over
  // just this login's facilities (VMAH plans excluded from the aging signal).
  const outlooks = computeOutlooks({
    facilities: facilities.map((f) => ({ id: f.id, name: f.name, short_name: f.short_name })),
    payments: allPayments,
    billed: allBilled,
    claims: allClaims.filter(
      (c) => !isExcludedMember(c.member_id) && !isStaleClaim(c.age_days)
    ),
    auths: allAuths,
    census: allCensus,
    repricing: allRepricing,
  });

  // Which facility is being viewed: a specific one, or "all" (combined).
  const selectedId =
    searchParams.facility && facilities.some((f) => f.id === searchParams.facility)
      ? searchParams.facility
      : "all";
  const facility =
    selectedId === "all" ? null : facilities.find((f) => f.id === selectedId) ?? null;

  const scoped = <T extends { facility_id?: string | null }>(rows: T[]): T[] =>
    selectedId === "all" ? rows : rows.filter((r) => r.facility_id === selectedId);

  // Excluded plans (e.g. VMAH member ids) and dead 365+ day claims are removed
  // from AR entirely.
  const inView = scoped(allClaims);
  const claims = inView.filter(
    (c) => !isExcludedMember(c.member_id) && !isStaleClaim(c.age_days)
  );
  // How much VMAH we pulled out — shown so this is verifiable at a glance.
  const excludedClaims = inView.filter((c) => isExcludedMember(c.member_id));
  const excludedAR = excludedClaims.reduce((s, c) => s + (c.balance ?? 0), 0);
  const payments = scoped(allPayments);
  const negotiations = scoped(allNegotiations);
  const billed = scoped(allBilled);

  // Prior-week census for the facilities in view (patients, missed groups,
  // missed revenue) — last completed week per facility.
  const censusFacilityIds =
    selectedId === "all" ? facilities.map((f) => f.id) : [selectedId];
  const censusSummaries = censusByFacility(censusFacilityIds, allCensus);
  const censusName = (id: string) => {
    const f = facilities.find((x) => x.id === id);
    return f?.short_name || f?.name || "—";
  };

  // Missed-group detail (who & why) for the facilities in view — same admit-date
  // proration as the recap, so a mid-week admit isn't dinged for groups held
  // before they arrived.
  const missedGroups = censusFacilityIds.flatMap((id) => missedGroupDetail(id, allCensus).rows);

  // Patients whose most-recent payment for their level of care lands under the
  // facility's per-day reimbursement floor. Uses the floors set on each facility.
  const belowFloor: BelowFloorRow[] = censusFacilityIds.flatMap((id) => {
    const f = facilities.find((x) => x.id === id);
    if (!f) return [];
    return computeBelowFloor(id, allPayments, allCensus, {
      PHP: f.php_floor && f.php_floor > 0 ? f.php_floor : null,
      IOP: f.iop_floor && f.iop_floor > 0 ? f.iop_floor : null,
      OP: f.op_floor && f.op_floor > 0 ? f.op_floor : null,
    });
  });

  const viewLabel = facility
    ? facility.short_name || facility.name
    : multi
      ? "All facilities (combined)"
      : facilities[0]?.short_name || facilities[0]?.name || "Facility Dashboard";

  // ---- AR (Outstanding Collections) + breakdown by payer (from status) -----
  const totalAR = claims.reduce((s, c) => s + arBalance(c.balance), 0);
  const expectedRevenue = totalAR * EXPECTED_RATE;

  // ---- Authorizations summary — ONE current auth per patient (matches the
  // Authorizations page), so counts reflect patients, not every historical row.
  const authToday = new Date();
  authToday.setHours(0, 0, 0, 0);
  const parseAuthDate = (v: unknown) => {
    const t = Date.parse(String(v ?? ""));
    if (isNaN(t)) return null;
    const d = new Date(t);
    d.setHours(0, 0, 0, 0);
    return d;
  };
  // "Out" = discharged, or a discharge date that has arrived.
  const authIsOut = (a: Authorization) => {
    if (a.discharged) return true;
    const dd = parseAuthDate(a.discharge_date);
    return dd != null && dd.getTime() <= authToday.getTime();
  };
  // Recency: latest of start/admit, else created_at — the current auth wins.
  const authRecency = (a: Authorization) => {
    const ds = [a.start_date, a.admit_date].map(parseAuthDate).filter(Boolean) as Date[];
    if (ds.length) return Math.max(...ds.map((d) => d.getTime()));
    const c = Date.parse(a.created_at || "");
    return isNaN(c) ? 0 : c;
  };
  const currentByPatient = new Map<string, Authorization>();
  for (const a of allAuths) {
    const key = `${(a.patient_name ?? "").trim().toLowerCase()}|${a.facility_id ?? ""}`;
    if (!key.replace("|", "").trim()) continue;
    const cur = currentByPatient.get(key);
    if (!cur || authRecency(a) > authRecency(cur)) currentByPatient.set(key, a);
  }
  const activeCurrents = Array.from(currentByPatient.values()).filter((a) => !authIsOut(a));
  const authPatients = activeCurrents.length;
  const authPastDue = activeCurrents.filter((a) => {
    const d = parseAuthDate(a.next_review_date);
    return d != null && d.getTime() < authToday.getTime();
  }).length;
  // "Due for review" = due today or overdue (needs a review now).
  const authDue = activeCurrents.filter((a) => {
    const d = parseAuthDate(a.next_review_date);
    return d != null && d.getTime() <= authToday.getTime();
  }).length;
  const authApproved = activeCurrents.filter((a) => /approv/i.test(a.status ?? "")).length;
  const authPending = activeCurrents.filter((a) => /pending/i.test(a.status ?? "")).length;

  // AR at risk of non-reimbursement (marketplace/exchange payers). Matched on
  // the claim status so it catches "Denied at Highmark", "at Independence", etc.
  const riskAR = claims.reduce(
    (s, c) => s + (isRiskPayer(c.claim_status) ? arBalance(c.balance) : 0),
    0
  );

  // ---- Payments collected in the viewed month + per payer ------------------
  // Match the Overview (source of truth): a payment counts toward a month by its
  // period — deposit date, else entry date, else its month tag. Many payments
  // carry only a "period" (no dated deposit), so the old date-only window read
  // them as $0 collected even when the Overview showed the real total.
  const monthPayments = payments.filter(
    (p) => periodOf(p.deposit_date ?? "", p.payment_entered ?? "", p.period ?? "") === viewMonthKey
  );
  const collectedThisMonth = monthPayments.reduce(
    (s, p) => s + (p.paid_amount ?? 0),
    0
  );
  const payByPayer = new Map<string, number>();
  for (const p of monthPayments) {
    const src = (p.payment_source || "Other").toUpperCase();
    payByPayer.set(src, (payByPayer.get(src) ?? 0) + (p.paid_amount ?? 0));
  }
  const payRows = Array.from(payByPayer.entries())
    .filter(([, v]) => v > 0)
    .sort((a, b) => b[1] - a[1]);

  // ---- Billed in the viewed month (from the CollaborateMD billed report) ---
  // Prefer the report's month tag; fall back to the entered date for old rows.
  const priorMonth = new Date(viewMonth.getFullYear(), viewMonth.getMonth() - 1, 1);
  const priorMonthKey = `${priorMonth.getFullYear()}-${String(priorMonth.getMonth() + 1).padStart(2, "0")}`;
  const priorMonthLabel = priorMonth.toLocaleString("en-US", { month: "long", year: "numeric" });
  // Day-matched billed window. Uses the billed report's entered date for the
  // day cutoff; when a month is viewed in FULL (a past month), rows tagged only
  // by period (no usable entered date) still count via the period match.
  const billedInMonth = (key: string, when: Date) =>
    billed.filter((b) => {
      if (inMonthWindow(b.entered_date, when)) return true;
      return cutoffDay >= 32 && b.period === key;
    });
  const billedThisMonth = billedInMonth(viewMonthKey, viewMonth).reduce(
    (s, b) => s + (b.total_amount ?? 0),
    0
  );
  const billedLastMonth = billedInMonth(priorMonthKey, priorMonth).reduce(
    (s, b) => s + (b.total_amount ?? 0),
    0
  );

  // Level-of-care SESSIONS billed each month, straight from the billed report's
  // CPT Default Units (loc_units per claim). This is the accurate "why" behind a
  // billing swing — e.g. PHP sessions this month vs last. Empty until a billed
  // report with CPT units has been imported (then no made-up reason is shown).
  const LOC_ORDER = ["PHP", "IOP", "OP"];
  const locSessions = (key: string, when: Date) => {
    const acc: Record<string, number> = {};
    for (const b of billedInMonth(key, when)) {
      const lu = b.loc_units;
      if (!lu) continue;
      for (const [f, u] of Object.entries(lu)) acc[f] = (acc[f] ?? 0) + (Number(u) || 0);
    }
    return acc;
  };
  const curLoc = locSessions(viewMonthKey, viewMonth);
  const priorLoc = locSessions(priorMonthKey, priorMonth);
  const locKeys = [
    ...LOC_ORDER.filter((f) => f in curLoc || f in priorLoc),
    ...Object.keys({ ...curLoc, ...priorLoc }).filter((f) => !LOC_ORDER.includes(f)),
  ];
  const locRows = locKeys.map((f) => ({
    loc: f,
    cur: curLoc[f] ?? 0,
    prior: priorLoc[f] ?? 0,
    delta: (curLoc[f] ?? 0) - (priorLoc[f] ?? 0),
  }));

  // Accurate, non-generic billing-trend note. Built ONLY from real numbers:
  // states the dollar change, and names the biggest level-of-care driver only
  // when the CPT-unit data actually shows one. Never a canned/guessed message.
  const billedDelta = billedThisMonth - billedLastMonth;
  const billedPct = billedLastMonth > 0 ? Math.round((billedDelta / billedLastMonth) * 100) : null;
  let billingNote = "";
  if (billedThisMonth > 0 || billedLastMonth > 0) {
    if (billedLastMonth <= 0) {
      billingNote = `No billing on file for ${priorMonthLabel} to compare against.`;
    } else if (billedDelta === 0) {
      billingNote = `Billing is unchanged from ${priorMonthLabel}.`;
    } else {
      const dir = billedDelta < 0 ? "down" : "up";
      const movers = locRows
        .filter((r) => (billedDelta < 0 ? r.delta < 0 : r.delta > 0))
        .sort((a, b) => (billedDelta < 0 ? a.delta - b.delta : b.delta - a.delta));
      const top = movers[0];
      const stem = `Billing is ${dir} ${money(Math.abs(billedDelta))} (${Math.abs(
        billedPct ?? 0
      )}%) vs ${priorMonthLabel}.`;
      billingNote = top
        ? `${stem} Biggest driver: ${top.loc} sessions ${top.cur} vs ${top.prior} last month (${
            top.delta > 0 ? "+" : ""
          }${top.delta}).`
        : stem;
    }
  }

  // Months available to look back at (from payment + billed dates), newest
  // first, for the month picker.
  const monthSet = new Set<string>();
  const addMonth = (v: unknown) => {
    const d = parseDate(v);
    if (d) monthSet.add(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`);
  };
  for (const p of allPayments) {
    addMonth(p.deposit_date);
    addMonth(p.payment_entered);
  }
  for (const b of allBilled) {
    if (b.period) monthSet.add(b.period);
    else addMonth(b.entered_date);
  }
  monthSet.add(`${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`);
  const availableMonths = Array.from(monthSet).sort().reverse().slice(0, 12);
  const curMonthKey = monthParam || `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  const monthShort = (ym: string) => {
    const d = new Date(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)) - 1, 1);
    return d.toLocaleString("en-US", { month: "short", year: "numeric" });
  };
  const withParams = (m: string) => {
    const p = new URLSearchParams();
    if (searchParams.facility) p.set("facility", searchParams.facility);
    p.set("month", m);
    return `/facility?${p.toString()}`;
  };

  // ---- Negotiations: expected revenue still to land (paid ~14 days after
  // approval). Count only the negotiated DOLLARS (not the rate), and only deals
  // whose payment hasn't already landed — a negotiation signed months ago has
  // already been paid, so it must not inflate "expected" or "due soon".
  const today0 = new Date(now);
  today0.setHours(0, 0, 0, 0);
  const soon = new Date(today0.getTime() + NEG_PAY_LAG_DAYS * 86400000);
  const negAmt = (n: Negotiation) => n.negotiated_amount ?? 0;
  const approvedNegs = negotiations.filter((n) => /approv|signed/i.test(n.status || ""));
  let negExpected = 0;
  let negDueSoon = 0;
  let negOpen = 0;
  for (const n of approvedNegs) {
    const signed = parseDate(n.date_signed);
    const payBy = signed ? new Date(signed.getTime() + NEG_PAY_LAG_DAYS * 86400000) : null;
    // Already landed → excluded from expected/due-soon.
    if (payBy && payBy < today0) continue;
    negOpen++;
    negExpected += negAmt(n);
    if (payBy && payBy >= today0 && payBy <= soon) negDueSoon += negAmt(n);
  }

  return (
    <>
      <Header profile={profile} email={email} subtitle={viewLabel} />
      <main className="min-h-0 flex-1 overflow-auto p-6">
        <div className="mx-auto max-w-6xl space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-secured/8 px-4 py-2">
            <span className="text-xs font-medium text-secured">Read-only overview · {viewLabel}</span>
            <div className="flex items-center gap-2">
              <ExportButton
                label="Export"
                filename={`facility-overview-${viewLabel}-${monthLabel}.xlsx`.replace(/[^\w.-]+/g, "_")}
                sheet="Overview"
                rows={[
                  { Metric: "Facility", Value: viewLabel },
                  { Metric: "Month", Value: monthLabel },
                  { Metric: "Collected", Value: money(collectedThisMonth) },
                  { Metric: "Billed", Value: money(billedThisMonth) },
                  { Metric: "Total Outstanding (AR)", Value: money(totalAR) },
                  { Metric: "" },
                  { Metric: "Level of Care", Value: "This Month", "Last Month": "Last Month" },
                  ...locRows.map(
                    (r): ExportRow => ({ Metric: r.loc, Value: r.cur, "Last Month": r.prior })
                  ),
                ]}
              />
              <MyRecapButton />
            </div>
          </div>

          {excludedClaims.length > 0 && (
            <div className="rounded-lg bg-surface-card px-4 py-2 text-xs text-surface-muted">
              Excluded from AR (VMAH plans):{" "}
              <b className="text-surface-ink">{money(excludedAR)}</b> across{" "}
              {excludedClaims.length} claim{excludedClaims.length === 1 ? "" : "s"}.
            </div>
          )}

          {multi && (
            <div className="flex flex-wrap gap-2">
              <FacilityChip href="/facility" label="All (combined)" active={selectedId === "all"} />
              {facilities.map((f) => (
                <FacilityChip
                  key={f.id}
                  href={`/facility?facility=${f.id}`}
                  label={f.short_name || f.name}
                  active={selectedId === f.id}
                />
              ))}
            </div>
          )}

          {/* Month picker — Collected & Billed reflect the chosen month */}
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-semibold uppercase tracking-wide text-surface-muted">
              Month:
            </span>
            {availableMonths.map((m) => (
              <FacilityChip
                key={m}
                href={withParams(m)}
                label={monthShort(m)}
                active={curMonthKey === m}
              />
            ))}
          </div>

          {/* Headline numbers */}
          <section className="grid grid-cols-2 gap-4 lg:grid-cols-4">
            <BigStat label="Total AR (Outstanding)" value={money(totalAR)} accent="gold" />
            <BigStat
              label="Expected Revenue"
              value={money(expectedRevenue)}
              accent="secured"
              sub={`${Math.round(EXPECTED_RATE * 100)}% of AR`}
            />
            <BigStat
              label={`Collected · ${monthLabel}${dayRange}`}
              value={money(collectedThisMonth)}
              accent="recovered"
            />
            <BigStat label={`Billed · ${monthLabel}${dayRange}`} value={money(billedThisMonth)} />
          </section>

          {/* Authorizations — active review status */}
          <section className="card p-5">
            <div className="mb-3 font-semibold">Authorizations</div>
            <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
              <BigStat label="Active patients" value={String(authPatients)} />
              <BigStat
                label="Due for review"
                value={String(authDue)}
                accent={authDue > 0 ? "gold" : undefined}
              />
              <BigStat
                label="Past due"
                value={String(authPastDue)}
                accent={authPastDue > 0 ? "risk" : "recovered"}
              />
              <BigStat
                label="Approved / Pending"
                value={`${authApproved} / ${authPending}`}
                accent="secured"
              />
            </div>
          </section>

          {/* Billing vs last month — accurate, data-only trend (no generic text) */}
          {(billedThisMonth > 0 || billedLastMonth > 0) && (
            <section className="card p-5">
              <div className="mb-3 font-semibold">
                Billing vs last month{isCurrentMonthView ? ` · same days (${dayRange.trim().replace(/[()]/g, "")})` : ""}
              </div>
              <div className="grid grid-cols-2 gap-4 md:grid-cols-3">
                <BigStat label={`Billed · ${monthLabel}${dayRange}`} value={money(billedThisMonth)} />
                <BigStat label={`Billed · ${priorMonthLabel}${dayRange}`} value={money(billedLastMonth)} />
                <BigStat
                  label="Change"
                  value={`${billedDelta < 0 ? "−" : "+"}${money(Math.abs(billedDelta))}`}
                  accent={billedDelta < 0 ? "risk" : "recovered"}
                  sub={billedPct != null ? `${billedPct > 0 ? "+" : ""}${billedPct}%` : undefined}
                />
              </div>

              {locRows.length > 0 && (
                <div className="mt-4 overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="text-left text-surface-muted">
                        <th className="th">Level of care</th>
                        <th className="th text-right">Sessions · {monthLabel}{dayRange}</th>
                        <th className="th text-right">Sessions · {priorMonthLabel}{dayRange}</th>
                        <th className="th text-right">Change</th>
                      </tr>
                    </thead>
                    <tbody>
                      {locRows.map((r) => (
                        <tr key={r.loc}>
                          <td className="td font-medium">{r.loc}</td>
                          <td className="td text-right font-mono">{r.cur}</td>
                          <td className="td text-right font-mono text-surface-muted">{r.prior}</td>
                          <td
                            className={`td text-right font-mono ${
                              r.delta < 0 ? "text-risk" : r.delta > 0 ? "text-recovered" : "text-surface-muted"
                            }`}
                          >
                            {r.delta > 0 ? "+" : ""}
                            {r.delta}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {billingNote && (
                <p className="mt-3 text-sm text-surface-ink">{billingNote}</p>
              )}
              {locRows.length === 0 && (
                <p className="mt-2 text-xs text-surface-muted">
                  Import a billed report with CPT units to see the level-of-care breakdown behind this change.
                </p>
              )}
            </section>
          )}

          {/* Facility census — current week: patients, missed groups, missed rev */}
          <CensusPanel summaries={censusSummaries} facName={censusName} />

          {/* Missed groups — who & why (admit-date prorated) */}
          {missedGroups.length > 0 && (
            <section className="card p-5">
              <div className="mb-3 font-semibold">Missed groups — who &amp; why</div>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-surface-muted">
                      <th className="th">Patient</th>
                      <th className="th">Level</th>
                      <th className="th text-center">Missed</th>
                      <th className="th">Reason</th>
                    </tr>
                  </thead>
                  <tbody>
                    {missedGroups.map((m, i) => (
                      <tr key={`${m.patient}-${i}`}>
                        <td className="td font-medium">{m.patient}</td>
                        <td className="td text-surface-muted">{m.loc || "—"}</td>
                        <td className="td text-center font-semibold text-risk">−{m.missed}</td>
                        <td className="td text-surface-muted">{m.reason}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="mt-2 text-xs text-surface-muted">
                Groups already held before a client&apos;s admit date aren&apos;t counted against them.
              </p>
            </section>
          )}

          {/* Patients below reimbursement floor */}
          {belowFloor.length > 0 && (
            <section className="card p-5">
              <div className="mb-3 font-semibold">Patients below reimbursement floor</div>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-surface-muted">
                      <th className="th">Patient</th>
                      <th className="th">Level</th>
                      <th className="th text-right">Paid / day</th>
                      <th className="th text-right">Floor</th>
                    </tr>
                  </thead>
                  <tbody>
                    {belowFloor.map((b, i) => (
                      <tr key={`${b.patient}-${i}`}>
                        <td className="td font-medium">{b.patient}</td>
                        <td className="td text-surface-muted">{b.loc}</td>
                        <td className="td text-right font-mono font-semibold text-risk">{money(b.perDay)}</td>
                        <td className="td text-right font-mono text-surface-muted">{money(b.floor)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="mt-2 text-xs text-surface-muted">
                Current census patients whose most recent payment for their level of care comes in under the per-day floor.
              </p>
            </section>
          )}

          {/* Non-reimbursement risk (marketplace / exchange payers) */}
          {riskAR > 0 && (
            <section className="card border border-risk/40 bg-risk/5 p-5">
              <div className="flex items-center justify-between gap-4">
                <div>
                  <div className="font-semibold text-risk">
                    ⚠ Risk of non-reimbursement
                  </div>
                  <div className="mt-0.5 text-xs text-surface-muted">
                    Marketplace / exchange plans — Highmark, Capital Blue Cross,
                    Independence Blue Cross. Prioritize before these age out.
                  </div>
                </div>
                <div className="shrink-0 text-right">
                  <div className="font-display text-2xl font-bold text-risk">
                    {money(riskAR)}
                  </div>
                  <div className="text-xs text-surface-muted">
                    {totalAR > 0 ? Math.round((riskAR / totalAR) * 100) : 0}% of AR
                  </div>
                </div>
              </div>
            </section>
          )}

          {/* Payments this month by payer */}
          <Breakdown
            title={`Payments collected · ${monthLabel} — by payer`}
            total={collectedThisMonth}
            rows={payRows}
            empty={`No payments recorded yet for ${monthLabel}.`}
            accent="recovered"
          />

          {/* Negotiations */}
          <section className="card p-5">
            <div className="mb-3 font-semibold">Negotiations — expected revenue</div>
            {approvedNegs.length === 0 ? (
              <p className="text-sm text-surface-muted">
                No approved negotiations on file.
              </p>
            ) : (
              <div className="grid grid-cols-2 gap-4 md:grid-cols-3">
                <BigStat
                  label="Awaiting payment"
                  value={String(negOpen)}
                  sub={`${approvedNegs.length} approved on file`}
                />
                <BigStat
                  label="Expected revenue"
                  value={money(negExpected)}
                  accent="secured"
                  sub="not yet landed"
                />
                <BigStat
                  label="Landing within 14 days"
                  value={money(negDueSoon)}
                  accent="recovered"
                  sub={`paid ~${NEG_PAY_LAG_DAYS} days after approval`}
                />
              </div>
            )}
          </section>

          {/* Money Outlook — moved to the bottom */}
          <MoneyOutlookPanel outlooks={outlooks} />
        </div>
      </main>
    </>
  );
}

function FacilityChip({
  href,
  label,
  active,
}: {
  href: string;
  label: string;
  active: boolean;
}) {
  return (
    <Link
      href={href}
      className={`badge border transition ${
        active
          ? "border-command bg-command text-command-text"
          : "border-surface-border bg-surface text-surface-muted hover:border-surface-muted"
      }`}
    >
      {label}
    </Link>
  );
}

function BigStat({
  label,
  value,
  sub,
  accent,
}: {
  label: string;
  value: string;
  sub?: string;
  accent?: "recovered" | "gold" | "secured" | "risk";
}) {
  const color =
    accent === "recovered"
      ? "text-recovered"
      : accent === "gold"
        ? "text-gold"
        : accent === "secured"
          ? "text-secured"
          : accent === "risk"
            ? "text-risk"
            : "text-surface-ink";
  return (
    <div className="card p-4">
      <div className="label">{label}</div>
      <div className={`font-display text-2xl font-bold ${color}`}>{value}</div>
      {sub && <div className="mt-0.5 text-xs text-surface-muted">{sub}</div>}
    </div>
  );
}

// A titled total with a per-payer bar breakdown (biggest first).
function Breakdown({
  title,
  total,
  rows,
  empty,
  accent,
  flagRisk = false,
}: {
  title: string;
  total: number;
  rows: [string, number][];
  empty: string;
  accent: "gold" | "recovered";
  flagRisk?: boolean;
}) {
  const max = rows.length ? rows[0][1] : 0;
  return (
    <section className="card p-5">
      <div className="mb-3 flex items-center justify-between">
        <span className="font-semibold">{title}</span>
        <span className="font-mono text-sm text-surface-muted">{money(total)}</span>
      </div>
      {rows.length === 0 ? (
        <p className="text-sm text-surface-muted">{empty}</p>
      ) : (
        <div className="space-y-2">
          {rows.map(([payer, amt]) => {
            const risk = flagRisk && isRiskPayer(payer);
            const bar = risk
              ? "bg-risk"
              : accent === "gold"
                ? "bg-gold"
                : "bg-recovered";
            return (
              <div key={payer} className="flex items-center gap-3">
                <div
                  className={`flex w-44 shrink-0 items-center gap-1 truncate text-sm font-medium ${
                    risk ? "text-risk" : ""
                  }`}
                  title={risk ? `${payer} — non-reimbursement risk` : payer}
                >
                  <span className="truncate">{payer}</span>
                  {risk && <span title="Marketplace / exchange — non-reimbursement risk">⚠</span>}
                </div>
                <div className="h-2.5 flex-1 overflow-hidden rounded-full bg-surface">
                  <div
                    className={`h-full rounded-full ${bar}`}
                    style={{ width: `${max > 0 ? Math.max(3, (amt / max) * 100) : 0}%` }}
                  />
                </div>
                <div className="w-28 shrink-0 text-right font-mono text-sm">{money(amt)}</div>
                <div className="w-12 shrink-0 text-right text-xs text-surface-muted">
                  {total > 0 ? Math.round((amt / total) * 100) : 0}%
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
