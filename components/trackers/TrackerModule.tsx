"use client";

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { selectAll } from "@/lib/supabase/page";
import { money } from "@/lib/format";
import { normFacility } from "@/lib/import/parse";
import { payerBucket, matchesPayer } from "@/lib/payer";
import { periodOf } from "@/lib/import/parseTrackers";
import type { Facility } from "@/lib/types";

// "2026-06" -> "Jun 2026" for the month dropdown.
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function monthLabel(ym: string): string {
  const m = ym.match(/^(\d{4})-(\d{2})$/);
  if (!m) return ym;
  return `${MONTHS[Number(m[2]) - 1] ?? m[2]} ${m[1]}`;
}

const num = (v: unknown) => (typeof v === "number" ? v : 0);

// Current work-week range (Mon–Sat) for the report subtitle, e.g. "Dec 7–Dec 12, 2026".
function currentWeekRange(): string {
  const now = new Date();
  const mon = new Date(now);
  mon.setDate(now.getDate() - ((now.getDay() + 6) % 7)); // back to Monday
  const sat = new Date(mon);
  sat.setDate(mon.getDate() + 5);
  const f = (d: Date) => d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  return `${f(mon)}–${f(sat)}, ${sat.getFullYear()}`;
}
// Make a facility name safe for a filename.
const safeName = (s: string) => s.replace(/[^\w.-]+/g, "_").replace(/^_+|_+$/g, "") || "Facility";

// Sentinel facility filter for the drill-down "— No facility —" bubble: claims
// whose facility_id is null or doesn't resolve to a known facility.
const NO_FACILITY = "__nofac__";

// Per-payer directions ("playbook") with optional example files.
type PlaybookAttach = { name: string; path: string; size?: number; type?: string };
type Playbook = { instructions: string; attachments: PlaybookAttach[] };
const PLAYBOOK_BUCKET = "attachments";
const slug = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "payer";

export type ColumnKind =
  | "text"
  | "money"
  | "num"
  | "pct"
  | "date"
  | "select"
  | "notes";

export interface ColumnDef {
  key: string;
  label: string;
  kind?: ColumnKind;
  options?: string[];
  editable?: boolean;
  min?: string; // min-width class suffix, e.g. "min-w-[10rem]"
  // Read-only derived value computed from the whole row (e.g. total, percent).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  compute?: (row: Record<string, any>) => unknown;
  // Value to sort by when this column's header is clicked. Needed for computed
  // columns whose displayed text doesn't sort meaningfully (e.g. an appeal
  // deadline whose label is "⛔ PAST DUE · …" but should sort by days-left).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sortValue?: (row: Record<string, any>) => number | string;
}

export interface TrackerConfig {
  table: string;
  statusKey?: string;
  statusOptions?: string[];
  // When set, show a Payer dropdown that buckets this column (payer / payment
  // source / status text) into payer families (BCBS, Aetna, Cigna, …).
  payerKey?: string;
  searchKeys: string[];
  columns: ColumnDef[];
  parse: (buf: ArrayBuffer) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    rows: Array<Record<string, any> & { facility_name: string }>;
    facilities: string[];
  };
  // Import behaviour:
  //  - default: replace all rows for the mapped facilities.
  //  - importMode "append": only insert (never delete) — for historical logs.
  //  - importMode "replace_period": replace only the month(s) in the file for
  //    the mapped facilities (payments accumulate month over month). Uses
  //    the `period` column (YYYY-MM).
  //  - importKey: upsert by this column; existing rows keep their non-fact
  //    columns (notes etc.), only importFactKeys are refreshed.
  importMode?: "replace" | "append" | "replace_period";
  importKey?: string;
  importFactKeys?: string[];
  // Fact keys whose BLANK incoming value should NOT overwrite an existing value
  // on re-import (e.g. a payment date that only some upload rows carry) — the
  // upload fills it in, but a later blank cell never erases what's there.
  importSkipBlankKeys?: string[];
  // When set, show a Month dropdown that filters rows by the month derived from
  // this date field (e.g. "deposit_date") — lets you view prior months.
  monthFrom?: string;
  // Set false for read-only "visual" reports (e.g. Billed) so the import log
  // doesn't talk about preserving notes.
  preservesNotes?: boolean;
  // Optional "clean weekly report" export: a trimmed set of columns, downloaded
  // per-facility or as a .zip with one file per facility. Separate from the raw
  // ↓ Export (which dumps every tracker column for the current filter).
  reportExport?: {
    title: string; // report heading, e.g. "Repricing Weekly Report"
    filenameBase: string; // file prefix, e.g. "Repricing_Weekly_Report"
    columns: {
      label: string;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      value: (r: Record<string, any>) => unknown;
      fmt?: "money" | "pct";
    }[];
  };
  // Optional summary/analytics block rendered above the table (uses the
  // currently-filtered rows).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  renderSummary?: (rows: Array<Record<string, any>>) => React.ReactNode;
  // Optional extra dropdown filter(s) rendered next to the status filter.
  // Each option keeps only rows for which test() returns true.
  extraFilters?: {
    label: string; // dropdown placeholder, e.g. "All reviews"
    options: {
      value: string;
      label: string;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      test: (r: Record<string, any>) => boolean;
    }[];
  };
  // Optional boolean "bucket" column (e.g. discharged) with an Active/Archived
  // toggle and a per-row move action.
  archiveKey?: string;
  archiveLabels?: { active: string; archived: string; action: string; unaction: string };
  // Optional: choosing this status value on a row runs a custom action instead
  // of a normal save (e.g. "Back to Collections" pushes the claim + note back).
  // On success the row is removed from the list.
  actionStatus?: {
    value: string;
    confirm?: string;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    run: (row: Record<string, any>) => Promise<{ ok: boolean; message: string }>;
  };
  // Label for the add-row button (default "Add patient").
  addLabel?: string;
  // When set, rows are displayed sorted A–Z (case-insensitive) by this column,
  // e.g. "patient_name". Purely a display order; import/export are unaffected.
  defaultSortKey?: string;
  // When set, the table collapses to ONE line per distinct `key` value (scoped
  // per facility) instead of one row per record — e.g. Payments shows each
  // patient once with their summed reimbursement, not every date of service.
  // Search / month / facility / payer filters still apply to the underlying
  // rows first, so you can look a patient up and see their total. Editing is
  // disabled in this view (it's a read-only rollup).
  collapseBy?: {
    key: string;
    keyLabel: string;
    sumKeys: { key: string; label: string }[];
    textKeys?: { key: string; label: string }[];
    countLabel: string;
  };
  // When set, the page opens as a facility → payer → claims drill-down: facility
  // "bubbles" (each totaling its claims) → click one → payer bubbles for that
  // facility → click one → the claims table. Reuses the facility + payer filters
  // under the hood, so search/status still narrow every level.
  drilldown?: {
    chargeKey: string; // money column summed as the group's "charged" total
    collectedKeys: string[]; // money columns summed as the group's "collected" total
    // When set, a row's collectedKeys only count toward "collected" if this
    // returns true (e.g. only Approved/paid claims count as collected).
    collectedWhen?: (row: Record<string, unknown>) => boolean;
    // When set, clicking a PAYER bubble first opens a "how to handle this payer"
    // directions pop-up (loaded from this table, keyed by payer family). Read by
    // anyone; edited by management. Empty directions drill straight to claims
    // (management still gets the editor).
    playbookTable?: string;
  };
  // Pre-selects an extraFilters option on first load (e.g. a queue page that
  // opens on "open / needs follow-up"). Must match an extraFilters value.
  defaultExtraFilter?: string;
  // Custom row ordering (e.g. payer work-priority queue). Takes precedence over
  // defaultSortKey when set.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sortCompare?: (a: Record<string, any>, b: Record<string, any>) => number;
  // Optional KPI summary bar rendered above the table. Receives the currently
  // filtered rows. Each tile: label, value, optional sub + tone.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  summaryKpis?: (rows: Record<string, any>[]) => {
    label: string;
    value: string;
    sub?: string;
    tone?: "ink" | "green" | "gold" | "risk" | "blue";
  }[];
  // Group the table body into sections by this column's value, in this order
  // (values not listed fall into a trailing "Other" group). Each section gets a
  // header with its count and (optional) a totals string.
  groupByStatus?: {
    key: string;
    order: string[];
    labels?: Record<string, string>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    groupTotals?: (rows: Record<string, any>[]) => string;
  };
}

type Row = Record<string, unknown> & { id: string; facility_id: string | null };

function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

function fmt(kind: ColumnKind | undefined, v: unknown): string {
  if (kind === "money") return money(typeof v === "number" ? v : 0);
  if (kind === "pct")
    return typeof v === "number" ? `${(v * 100).toFixed(1)}%` : "—";
  if (kind === "num") return v == null || v === "" ? "—" : String(v);
  return v == null || v === "" ? "—" : String(v);
}

export default function TrackerModule({
  facilities,
  userId,
  config,
  isManagement = false,
  readOnly = false,
}: {
  facilities: Facility[];
  userId: string;
  config: TrackerConfig;
  isManagement?: boolean;
  readOnly?: boolean;
}) {
  const supabase = useMemo(() => createClient(), []);

  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [facilityFilter, setFacilityFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState("all");
  const [payerFilter, setPayerFilter] = useState("all");
  // Drill-down: "View all payers" jumps to the claims table for a facility
  // without picking one payer (payerFilter stays "all", matching every payer).
  const [drillAllPayers, setDrillAllPayers] = useState(false);
  // Per-payer directions ("playbook"): payer family → instructions, and the
  // payer whose pop-up is currently open.
  const [playbooks, setPlaybooks] = useState<Record<string, Playbook>>({});
  const [playbookFor, setPlaybookFor] = useState<string | null>(null);
  const [monthFilter, setMonthFilter] = useState("all");
  const [search, setSearch] = useState("");
  const [saveState, setSaveState] = useState("");
  const [showImport, setShowImport] = useState(false);
  const [showReport, setShowReport] = useState(false);
  const [reportSel, setReportSel] = useState<string[]>([]);
  const [reportBusy, setReportBusy] = useState(false);
  const [extraFilter, setExtraFilter] = useState(config.defaultExtraFilter ?? "all");
  // Interactive column-header sort. null = use the config's default order.
  const [sort, setSort] = useState<{ key: string; dir: 1 | -1 } | null>(null);
  // Click a header: 1st = ascending, 2nd = descending, 3rd = back to default.
  const cycleSort = (key: string) =>
    setSort((s) =>
      !s || s.key !== key ? { key, dir: 1 } : s.dir === 1 ? { key, dir: -1 } : null
    );
  const [archiveView, setArchiveView] = useState<"active" | "archived">("active");
  // Month-based trackers (payments, billed) can hold years of rows. By default
  // load only the last few months so the page is fast; "Show all months" lifts
  // the bound when the full history is actually needed. Nothing is hidden — it's
  // one click away.
  const monthBounded = config.importMode === "replace_period";
  const [allMonths, setAllMonths] = useState(false);
  const hasActions = !readOnly && (Boolean(config.archiveKey) || isManagement);

  const load = useCallback(async () => {
    setLoading(true);
    // Cutoff = first day of the month, 3 months back (as "YYYY-MM").
    const cut = new Date();
    cut.setDate(1);
    cut.setMonth(cut.getMonth() - 3);
    const cutoffYM = `${cut.getFullYear()}-${String(cut.getMonth() + 1).padStart(2, "0")}`;
    const data = await selectAll<Row>((f, t) => {
      let q = supabase
        .from(config.table)
        .select("*")
        .order("created_at", { ascending: false });
      // NO_FACILITY loads everything (it's an unresolved-id bucket filtered
      // client-side in `filtered`); a real id filters at the DB for speed.
      if (facilityFilter !== "all" && facilityFilter !== NO_FACILITY)
        q = q.eq("facility_id", facilityFilter);
      if (monthBounded && !allMonths) q = q.gte("period", cutoffYM);
      return q.range(f, t);
    });
    setRows(data);
    setLoading(false);
  }, [supabase, config.table, facilityFilter, monthBounded, allMonths]);

  useEffect(() => {
    load();
  }, [load]);

  // Load per-payer directions once (small table) when the drill-down enables it.
  const playbookTable = config.drilldown?.playbookTable;
  useEffect(() => {
    if (!playbookTable) return;
    let alive = true;
    (async () => {
      const { data } = await supabase.from(playbookTable).select("payer, instructions, attachments");
      if (!alive || !data) return;
      const map: Record<string, Playbook> = {};
      for (const row of data as { payer: string; instructions: string; attachments: unknown }[]) {
        map[row.payer] = {
          instructions: row.instructions ?? "",
          attachments: Array.isArray(row.attachments) ? (row.attachments as PlaybookAttach[]) : [],
        };
      }
      setPlaybooks(map);
    })();
    return () => {
      alive = false;
    };
  }, [supabase, playbookTable]);

  // Clicking a payer bubble: if it has directions/files (or the viewer is
  // management), open the pop-up first; otherwise drill straight to the claims.
  const openPayer = useCallback(
    (payer: string) => {
      const pb = playbooks[payer];
      const has = Boolean(pb?.instructions.trim()) || Boolean(pb?.attachments.length);
      if (playbookTable && (isManagement || has)) setPlaybookFor(payer);
      else setPayerFilter(payer);
    },
    [playbookTable, isManagement, playbooks]
  );

  const savePlaybook = useCallback(
    async (payer: string, instructions: string) => {
      if (!playbookTable) return;
      setPlaybooks((prev) => ({
        ...prev,
        [payer]: { instructions, attachments: prev[payer]?.attachments ?? [] },
      }));
      await supabase.from(playbookTable).upsert(
        { payer, instructions, updated_by: userId, updated_at: new Date().toISOString() },
        { onConflict: "payer" }
      );
    },
    [supabase, playbookTable, userId]
  );

  // Upload an example file into the private attachments bucket and record it on
  // the payer's playbook row.
  const uploadPlaybookFile = useCallback(
    async (payer: string, file: File) => {
      if (!playbookTable) return;
      setSaveState("Uploading…");
      const path = `payer-playbooks/${slug(payer)}/${Date.now()}-${file.name}`;
      const { error } = await supabase.storage.from(PLAYBOOK_BUCKET).upload(path, file, {
        upsert: false,
        contentType: file.type || undefined,
      });
      if (error) {
        setSaveState(`Error: ${error.message}`);
        return;
      }
      const att: PlaybookAttach = { name: file.name, path, size: file.size, type: file.type };
      const next = [...(playbooks[payer]?.attachments ?? []), att];
      setPlaybooks((prev) => ({
        ...prev,
        [payer]: { instructions: prev[payer]?.instructions ?? "", attachments: next },
      }));
      await supabase.from(playbookTable).upsert(
        { payer, attachments: next, updated_by: userId, updated_at: new Date().toISOString() },
        { onConflict: "payer" }
      );
      setSaveState("Uploaded");
      setTimeout(() => setSaveState(""), 1200);
    },
    [supabase, playbookTable, userId, playbooks]
  );

  const removePlaybookFile = useCallback(
    async (payer: string, path: string) => {
      if (!playbookTable) return;
      const next = (playbooks[payer]?.attachments ?? []).filter((a) => a.path !== path);
      setPlaybooks((prev) => ({
        ...prev,
        [payer]: { instructions: prev[payer]?.instructions ?? "", attachments: next },
      }));
      await supabase.storage.from(PLAYBOOK_BUCKET).remove([path]);
      await supabase.from(playbookTable).upsert(
        { payer, attachments: next, updated_by: userId, updated_at: new Date().toISOString() },
        { onConflict: "payer" }
      );
    },
    [supabase, playbookTable, userId, playbooks]
  );

  const downloadPlaybookFile = useCallback(
    async (path: string) => {
      const { data } = await supabase.storage.from(PLAYBOOK_BUCKET).createSignedUrl(path, 120);
      if (data?.signedUrl) window.open(data.signedUrl, "_blank");
    },
    [supabase]
  );

  const saveCell = useCallback(
    async (id: string, key: string, value: unknown) => {
      // Special status → run a custom action (e.g. push back to Collections)
      // and remove the row on success, rather than a normal field save.
      const act = config.actionStatus;
      if (act && key === config.statusKey && value === act.value) {
        const row = rows.find((r) => r.id === id);
        if (!row) return;
        if (act.confirm && !confirm(act.confirm)) return;
        setSaveState("Working…");
        try {
          const res = await act.run(row);
          setSaveState(res.message);
          if (res.ok) setRows((prev) => prev.filter((r) => r.id !== id));
        } catch (e) {
          setSaveState(`Error: ${e instanceof Error ? e.message : "action failed"}`);
        }
        setTimeout(() => setSaveState(""), 8000);
        return;
      }
      setRows((prev) =>
        prev.map((r) => (r.id === id ? { ...r, [key]: value } : r))
      );
      setSaveState("Saving…");
      const { error } = await supabase
        .from(config.table)
        .update({ [key]: value, updated_by: userId, updated_at: new Date().toISOString() })
        .eq("id", id);
      setSaveState(error ? `Error: ${error.message}` : "Saved");
      if (!error) setTimeout(() => setSaveState(""), 1000);
    },
    [supabase, config.table, config.actionStatus, config.statusKey, userId, rows]
  );

  const addRow = useCallback(async () => {
    const fid =
      facilityFilter !== "all" && facilityFilter !== NO_FACILITY
        ? facilityFilter
        : facilities[0]?.id ?? "";
    if (!fid) {
      setSaveState("Add a facility first");
      return;
    }
    setSaveState("Adding…");
    const { data, error } = await supabase
      .from(config.table)
      .insert({ facility_id: fid, updated_by: userId })
      .select()
      .single();
    if (error) {
      setSaveState(`Error: ${error.message}`);
      return;
    }
    // Make sure the new row is visible under the current facility filter.
    if (facilityFilter !== "all" && facilityFilter !== fid) {
      setFacilityFilter(fid);
    }
    setRows((prev) => [data as Row, ...prev]);
    setSaveState("Added — fill in the row");
    setTimeout(() => setSaveState(""), 1500);
  }, [supabase, config.table, userId, facilityFilter, facilities]);

  const facName = useCallback(
    (id: string | null) => {
      const f = facilities.find((x) => x.id === id);
      return f?.short_name || f?.name || "";
    },
    [facilities]
  );

  const del = useCallback(
    async (id: string) => {
      if (!confirm("Delete this row? This cannot be undone.")) return;
      setRows((prev) => prev.filter((r) => r.id !== id));
      const { error } = await supabase.from(config.table).delete().eq("id", id);
      setSaveState(error ? `Error: ${error.message}` : "Deleted");
      if (!error) setTimeout(() => setSaveState(""), 1000);
    },
    [supabase, config.table]
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const kept = rows.filter((r) => {
      // Drill-down "— No facility —" bucket: keep only rows whose facility_id
      // doesn't resolve to a known facility name.
      if (facilityFilter === NO_FACILITY && facName(r.facility_id)) return false;
      if (config.archiveKey) {
        const archived = Boolean(r[config.archiveKey]);
        if (archiveView === "active" && archived) return false;
        if (archiveView === "archived" && !archived) return false;
      }
      if (
        config.statusKey &&
        statusFilter !== "all" &&
        String(r[config.statusKey] ?? "").trim() !== statusFilter
      )
        return false;
      if (config.payerKey && !matchesPayer(r[config.payerKey], payerFilter)) return false;
      if (config.extraFilters && extraFilter !== "all") {
        const opt = config.extraFilters.options.find((o) => o.value === extraFilter);
        if (opt && !opt.test(r)) return false;
      }
      if (config.monthFrom && monthFilter !== "all") {
        const m = periodOf(String(r[config.monthFrom] ?? ""), String(r.period ?? ""));
        if (m !== monthFilter) return false;
      }
      if (q) {
        const hay = config.searchKeys
          .map((k) => String(r[k] ?? ""))
          .join(" ")
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    if (sort) {
      // Interactive header sort: use the column's sortValue, else its computed
      // value, else the raw field. Numbers compare numerically; strings via
      // locale-aware numeric compare.
      const col = config.columns.find((c) => c.key === sort.key);
      const valOf = (r: Record<string, unknown>): number | string => {
        if (col?.sortValue) return col.sortValue(r);
        const raw = col?.compute ? col.compute(r) : r[sort.key];
        return typeof raw === "number" ? raw : String(raw ?? "");
      };
      kept.sort((a, b) => {
        const va = valOf(a);
        const vb = valOf(b);
        let cmp: number;
        if (typeof va === "number" && typeof vb === "number") cmp = va - vb;
        else cmp = String(va).localeCompare(String(vb), undefined, { sensitivity: "base", numeric: true });
        return cmp * sort.dir;
      });
    } else if (config.sortCompare) {
      kept.sort(config.sortCompare);
    } else if (config.defaultSortKey) {
      const sk = config.defaultSortKey;
      kept.sort((a, b) =>
        String(a[sk] ?? "").localeCompare(String(b[sk] ?? ""), undefined, {
          sensitivity: "base",
          numeric: true,
        })
      );
    }
    return kept;
  }, [rows, statusFilter, payerFilter, extraFilter, monthFilter, search, config, archiveView, facilityFilter, facName, sort]);

  // Collapsed rollup: one line per distinct key value (per facility). Sums the
  // money columns and gathers a few text columns (distinct values). Built from
  // the already-filtered rows so search/month/facility all narrow it first.
  const collapsed = useMemo(() => {
    const cb = config.collapseBy;
    if (!cb) return [] as Array<{
      gid: string;
      facility_id: string | null;
      label: string;
      count: number;
      sums: Record<string, number>;
      texts: Record<string, string>;
    }>;
    const map = new Map<
      string,
      {
        gid: string;
        facility_id: string | null;
        label: string;
        count: number;
        sums: Record<string, number>;
        textSets: Record<string, Set<string>>;
      }
    >();
    for (const r of filtered) {
      const kv = String(r[cb.key] ?? "—").trim() || "—";
      const gid = `${r.facility_id ?? ""}::${kv.toLowerCase()}`;
      let g = map.get(gid);
      if (!g) {
        g = {
          gid,
          facility_id: r.facility_id,
          label: kv,
          count: 0,
          sums: {},
          textSets: {},
        };
        map.set(gid, g);
      }
      g.count += 1;
      for (const sk of cb.sumKeys) {
        const n = typeof r[sk.key] === "number" ? (r[sk.key] as number) : 0;
        g.sums[sk.key] = (g.sums[sk.key] ?? 0) + n;
      }
      for (const tk of cb.textKeys ?? []) {
        const val = String(r[tk.key] ?? "").trim();
        if (val) (g.textSets[tk.key] ??= new Set()).add(val);
      }
    }
    return Array.from(map.values())
      .map((g) => ({
        gid: g.gid,
        facility_id: g.facility_id,
        label: g.label,
        count: g.count,
        sums: g.sums,
        texts: Object.fromEntries(
          Object.entries(g.textSets).map(([k, set]) => {
            const arr = Array.from(set);
            return [k, arr.length > 2 ? `${arr.slice(0, 2).join(", ")} +${arr.length - 2}` : arr.join(", ")];
          })
        ),
      }))
      .sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: "base" }));
  }, [filtered, config.collapseBy]);

  // ----- Facility → payer → claims drill-down -----
  // Which level we're on. facilityFilter "all" → pick a facility; a facility
  // chosen but payer "all" → pick a payer; both chosen → the claims table.
  const drill = config.drilldown;
  const drillLevel: "facility" | "payer" | "table" = !drill
    ? "table"
    : facilityFilter === "all"
      ? "facility"
      : config.payerKey && payerFilter === "all" && !drillAllPayers
        ? "payer"
        : "table";

  // Bubble cards for the current level, grouped from the already-filtered rows
  // (so search/status narrow the bubbles too). Sorted by charged, biggest first.
  const bubbles = useMemo(() => {
    if (!drill || drillLevel === "table") return [];
    const map = new Map<
      string,
      { id: string; label: string; count: number; charge: number; collected: number }
    >();
    for (const r of filtered) {
      // At facility level, every claim whose facility_id doesn't resolve to a
      // known facility (null OR an id not in this user's list) collapses into
      // ONE "no facility" bucket, so there's a single "— No facility —" bubble
      // instead of one per stray id.
      const fname = drillLevel === "facility" ? facName(r.facility_id) : "";
      const id =
        drillLevel === "facility"
          ? fname
            ? r.facility_id ?? ""
            : NO_FACILITY
          : payerBucket(r[config.payerKey!]) || "—";
      const label =
        drillLevel === "facility"
          ? fname || "— No facility —"
          : payerBucket(r[config.payerKey!]) || "— No payer —";
      let g = map.get(id);
      if (!g) {
        g = { id, label, count: 0, charge: 0, collected: 0 };
        map.set(id, g);
      }
      g.count += 1;
      g.charge += num(r[drill.chargeKey]);
      if (!drill.collectedWhen || drill.collectedWhen(r))
        for (const k of drill.collectedKeys) g.collected += num(r[k]);
    }
    return Array.from(map.values()).sort((a, b) => b.charge - a.charge);
  }, [drill, drillLevel, filtered, config.payerKey, facName]);

  // Totals across the shown bubbles (for the header line at each level).
  const bubbleTotals = useMemo(() => {
    return bubbles.reduce(
      (s, b) => ({
        count: s.count + b.count,
        charge: s.charge + b.charge,
        collected: s.collected + b.collected,
      }),
      { count: 0, charge: 0, collected: 0 }
    );
  }, [bubbles]);

  // Payer families present in the data, for the payer dropdown.
  const payerOptions = useMemo(() => {
    if (!config.payerKey) return [] as string[];
    return Array.from(new Set(rows.map((r) => payerBucket(r[config.payerKey!])))).sort();
  }, [rows, config.payerKey]);

  // Distinct months present in the data (newest first) for the Month dropdown.
  const monthOptions = useMemo(() => {
    if (!config.monthFrom) return [];
    const set = new Set<string>();
    for (const r of rows) {
      const m = periodOf(String(r[config.monthFrom] ?? ""), String(r.period ?? ""));
      if (m) set.add(m);
    }
    return Array.from(set).sort().reverse();
  }, [rows, config]);

  // Newest record's created_at = the last time data was imported into this
  // tracker (imports insert fresh rows; edits only touch updated_at). Shown in
  // the toolbar so the date of the last import is always visible. Reflects the
  // selected facility when one is filtered.
  const lastImportAt = useMemo(() => {
    let max = "";
    for (const r of rows) {
      const c = String(r.created_at ?? "");
      if (c > max) max = c;
    }
    return max;
  }, [rows]);

  // Only render a window of rows so big tabs stay fast (totals/export still
  // use the full filtered set).
  const RENDER_CAP = 200;
  const visible = filtered.slice(0, RENDER_CAP);
  const hidden = filtered.length - visible.length;

  const exportXlsx = async () => {
    const XLSX = await import("xlsx");
    const data = filtered.map((r) => {
      const o: Record<string, unknown> = { Facility: facName(r.facility_id) };
      for (const c of config.columns) o[c.label] = c.compute ? c.compute(r) : r[c.key];
      return o;
    });
    const ws = XLSX.utils.json_to_sheet(data);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, config.table.slice(0, 28));
    const fac = facilityFilter !== "all" ? `-${facName(facilityFilter)}` : "";
    XLSX.writeFile(wb, `${config.table}${fac}.xlsx`);
  };

  // Clean weekly report: trimmed columns (config.reportExport), one facility per
  // file. One facility → a single .xlsx; several → a .zip of per-facility files.
  // Pulls the full claim set for each facility (ignores search/status filters) so
  // every claim for that facility is on the report.
  const runReport = async (facilityIds: string[]) => {
    const rep = config.reportExport;
    if (!rep || facilityIds.length === 0) return;
    setReportBusy(true);
    try {
      const XLSX = await import("xlsx");
      const all = await selectAll<Row>((f, t) =>
        supabase.from(config.table).select("*").in("facility_id", facilityIds).range(f, t)
      );
      const groups = new Map<string, Row[]>();
      for (const id of facilityIds) groups.set(id, []);
      for (const r of all) groups.get(r.facility_id ?? "")?.push(r);

      const buildWB = (facLabel: string, frows: Row[]) => {
        const aoa: unknown[][] = [
          [`${rep.title} — ${facLabel}`],
          [`Week of ${currentWeekRange()}  ·  all repricing claims (${frows.length})`],
          [],
          rep.columns.map((c) => c.label),
        ];
        for (const r of frows) aoa.push(rep.columns.map((c) => c.value(r)));
        const ws = XLSX.utils.aoa_to_sheet(aoa);
        const dataStart = 4; // 0-based row index where data begins
        rep.columns.forEach((c, ci) => {
          if (!c.fmt) return;
          for (let ri = 0; ri < frows.length; ri++) {
            const cell = ws[XLSX.utils.encode_cell({ r: dataStart + ri, c: ci })];
            if (cell && typeof cell.v === "number")
              cell.z = c.fmt === "money" ? "$#,##0.00" : "0.0%";
          }
        });
        ws["!cols"] = rep.columns.map((c) => ({ wch: Math.max(12, c.label.length + 2) }));
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, facLabel.slice(0, 28) || "Report");
        return wb;
      };

      if (facilityIds.length === 1) {
        const id = facilityIds[0];
        const label = facName(id) || "Facility";
        XLSX.writeFile(buildWB(label, groups.get(id) ?? []), `${rep.filenameBase}-${safeName(label)}.xlsx`);
      } else {
        const JSZip = (await import("jszip")).default;
        const zip = new JSZip();
        for (const id of facilityIds) {
          const label = facName(id) || id;
          const buf = XLSX.write(buildWB(label, groups.get(id) ?? []), { type: "array", bookType: "xlsx" });
          zip.file(`${rep.filenameBase}-${safeName(label)}.xlsx`, buf);
        }
        const blob = await zip.generateAsync({ type: "blob" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `${rep.filenameBase}-${facilityIds.length}-facilities.zip`;
        a.click();
        URL.revokeObjectURL(url);
      }
      setShowReport(false);
    } catch (e) {
      setSaveState(`Report error: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setReportBusy(false);
    }
  };

  // Re-file every currently-shown row to a chosen facility (management).
  const bulkReassign = async (fid: string) => {
    const ids = filtered.map((r) => r.id);
    if (!ids.length) return;
    if (!confirm(`Move ${ids.length} shown row(s) to ${facName(fid)}?`)) return;
    setSaveState("Moving…");
    for (const slice of chunk(ids, 200)) {
      const { error } = await supabase
        .from(config.table)
        .update({ facility_id: fid })
        .in("id", slice);
      if (error) {
        setSaveState(`Error: ${error.message}`);
        return;
      }
    }
    setSaveState("Moved");
    load();
  };

  // Shared row renderer — the flat list and the grouped-by-status body use the
  // exact same markup, so grouping changes nothing for trackers that don't opt in.
  const renderRow = (r: Row, i: number) => (
    <tr key={r.id} className={i % 2 ? "bg-surface/40" : "bg-surface-card"}>
      <td className="td sticky left-0 bg-inherit">
        {readOnly ? (
          <span className="text-xs text-surface-muted">{facName(r.facility_id)}</span>
        ) : (
          <select
            value={r.facility_id ?? ""}
            onChange={(e) => saveCell(r.id, "facility_id", e.target.value || null)}
            className="cell-input min-w-[9rem] text-xs"
          >
            <option value="">— facility —</option>
            {facilities.map((f) => (
              <option key={f.id} value={f.id}>
                {f.short_name || f.name}
              </option>
            ))}
          </select>
        )}
      </td>
      {config.columns.map((c) => (
        <td key={c.key} className="td">
          <Cell
            col={readOnly ? { ...c, editable: false } : c}
            value={c.compute ? c.compute(r) : r[c.key]}
            onSave={(v) => saveCell(r.id, c.key, v)}
          />
        </td>
      ))}
      {hasActions && (
        <td className="td whitespace-nowrap">
          {config.archiveKey && config.archiveLabels && (
            <button
              onClick={() => saveCell(r.id, config.archiveKey!, !r[config.archiveKey!])}
              className="mr-2 rounded-md border border-surface-border px-2 py-1 text-xs font-semibold text-surface-muted hover:bg-surface"
            >
              {r[config.archiveKey] ? config.archiveLabels.unaction : config.archiveLabels.action}
            </button>
          )}
          {isManagement && (
            <button
              onClick={() => del(r.id)}
              className="rounded-md border border-surface-border px-2 py-1 text-xs font-semibold text-risk hover:bg-risk/10"
            >
              Delete
            </button>
          )}
        </td>
      )}
    </tr>
  );

  // Optional: group the filtered rows into status sections (negotiations). Rows
  // keep their current sort order (e.g. date signed newest-first) within a group.
  const gcfg = config.groupByStatus;
  const normGroup = (v: unknown) => String(v ?? "").trim();
  const statusGroups =
    gcfg != null
      ? [
          ...gcfg.order.map((s) => ({
            key: s,
            label: gcfg.labels?.[s] ?? (s || "—"),
            rows: filtered.filter((r) => normGroup(r[gcfg.key]) === s),
          })),
          {
            key: "__other",
            label: "Other",
            rows: filtered.filter((r) => !gcfg.order.includes(normGroup(r[gcfg.key]))),
          },
        ].filter((g) => g.rows.length > 0)
      : null;

  const kpis = config.summaryKpis ? config.summaryKpis(filtered) : null;
  const kpiTone = (t?: string) =>
    t === "green"
      ? "text-brand-green"
      : t === "gold"
        ? "text-gold"
        : t === "risk"
          ? "text-risk"
          : t === "blue"
            ? "text-brand-blue"
            : "text-surface-ink";

  return (
    <div className="flex h-full flex-col">
      {/* toolbar */}
      <div className="flex flex-wrap items-center gap-3 border-b border-surface-border bg-surface-card px-6 py-3">
        {drill ? (
          <div className="flex items-center gap-1 text-sm">
            <button
              onClick={() => {
                setFacilityFilter("all");
                setPayerFilter("all");
                setDrillAllPayers(false);
              }}
              className={`rounded-md px-2 py-1 font-semibold ${
                drillLevel === "facility"
                  ? "text-surface-ink"
                  : "text-brand-blue hover:bg-surface"
              }`}
            >
              All facilities
            </button>
            {facilityFilter !== "all" && (
              <>
                <span className="text-surface-muted">›</span>
                <button
                  onClick={() => {
                    setPayerFilter("all");
                    setDrillAllPayers(false);
                  }}
                  className={`rounded-md px-2 py-1 font-semibold ${
                    drillLevel === "payer"
                      ? "text-surface-ink"
                      : "text-brand-blue hover:bg-surface"
                  }`}
                >
                  {facilityFilter === NO_FACILITY
                    ? "No facility"
                    : facName(facilityFilter) || "Facility"}
                </button>
              </>
            )}
            {drillLevel === "table" && (
              <>
                <span className="text-surface-muted">›</span>
                <span className="rounded-md px-2 py-1 font-semibold text-surface-ink">
                  {config.payerKey && payerFilter !== "all" ? payerFilter : "All payers"}
                </span>
              </>
            )}
          </div>
        ) : (
          <select
            value={facilityFilter}
            onChange={(e) => setFacilityFilter(e.target.value)}
            className="input max-w-[14rem]"
          >
            <option value="all">All facilities</option>
            {facilities.map((f) => (
              <option key={f.id} value={f.id}>
                {f.short_name || f.name}
              </option>
            ))}
          </select>
        )}

        {config.archiveKey && config.archiveLabels && (
          <div className="flex items-center gap-1 rounded-lg border border-surface-border p-0.5">
            {(
              [
                ["active", config.archiveLabels.active],
                ["archived", config.archiveLabels.archived],
              ] as ["active" | "archived", string][]
            ).map(([key, label]) => (
              <button
                key={key}
                onClick={() => setArchiveView(key)}
                className={`rounded-md px-2.5 py-1 text-xs font-semibold ${
                  archiveView === key
                    ? "bg-command text-command-text"
                    : "text-surface-muted hover:bg-surface"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        )}

        {config.monthFrom && monthOptions.length > 0 && (
          <select
            value={monthFilter}
            onChange={(e) => setMonthFilter(e.target.value)}
            className="input max-w-[12rem]"
            title="Show a specific month (or all months)"
          >
            <option value="all">All months</option>
            {monthOptions.map((m) => (
              <option key={m} value={m}>
                {monthLabel(m)}
              </option>
            ))}
          </select>
        )}

        {monthBounded && (
          <button
            onClick={() => setAllMonths((v) => !v)}
            className={`rounded-md border px-2.5 py-1 text-xs font-semibold ${
              allMonths
                ? "border-command bg-command/10 text-command"
                : "border-surface-border text-surface-muted hover:bg-surface"
            }`}
            title={
              allMonths
                ? "Showing the full history — click to go back to the fast recent-months view"
                : "Only the last few months are loaded for speed. Click to load the full history (slower)."
            }
          >
            {allMonths ? "Showing all months" : "Recent months · Show all"}
          </button>
        )}

        {config.statusKey && config.statusOptions && (
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="input max-w-[12rem]"
          >
            <option value="all">All statuses</option>
            {config.statusOptions
              .filter(Boolean)
              .map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            <option value="">— No status —</option>
          </select>
        )}

        {config.payerKey && payerOptions.length > 0 && !drill && (
          <select
            value={payerFilter}
            onChange={(e) => setPayerFilter(e.target.value)}
            className="input max-w-[10rem]"
            title="Filter by payer"
          >
            <option value="all">All payers</option>
            {payerOptions.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
        )}

        {config.extraFilters && (
          <select
            value={extraFilter}
            onChange={(e) => setExtraFilter(e.target.value)}
            className="input max-w-[12rem]"
          >
            <option value="all">{config.extraFilters.label}</option>
            {config.extraFilters.options.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        )}

        <input
          placeholder="Search…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="input max-w-[16rem] flex-1"
        />

        <div className="ml-auto flex items-center gap-3 text-xs">
          {saveState && <span className="font-medium text-secured">{saveState}</span>}
          <span
            className="whitespace-nowrap rounded-md border border-surface-border bg-surface px-2 py-1 text-surface-muted"
            title="When data was last imported into this tracker (newest record). Reflects the selected facility."
          >
            Last import:{" "}
            <b className="text-surface-ink">
              {lastImportAt
                ? new Date(lastImportAt).toLocaleString(undefined, {
                    month: "short",
                    day: "numeric",
                    year: "numeric",
                    hour: "numeric",
                    minute: "2-digit",
                  })
                : "none yet"}
            </b>
          </span>
          <span className="text-surface-muted">
            {config.collapseBy ? (
              <>
                <b className="text-surface-ink">{collapsed.length}</b>{" "}
                {config.collapseBy.keyLabel.toLowerCase()}s ·{" "}
                <b className="text-surface-ink">{filtered.length}</b> lines
              </>
            ) : (
              <>
                <b className="text-surface-ink">{filtered.length}</b> rows
              </>
            )}
          </span>
          {isManagement && !readOnly && filtered.length > 0 && (
            <select
              value=""
              onChange={(e) => {
                if (e.target.value) bulkReassign(e.target.value);
              }}
              className="input max-w-[12rem]"
              title="Move all currently shown rows to a facility"
            >
              <option value="">Move shown → facility…</option>
              {facilities.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.short_name || f.name}
                </option>
              ))}
            </select>
          )}
          {!readOnly && (
            <button onClick={addRow} className="btn-primary">
              + {config.addLabel ?? "Add patient"}
            </button>
          )}
          <button onClick={exportXlsx} className="btn-ghost" disabled={filtered.length === 0}>
            ↓ Export
          </button>
          {config.reportExport && (
            <div className="relative">
              <button
                onClick={() => {
                  setReportSel(
                    facilityFilter !== "all" && facilityFilter !== NO_FACILITY
                      ? [facilityFilter]
                      : facilities.map((f) => f.id)
                  );
                  setShowReport((s) => !s);
                }}
                className="btn-ghost"
              >
                ↓ Report
              </button>
              {showReport && (
                <div className="absolute right-0 z-30 mt-1 w-72 rounded-lg border border-surface-border bg-surface-card p-3 shadow-xl">
                  <div className="mb-2 flex items-center justify-between">
                    <span className="text-xs font-semibold text-surface-muted">
                      Weekly report · pick facilities
                    </span>
                    <button
                      className="text-xs font-semibold text-brand-green hover:underline"
                      onClick={() =>
                        setReportSel(
                          reportSel.length === facilities.length ? [] : facilities.map((f) => f.id)
                        )
                      }
                    >
                      {reportSel.length === facilities.length ? "Clear" : "Select all"}
                    </button>
                  </div>
                  <div className="max-h-52 space-y-1 overflow-auto">
                    {facilities.map((f) => (
                      <label key={f.id} className="flex items-center gap-2 text-sm">
                        <input
                          type="checkbox"
                          checked={reportSel.includes(f.id)}
                          onChange={(e) =>
                            setReportSel(
                              e.target.checked
                                ? [...reportSel, f.id]
                                : reportSel.filter((x) => x !== f.id)
                            )
                          }
                        />
                        <span>{f.short_name || f.name}</span>
                      </label>
                    ))}
                  </div>
                  <button
                    disabled={reportSel.length === 0 || reportBusy}
                    onClick={() => runReport(reportSel)}
                    className="btn-primary mt-3 w-full disabled:opacity-50"
                  >
                    {reportBusy
                      ? "Building…"
                      : reportSel.length > 1
                        ? `Download zip (${reportSel.length} files)`
                        : "Download"}
                  </button>
                </div>
              )}
            </div>
          )}
          {isManagement && !readOnly && (
            <button onClick={() => setShowImport((s) => !s)} className="btn-gold">
              ↥ Import Excel
            </button>
          )}
        </div>
      </div>

      {showImport && (
        <ImportPanel
          config={config}
          facilities={facilities}
          onClose={() => setShowImport(false)}
          onDone={() => {
            setShowImport(false);
            load();
          }}
        />
      )}

      {!loading && (
        <div className="border-b border-surface-border bg-surface px-6 py-3">
          {config.renderSummary ? (
            config.renderSummary(filtered)
          ) : (
            <DefaultSummary
              rows={filtered}
              columns={config.columns}
              statusKey={config.statusKey}
            />
          )}
        </div>
      )}

      {/* drill-down bubbles: facilities, then payers, then the claims table */}
      {drill && drillLevel !== "table" && (
        <div className="min-h-0 flex-1 overflow-auto p-6">
          <div className="mb-4 flex flex-wrap items-baseline justify-between gap-2">
            <div className="font-display text-lg font-bold">
              {drillLevel === "facility"
                ? "Choose a facility"
                : `${
                    facilityFilter === NO_FACILITY
                      ? "No facility"
                      : facName(facilityFilter) || "Facility"
                  } — choose a payer`}
            </div>
            <div className="text-xs text-surface-muted">
              <b className="text-surface-ink">{bubbleTotals.count}</b> claims ·{" "}
              <b className="text-surface-ink">{money(bubbleTotals.charge)}</b> charged ·{" "}
              <b className="text-recovered">{money(bubbleTotals.collected)}</b> collected
            </div>
          </div>
          {loading ? (
            <div className="py-10 text-center text-surface-muted">Loading…</div>
          ) : bubbles.length === 0 ? (
            <div className="py-10 text-center text-surface-muted">
              No claims yet. Use “Import Excel” to load repricing data.
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
              {drillLevel === "payer" && (
                <button
                  onClick={() => setDrillAllPayers(true)}
                  className="card card-hover flex flex-col justify-center border-dashed p-4 text-left"
                >
                  <div className="font-display text-base font-bold text-brand-blue">
                    View all payers →
                  </div>
                  <div className="mt-1 text-xs text-surface-muted">
                    Skip straight to every claim for this facility
                  </div>
                </button>
              )}
              {bubbles.map((b) => {
                const rate = b.charge > 0 ? Math.round((b.collected / b.charge) * 100) : null;
                return (
                  <button
                    key={b.id}
                    onClick={() => {
                      if (drillLevel === "facility") {
                        setFacilityFilter(b.id);
                        setPayerFilter("all");
                        setDrillAllPayers(false);
                      } else {
                        openPayer(b.label);
                      }
                    }}
                    className="card card-hover flex flex-col p-4 text-left"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="font-display text-base font-bold text-surface-ink">
                        {b.label}
                      </div>
                      <span className="badge bg-brand-blue/12 text-brand-blue">
                        {b.count} {b.count === 1 ? "claim" : "claims"}
                      </span>
                    </div>
                    <div className="mt-3 grid grid-cols-2 gap-2 text-sm">
                      <div>
                        <div className="text-[11px] font-semibold uppercase tracking-wide text-surface-muted">
                          Charged
                        </div>
                        <div className="font-mono font-semibold">{money(b.charge)}</div>
                      </div>
                      <div>
                        <div className="text-[11px] font-semibold uppercase tracking-wide text-surface-muted">
                          Collected
                        </div>
                        <div className="font-mono font-semibold text-recovered">
                          {money(b.collected)}
                        </div>
                      </div>
                    </div>
                    {rate != null && (
                      <div className="mt-2 text-[11px] text-surface-muted">
                        Collected <b className="text-gold">{rate}%</b> of charged
                      </div>
                    )}
                    {drillLevel === "payer" &&
                      (playbooks[b.label]?.instructions.trim() ||
                        playbooks[b.label]?.attachments.length) && (
                        <div className="mt-1 text-[11px] font-semibold text-brand-blue">
                          ℹ Directions
                        </div>
                      )}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* collapsed rollup table (one line per key, e.g. per patient) */}
      {config.collapseBy && (!drill || drillLevel === "table") && (
        <div className="scroll-x min-h-0 flex-1 overflow-auto">
          <table className="w-full border-separate border-spacing-0 text-sm">
            <thead className="sticky top-0 z-10 bg-surface">
              <tr>
                <th className="th sticky left-0 bg-surface">Facility</th>
                <th className="th">{config.collapseBy.keyLabel}</th>
                {(config.collapseBy.textKeys ?? []).map((t) => (
                  <th key={t.key} className="th">
                    {t.label}
                  </th>
                ))}
                {config.collapseBy.sumKeys.map((s) => (
                  <th key={s.key} className="th text-right">
                    {s.label}
                  </th>
                ))}
                <th className="th text-right">{config.collapseBy.countLabel}</th>
              </tr>
            </thead>
            <tbody>
              {loading && (
                <tr>
                  <td className="td py-10 text-center text-surface-muted" colSpan={99}>
                    Loading…
                  </td>
                </tr>
              )}
              {!loading && collapsed.length === 0 && (
                <tr>
                  <td className="td py-10 text-center text-surface-muted" colSpan={99}>
                    No rows yet. Use “Import Excel” to load your tracker.
                  </td>
                </tr>
              )}
              {!loading &&
                collapsed.slice(0, RENDER_CAP).map((g, i) => (
                  <tr key={g.gid} className={i % 2 ? "bg-surface/40" : "bg-surface-card"}>
                    <td className="td sticky left-0 bg-inherit text-xs text-surface-muted">
                      {facName(g.facility_id)}
                    </td>
                    <td className="td font-medium">{g.label}</td>
                    {(config.collapseBy!.textKeys ?? []).map((t) => (
                      <td key={t.key} className="td text-surface-muted">
                        {g.texts[t.key] || "—"}
                      </td>
                    ))}
                    {config.collapseBy!.sumKeys.map((s) => (
                      <td key={s.key} className="td text-right font-mono">
                        {money(g.sums[s.key] ?? 0)}
                      </td>
                    ))}
                    <td className="td text-right font-mono text-surface-muted">{g.count}</td>
                  </tr>
                ))}
              {!loading && collapsed.length > RENDER_CAP && (
                <tr>
                  <td className="td py-3 text-center text-xs text-surface-muted" colSpan={99}>
                    Showing the first {RENDER_CAP} of {collapsed.length} — search a
                    name to jump to a patient.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      {/* KPI summary bar (opt-in via config.summaryKpis) */}
      {kpis && kpis.length > 0 && (!drill || drillLevel === "table") && (
        <div className="grid grid-cols-2 gap-2 px-4 pb-2 sm:grid-cols-3 lg:grid-cols-5">
          {kpis.map((k) => (
            <div key={k.label} className="rounded-lg border border-surface-border bg-surface-card p-3">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-surface-muted">
                {k.label}
              </div>
              <div className={`mt-1 font-display text-xl font-bold ${kpiTone(k.tone)}`}>{k.value}</div>
              {k.sub && <div className="text-[11px] text-surface-muted">{k.sub}</div>}
            </div>
          ))}
        </div>
      )}

      {/* table */}
      {!config.collapseBy && (!drill || drillLevel === "table") && (
      <div className="scroll-x min-h-0 flex-1 overflow-auto">
        <table className="w-full border-separate border-spacing-0 text-sm">
          <thead className="sticky top-0 z-10 bg-surface">
            <tr>
              <th className="th sticky left-0 bg-surface">Facility</th>
              {config.columns.map((c) => (
                <th
                  key={c.key}
                  className="th cursor-pointer select-none hover:text-surface-ink"
                  onClick={() => cycleSort(c.key)}
                  title="Click to sort; click again to reverse, once more to reset"
                >
                  {c.label}
                  {sort?.key === c.key && (
                    <span className="ml-1 text-command">{sort.dir === 1 ? "▲" : "▼"}</span>
                  )}
                </th>
              ))}
              {hasActions && <th className="th"></th>}
            </tr>
          </thead>
          <tbody>
            {loading && (
              <tr>
                <td colSpan={config.columns.length + 2} className="td py-10 text-center text-surface-muted">
                  Loading…
                </td>
              </tr>
            )}
            {!loading && filtered.length === 0 && (
              <tr>
                <td colSpan={config.columns.length + 2} className="td py-10 text-center text-surface-muted">
                  No rows yet. Use “Import Excel” to load your tracker.
                </td>
              </tr>
            )}
            {!loading && !statusGroups && visible.map((r, i) => renderRow(r, i))}
            {!loading &&
              statusGroups &&
              statusGroups.map((g) => (
                <Fragment key={g.key}>
                  <tr className="bg-surface">
                    <td
                      colSpan={config.columns.length + 2}
                      className="td sticky left-0 border-y border-surface-border py-2"
                    >
                      <span className="text-[11px] font-semibold uppercase tracking-wide text-surface-ink">
                        {g.label}
                      </span>
                      <span className="ml-2 text-xs text-surface-muted">
                        {g.rows.length} deal{g.rows.length === 1 ? "" : "s"}
                      </span>
                      {gcfg?.groupTotals && (
                        <span className="ml-2 text-xs text-surface-muted">
                          · {gcfg.groupTotals(g.rows)}
                        </span>
                      )}
                    </td>
                  </tr>
                  {g.rows.map((r, i) => renderRow(r, i))}
                </Fragment>
              ))}
            {!loading && !statusGroups && hidden > 0 && (
              <tr>
                <td colSpan={config.columns.length + 2} className="td py-3 text-center text-xs text-surface-muted">
                  Showing the first {RENDER_CAP} of {filtered.length} — use the
                  facility/status filters or search to narrow. (Totals and Export
                  still cover all {filtered.length}.)
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      )}

      {playbookFor != null && (
        <PlaybookModal
          payer={playbookFor}
          instructions={playbooks[playbookFor]?.instructions ?? ""}
          attachments={playbooks[playbookFor]?.attachments ?? []}
          canEdit={isManagement}
          onSave={(text) => savePlaybook(playbookFor, text)}
          onUpload={(file) => uploadPlaybookFile(playbookFor, file)}
          onRemove={(path) => removePlaybookFile(playbookFor, path)}
          onDownload={downloadPlaybookFile}
          onViewClaims={() => {
            setPayerFilter(playbookFor);
            setPlaybookFor(null);
          }}
          onClose={() => setPlaybookFor(null)}
        />
      )}
    </div>
  );
}

// Per-payer "how to handle these claims" pop-up. Read for everyone; management
// gets an inline editor. "View claims" continues the drill-down.
function PlaybookModal({
  payer,
  instructions,
  attachments,
  canEdit,
  onSave,
  onUpload,
  onRemove,
  onDownload,
  onViewClaims,
  onClose,
}: {
  payer: string;
  instructions: string;
  attachments: PlaybookAttach[];
  canEdit: boolean;
  onSave: (text: string) => void;
  onUpload: (file: File) => void;
  onRemove: (path: string) => void;
  onDownload: (path: string) => void;
  onViewClaims: () => void;
  onClose: () => void;
}) {
  const [editing, setEditing] = useState(!instructions.trim() && canEdit);
  const [draft, setDraft] = useState(instructions);
  const fileRef = useRef<HTMLInputElement>(null);
  useEffect(() => setDraft(instructions), [instructions]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      onClick={onClose}
    >
      <div
        className="card w-full max-w-lg p-5 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-3 flex items-start justify-between gap-3">
          <div>
            <div className="text-[11px] font-semibold uppercase tracking-wide text-surface-muted">
              How to handle
            </div>
            <div className="font-display text-xl font-bold text-surface-ink">{payer}</div>
          </div>
          <button
            onClick={onClose}
            className="text-surface-muted hover:text-surface-ink"
            aria-label="Close"
          >
            ✕
          </button>
        </div>

        {editing ? (
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            rows={8}
            autoFocus
            placeholder={`Directions for handling ${payer} claims — appeals contacts, portal steps, common remark codes, timely-filing limits, etc.`}
            className="cell-input min-h-[10rem] w-full resize-y whitespace-pre-wrap leading-snug"
          />
        ) : instructions.trim() ? (
          <div className="max-h-[50vh] overflow-auto whitespace-pre-wrap rounded-lg border border-surface-border bg-surface p-3 text-sm leading-relaxed text-surface-ink">
            {instructions}
          </div>
        ) : (
          <div className="rounded-lg border border-dashed border-surface-border p-4 text-center text-sm text-surface-muted">
            No directions for {payer} yet.
          </div>
        )}

        {/* Example files (AOR form, spreadsheet template, etc.) */}
        {(attachments.length > 0 || canEdit) && (
          <div className="mt-4">
            <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-surface-muted">
              Example files
            </div>
            {attachments.length === 0 && (
              <div className="text-xs text-surface-muted">None yet.</div>
            )}
            <ul className="space-y-1">
              {attachments.map((a) => (
                <li
                  key={a.path}
                  className="flex items-center justify-between gap-2 rounded-md border border-surface-border bg-surface px-2.5 py-1.5 text-sm"
                >
                  <button
                    onClick={() => onDownload(a.path)}
                    className="min-w-0 flex-1 truncate text-left text-brand-blue hover:underline"
                    title={a.name}
                  >
                    📎 {a.name}
                  </button>
                  {canEdit && (
                    <button
                      onClick={() => onRemove(a.path)}
                      className="shrink-0 text-xs font-semibold text-risk hover:underline"
                    >
                      Remove
                    </button>
                  )}
                </li>
              ))}
            </ul>
            {canEdit && (
              <>
                <input
                  ref={fileRef}
                  type="file"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) onUpload(f);
                    if (fileRef.current) fileRef.current.value = "";
                  }}
                />
                <button
                  onClick={() => fileRef.current?.click()}
                  className="btn-ghost mt-2 text-sm"
                >
                  ＋ Add example file
                </button>
              </>
            )}
          </div>
        )}

        <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
          <div className="flex gap-2">
            {canEdit && !editing && (
              <button
                onClick={() => setEditing(true)}
                className="btn-ghost"
              >
                ✎ Edit
              </button>
            )}
            {canEdit && editing && (
              <>
                <button
                  onClick={() => {
                    onSave(draft);
                    setEditing(false);
                  }}
                  className="btn-primary"
                >
                  Save
                </button>
                <button
                  onClick={() => {
                    setDraft(instructions);
                    setEditing(false);
                  }}
                  className="btn-ghost"
                >
                  Cancel
                </button>
              </>
            )}
          </div>
          <button onClick={onViewClaims} className="btn-gold">
            View {payer} claims →
          </button>
        </div>
      </div>
    </div>
  );
}

function Cell({
  col,
  value,
  onSave,
}: {
  col: ColumnDef;
  value: unknown;
  onSave: (v: unknown) => void;
}) {
  const [v, setV] = useState(value == null ? "" : String(value));
  useEffect(() => setV(value == null ? "" : String(value)), [value]);

  if (!col.editable) {
    return (
      <span
        className={
          col.kind === "money" || col.kind === "num" || col.kind === "pct"
            ? "font-mono"
            : ""
        }
      >
        {fmt(col.kind, value)}
      </span>
    );
  }

  if (col.kind === "select") {
    const isEmpty = !String(value ?? "").trim();
    return (
      <select
        value={String(value ?? "")}
        onChange={(e) => onSave(e.target.value)}
        className={`cell-input ${col.min ?? "min-w-[8rem]"} ${
          isEmpty ? "font-semibold text-risk ring-1 ring-risk/40" : ""
        }`}
      >
        {(col.options ?? []).map((o) => (
          <option key={o} value={o}>
            {o || "— No status —"}
          </option>
        ))}
      </select>
    );
  }

  const commit = () => {
    if (col.kind === "money" || col.kind === "num" || col.kind === "pct") {
      const n = v === "" ? null : parseFloat(v.replace(/[$,%]/g, ""));
      onSave(n == null || isNaN(n) ? null : n);
    } else {
      onSave(v);
    }
  };

  if (col.kind === "notes") {
    return (
      <AutoTextarea
        value={v}
        onChange={setV}
        onBlur={() => v !== String(value ?? "") && commit()}
        className="min-w-[18rem] max-w-[28rem]"
      />
    );
  }

  return (
    <input
      value={v}
      onChange={(e) => setV(e.target.value)}
      onBlur={() => v !== String(value ?? "") && commit()}
      className={`cell-input ${col.min ?? "min-w-[7rem]"} ${
        col.kind === "money" || col.kind === "num" ? "font-mono" : ""
      }`}
    />
  );
}

// Summary card (matches the Payments cards).
export function SumCard({
  label,
  value,
  accent,
}: {
  label: string;
  value: string;
  accent?: "recovered" | "gold" | "risk" | "secured";
}) {
  const color =
    accent === "recovered"
      ? "text-recovered"
      : accent === "gold"
        ? "text-gold"
        : accent === "risk"
          ? "text-risk"
          : accent === "secured"
            ? "text-secured"
            : "text-surface-ink";
  return (
    <div className="card p-3">
      <div className="text-[11px] font-semibold uppercase tracking-wide text-surface-muted">
        {label}
      </div>
      <div className={`font-display text-xl font-bold ${color}`}>{value}</div>
    </div>
  );
}

// Default card summary: a Rows card, one card per money column, and (when there
// are no money columns) cards for the status breakdown.
function DefaultSummary({
  rows,
  columns,
  statusKey,
}: {
  rows: Array<Record<string, unknown>>;
  columns: ColumnDef[];
  statusKey?: string;
}) {
  const moneyCols = columns.filter((c) => c.kind === "money" && !c.compute);
  const sum = (key: string) =>
    rows.reduce((s, r) => s + (typeof r[key] === "number" ? (r[key] as number) : 0), 0);

  const cards: { label: string; value: string; accent?: "gold" }[] = [
    { label: "Rows", value: String(rows.length) },
    ...moneyCols.slice(0, 3).map((c) => ({
      label: c.label,
      value: money(sum(c.key)),
      accent: "gold" as const,
    })),
  ];

  // Status breakdown (counts). Shown as cards when there are no money columns,
  // otherwise as small chips below.
  const statusCounts: Array<[string, number]> = [];
  if (statusKey) {
    const m = new Map<string, number>();
    for (const r of rows) {
      const k = String(r[statusKey] ?? "—") || "—";
      m.set(k, (m.get(k) ?? 0) + 1);
    }
    statusCounts.push(...Array.from(m.entries()).sort((a, b) => b[1] - a[1]));
  }
  if (moneyCols.length === 0 && statusCounts.length) {
    for (const [k, n] of statusCounts.slice(0, 3)) {
      cards.push({ label: k, value: String(n) });
    }
  }

  return (
    <div className="space-y-2">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        {cards.map((c) => (
          <SumCard key={c.label} label={c.label} value={c.value} accent={c.accent} />
        ))}
      </div>
      {moneyCols.length > 0 && statusCounts.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {statusCounts.slice(0, 6).map(([k, n]) => (
            <span key={k} className="badge bg-surface-card text-surface-muted">
              {k}: <b className="ml-1 text-surface-ink">{n}</b>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

// A textarea that auto-grows and wraps so the full text is always visible.
function AutoTextarea({
  value,
  onChange,
  onBlur,
  className = "",
}: {
  value: string;
  onChange: (v: string) => void;
  onBlur: () => void;
  className?: string;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (el) {
      el.style.height = "auto";
      el.style.height = `${el.scrollHeight}px`;
    }
  }, [value]);
  return (
    <textarea
      ref={ref}
      rows={1}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onBlur={onBlur}
      className={`cell-input resize-none overflow-hidden whitespace-pre-wrap break-words leading-snug ${className}`}
    />
  );
}

// ----- import panel (parse -> map facilities -> replace per facility) -----
export function ImportPanel({
  config,
  facilities,
  onClose,
  onDone,
}: {
  config: TrackerConfig;
  facilities: Facility[];
  onClose: () => void;
  onDone: () => void;
}) {
  const supabase = useMemo(() => createClient(), []);
  const [parsed, setParsed] = useState<ReturnType<TrackerConfig["parse"]> | null>(
    null
  );
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [log, setLog] = useState<string[]>([]);

  const autoMatch = (name: string): string => {
    const n = normFacility(name);
    if (!n) return "";
    // Exact (normalized) match wins.
    const exact = facilities.filter(
      (f) => normFacility(f.name) === n || (f.short_name && normFacility(f.short_name) === n)
    );
    if (exact.length === 1) return exact[0].id;
    if (exact.length > 1) return ""; // ambiguous — make the user pick
    // Fuzzy containment, but ONLY if exactly one facility matches. If two
    // similarly-named facilities match, leave it unmapped rather than guess
    // (this is what merged Pathways Treatment and Pathways Behavioral).
    const fuzzy = facilities.filter((f) => {
      const fn = normFacility(f.name);
      const sn = f.short_name ? normFacility(f.short_name) : "";
      return fn.includes(n) || n.includes(fn) || (!!sn && (sn.includes(n) || n.includes(sn)));
    });
    return fuzzy.length === 1 ? fuzzy[0].id : "";
  };

  async function onFile(e: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    if (files.length === 0) return;
    const mergedRows: Array<Record<string, unknown> & { facility_name: string }> = [];
    for (const file of files) {
      const result = config.parse(await file.arrayBuffer());
      mergedRows.push(...result.rows);
    }
    const merged = {
      rows: mergedRows,
      facilities: Array.from(new Set(mergedRows.map((r) => r.facility_name))),
    };
    setParsed(merged);
    const m: Record<string, string> = {};
    for (const name of merged.facilities) m[name] = autoMatch(name);
    setMapping(m);
  }

  async function commit() {
    if (!parsed) return;
    setBusy(true);
    setLog([]);
    const add = (s: string) => setLog((l) => [...l, s]);

    const prepared = parsed.rows
      .map((r) => {
        const fid = mapping[r.facility_name];
        if (!fid) return null;
        const { facility_name, ...rest } = r;
        return { ...rest, facility_id: fid };
      })
      .filter(Boolean) as Array<Record<string, unknown>>;

    if (prepared.length === 0) {
      add("No rows mapped to a facility.");
      setBusy(false);
      return;
    }

    const touched = Array.from(
      new Set(prepared.map((r) => r.facility_id as string))
    );

    // ----- Mode 1: upsert by a stable key, preserving collector edits -----
    if (config.importKey) {
      const key = config.importKey;
      const factKeys = config.importFactKeys ?? [];
      // De-dupe within this import by the key (last wins). When several files
      // are uploaded together — e.g. pulling every facility/instance from
      // CollaborateMD at once — an overlapping claim id must not be inserted
      // twice (which would violate the unique key).
      const dedup = new Map<string, Record<string, unknown>>();
      for (const r of prepared) {
        if (r[key]) dedup.set(String(r[key]), r);
      }
      const keyed = Array.from(dedup.values());
      add(`Matching ${keyed.length} rows by ${key}…`);

      // Which keys already exist? (those keep their note columns)
      const allKeys = keyed.map((r) => String(r[key]));
      const existing = new Set<string>();
      try {
        for (const slice of chunk(allKeys, 500)) {
          const rows = await selectAll<Record<string, unknown>>(
            (f, t) =>
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              supabase.from(config.table).select(key).in(key, slice).range(f, t) as any
          );
          for (const row of rows) existing.add(String(row[key]));
        }
      } catch (e) {
        add(
          `Error reading ${config.table}: ${
            e instanceof Error ? e.message : "unknown"
          }. The ${config.table} table may be missing — run supabase/migrations/ALL.sql.`
        );
        setBusy(false);
        return;
      }

      const fresh = keyed.filter((r) => !existing.has(String(r[key])));
      const known = keyed.filter((r) => existing.has(String(r[key])));

      // New claims: insert the full row (brings the file's notes once).
      for (const batch of chunk(fresh, 400)) {
        const { error } = await supabase.from(config.table).insert(batch);
        if (error) {
          add(`Error inserting new: ${error.message}`);
          setBusy(false);
          return;
        }
      }
      add(`${fresh.length} new added.`);

      // Existing claims: refresh the imported facts AND the facility. Notes are
      // preserved, but facility_id must follow the file — a corrected re-import
      // (after a facility-name fix) has to be able to move a claim to the right
      // facility, otherwise a patient stays filed under the wrong one forever.
      const skipBlank = new Set(config.importSkipBlankKeys ?? []);
      let upd = 0;
      for (const r of known) {
        const factPayload: Record<string, unknown> = { facility_id: r.facility_id };
        for (const fk of factKeys) {
          const v = r[fk];
          // Don't let a blank upload cell erase an existing value for these keys.
          if (skipBlank.has(fk) && (v == null || String(v).trim() === "")) continue;
          factPayload[fk] = v;
        }
        const { error } = await supabase
          .from(config.table)
          .update(factPayload)
          .eq(key, r[key] as string);
        if (error) {
          add(`Error updating ${r[key]}: ${error.message}`);
          setBusy(false);
          return;
        }
        upd++;
        const kept = config.preservesNotes === false ? "" : " (notes kept)";
        if (upd % 100 === 0) add(`Updated ${upd}/${known.length}${kept}…`);
      }
      const notePreserved =
        config.preservesNotes === false ? "" : " with notes preserved";
      add(`✓ Import complete — ${known.length} updated${notePreserved}.`);
      setBusy(false);
      setTimeout(onDone, 800);
      return;
    }

    // ----- Mode 1b: replace only the month(s) in the file (accumulate) -----
    // For payments: importing June replaces June's rows for the touched
    // facilities and leaves every other month intact; re-importing a month
    // refreshes just that month. Never touches other months.
    if (config.importMode === "replace_period") {
      const periods = Array.from(
        new Set(prepared.map((r) => String(r.period || "")).filter(Boolean))
      );
      if (periods.length === 0) {
        add("Couldn't read a month (deposit date) from this file — nothing imported.");
        setBusy(false);
        return;
      }
      const facLabels = touched
        .map((id) => {
          const f = facilities.find((x) => x.id === id);
          return f?.short_name || f?.name || id;
        })
        .join(", ");
      if (
        !confirm(
          `Add / refresh month(s): ${periods.join(", ")}\n` +
            `for: ${facLabels}\n\n` +
            `Other months stay exactly as they are. Continue?`
        )
      ) {
        add("Import cancelled — nothing was changed.");
        setBusy(false);
        return;
      }
      // Delete just the touched facilities' rows for these month(s), then insert.
      // Also sweep any pre-tagged rows (period is null) left from before months
      // were tracked, so old data doesn't linger as duplicates.
      // Clear in small batches by primary key. A single delete over all matching
      // rows can run past the database statement timeout once a table is large;
      // repeatedly grabbing the first 500 matching ids and deleting those keeps
      // every statement short (and offset always 0, so it can't slow down).
      add(`Clearing month(s) ${periods.join(", ")} (per-month)…`);
      // Find the rows to clear (simple `.eq` filter per month), then delete them
      // by primary key. CRITICAL: delete in SMALL groups (100 ids) — the id list
      // travels in the request URL, and a big list (500–1000 ids) makes the URL
      // too long for the gateway → "Bad Request". 100 keeps every request short
      // AND every delete statement fast (no timeout).
      const clearBy = async (
        fids: string[],
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        applyFilter: (q: any) => any
      ): Promise<string | null> => {
        for (;;) {
          const { data: idRows, error: findErr } = await applyFilter(
            supabase.from(config.table).select("id").in("facility_id", fids)
          ).limit(1000);
          if (findErr) return findErr.message;
          if (!idRows || idRows.length === 0) return null;
          const ids = (idRows as { id: string }[]).map((r) => r.id);
          for (const group of chunk(ids, 100)) {
            const { error: delErr } = await supabase.from(config.table).delete().in("id", group);
            if (delErr) return delErr.message;
          }
        }
      };
      for (const fids of chunk(touched, 50)) {
        let clearErr: string | null = null;
        for (const period of periods) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          clearErr = await clearBy(fids, (q: any) => q.eq("period", period));
          if (clearErr) break;
        }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        clearErr = clearErr ?? (await clearBy(fids, (q: any) => q.is("period", null)));
        if (clearErr) {
          add(`Error clearing month(s): ${clearErr}`);
          setBusy(false);
          return;
        }
      }
      // Insert in PARALLEL WAVES — several batches at once instead of one at a
      // time — so a big multi-month file (tens of thousands of rows) loads in a
      // fraction of the time. Bigger batches (1000) also cut the round-trips.
      const batches = chunk(prepared, 1000);
      let inserted = 0;
      const WAVE = 5;
      for (let i = 0; i < batches.length; i += WAVE) {
        const wave = batches.slice(i, i + WAVE);
        const errs = await Promise.all(
          wave.map((b) => supabase.from(config.table).insert(b).then(({ error }) => error))
        );
        const firstErr = errs.find(Boolean);
        if (firstErr) {
          add(`Error inserting: ${firstErr.message}`);
          setBusy(false);
          return;
        }
        inserted += wave.reduce((s, b) => s + b.length, 0);
        add(`Added ${inserted}/${prepared.length}…`);
      }
      add(`✓ Import complete — month(s) ${periods.join(", ")} added; other months untouched.`);
      setBusy(false);
      setTimeout(onDone, 800);
      return;
    }

    // ----- Mode 2: append-only (never delete — historical log) -----
    if (config.importMode === "append") {
      const batches = chunk(prepared, 1000);
      let inserted = 0;
      const WAVE = 5;
      for (let i = 0; i < batches.length; i += WAVE) {
        const wave = batches.slice(i, i + WAVE);
        const errs = await Promise.all(
          wave.map((b) => supabase.from(config.table).insert(b).then(({ error }) => error))
        );
        const firstErr = errs.find(Boolean);
        if (firstErr) {
          add(`Error inserting: ${firstErr.message}`);
          setBusy(false);
          return;
        }
        inserted += wave.reduce((s, b) => s + b.length, 0);
        add(`Added ${inserted}/${prepared.length}…`);
      }
      add("✓ Import complete (appended, nothing deleted).");
      setBusy(false);
      setTimeout(onDone, 800);
      return;
    }

    // ----- Mode 3 (default): replace all rows for the touched facilities -----
    // This is destructive: it deletes EVERY existing row for each facility in
    // the file (including hand-added rows / edits) and inserts the file's rows.
    // Make the operator confirm with the exact counts first.
    let existingCount = 0;
    try {
      for (const fids of chunk(touched, 50)) {
        const { count } = await supabase
          .from(config.table)
          .select("id", { count: "exact", head: true })
          .in("facility_id", fids);
        existingCount += count ?? 0;
      }
    } catch {
      /* counting is best-effort; fall through to the confirm anyway */
    }
    const facLabels = touched
      .map((id) => {
        const f = facilities.find((x) => x.id === id);
        return f?.short_name || f?.name || id;
      })
      .join(", ");
    if (
      !confirm(
        `Replace import — please confirm.\n\n` +
          `This will DELETE all ${existingCount} existing row(s) for: ${facLabels}\n` +
          `and replace them with ${prepared.length} row(s) from this file.\n\n` +
          `Any rows or edits for those facilities that are NOT in this file will be lost. Continue?`
      )
    ) {
      add("Import cancelled — nothing was changed.");
      setBusy(false);
      return;
    }
    add(`Refreshing ${prepared.length} rows across ${touched.length} facilities…`);
    for (const fids of chunk(touched, 50)) {
      const { error } = await supabase
        .from(config.table)
        .delete()
        .in("facility_id", fids);
      if (error) {
        add(`Error clearing old rows: ${error.message}`);
        setBusy(false);
        return;
      }
    }

    let inserted = 0;
    for (const batch of chunk(prepared, 400)) {
      const { error } = await supabase.from(config.table).insert(batch);
      if (error) {
        add(`Error inserting: ${error.message}`);
        setBusy(false);
        return;
      }
      inserted += batch.length;
      add(`Inserted ${inserted}/${prepared.length}…`);
    }
    add("✓ Import complete.");
    setBusy(false);
    setTimeout(onDone, 800);
  }

  return (
    <div className="border-b border-surface-border bg-surface px-6 py-4">
      <div className="mb-3 flex items-center justify-between">
        <h3 className="font-display font-bold">Import {config.table.replace("_", " ")}</h3>
        <button onClick={onClose} className="text-sm text-surface-muted hover:underline">
          Close
        </button>
      </div>

      <input
        type="file"
        accept=".xlsx,.xls,.xlsm"
        multiple
        onChange={onFile}
        className="mb-3 block text-sm file:mr-3 file:rounded-lg file:border-0 file:bg-command file:px-4 file:py-2 file:text-sm file:font-semibold file:text-command-text"
      />

      {parsed && (
        <>
          <p className="mb-2 text-sm text-surface-muted">
            Parsed <b className="text-surface-ink">{parsed.rows.length}</b> rows
            across {parsed.facilities.length} groups. Map each to a facility
            (unmapped groups are skipped). Importing <b>replaces</b> existing rows
            for the mapped facilities.
          </p>
          <div className="mb-3 max-h-48 overflow-auto rounded-lg border border-surface-border bg-surface-card">
            <table className="w-full text-sm">
              <tbody>
                {parsed.facilities.map((name) => (
                  <tr key={name} className="border-b border-surface-border last:border-0">
                    <td className="td">{name || "(blank)"}</td>
                    <td className="td">
                      <select
                        value={mapping[name] ?? ""}
                        onChange={(e) =>
                          setMapping((m) => ({ ...m, [name]: e.target.value }))
                        }
                        className={`input max-w-[16rem] ${mapping[name] ? "" : "border-risk text-risk"}`}
                      >
                        <option value="">— skip —</option>
                        {facilities.map((f) => (
                          <option key={f.id} value={f.id}>
                            {f.short_name || f.name}
                          </option>
                        ))}
                      </select>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <button onClick={commit} disabled={busy} className="btn-primary">
            {busy ? "Importing…" : "Commit import"}
          </button>
        </>
      )}

      {log.length > 0 && (
        <div className="mt-3 rounded-lg bg-command p-3 font-mono text-xs text-command-text">
          {log.map((l, i) => (
            <div key={i}>{l}</div>
          ))}
        </div>
      )}
    </div>
  );
}
