"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { selectAll } from "@/lib/supabase/page";
import { moneyCents } from "@/lib/format";
import { parseHistorical, parsePrefixData, type HistoricalRow } from "@/lib/import/parseTrackers";
import { payerBucket, matchesPayer } from "@/lib/payer";

type Row = HistoricalRow & { id: string };

function chunk<T>(a: T[], n: number) {
  const o: T[][] = [];
  for (let i = 0; i < a.length; i += n) o.push(a.slice(i, i + n));
  return o;
}

export default function HistoricalClient({ canEdit }: { canEdit: boolean }) {
  const supabase = useMemo(() => createClient(), []);
  const fileRef = useRef<HTMLInputElement>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [stateF, setStateF] = useState("all");
  const [yearF, setYearF] = useState("all");
  const [payerF, setPayerF] = useState("all");
  const [busy, setBusy] = useState("");
  const [groupBy, setGroupBy] = useState<"payer" | "state" | "year" | "none">("payer");
  const [sort, setSort] = useState<{ key: string; dir: 1 | -1 } | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const cycleSort = (key: string) =>
    setSort((s) => (!s || s.key !== key ? { key, dir: 1 } : s.dir === 1 ? { key, dir: -1 } : null));
  const toggleGroup = (key: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      next.has(key) ? next.delete(key) : next.add(key);
      return next;
    });

  const load = useCallback(async () => {
    setLoading(true);
    const data = await selectAll<Row>((f, t) =>
      supabase.from("historical_data").select("*").order("prefix").range(f, t)
    );
    setRows(data);
    setLoading(false);
  }, [supabase]);

  useEffect(() => {
    load();
  }, [load]);

  const states = useMemo(
    () => Array.from(new Set(rows.map((r) => r.state).filter(Boolean))).sort(),
    [rows]
  );
  const years = useMemo(
    () =>
      Array.from(new Set(rows.map((r) => r.year).filter(Boolean))).sort((a, b) =>
        b.localeCompare(a)
      ),
    [rows]
  );
  // Payer families actually present in the data, so the dropdown only lists real ones.
  const payers = useMemo(
    () => Array.from(new Set(rows.map((r) => payerBucket(r.payer)))).sort(),
    [rows]
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rows.filter((r) => {
      if (stateF !== "all" && r.state !== stateF) return false;
      if (yearF !== "all" && r.year !== yearF) return false;
      if (!matchesPayer(r.payer, payerF)) return false;
      if (q) {
        const hay = `${r.prefix} ${r.payer} ${r.cpt_code} ${r.rev_code} ${r.description} ${r.code_used}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [rows, search, stateF, yearF, payerF]);

  // Key for de-duping a reference row. The same prefix legitimately appears for
  // different states, years, and payers (e.g. a BCBS prefix across CA and NJ with
  // different reimbursements), so the identity is state + year + prefix + service
  // (a CPT, or a Rev code when there's no CPT) + payer — not prefix + code alone,
  // which would wrongly collapse those distinct rows.
  const keyOf = (r: {
    state?: string;
    year?: string;
    prefix?: string;
    payer?: string;
    code_used?: string;
    cpt_code?: string;
    rev_code?: string;
  }) => {
    const up = (v: unknown) => String(v ?? "").trim().toUpperCase();
    const service = up(r.code_used || r.cpt_code || r.rev_code);
    return [up(r.state), up(r.year), up(r.prefix), service, up(r.payer)].join("|");
  };

  const clearFile = () => {
    if (fileRef.current) fileRef.current.value = "";
  };

  const onImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    if (!files.length) return;
    setBusy("Parsing…");

    // Auto-detect: a raw "Prefix Data" claims export collapses to reference rows
    // (most-common paid per prefix+CPT); otherwise it's a pre-built reference sheet.
    const parsed: HistoricalRow[] = [];
    for (const f of files) {
      const buf = await f.arrayBuffer();
      const claims = parsePrefixData(buf);
      const chunkRows = claims.length ? claims : parseHistorical(buf);
      parsed.push(...chunkRows);
    }
    if (!parsed.length) {
      setBusy("No rows found in file.");
      clearFile();
      return;
    }

    // Collapse the file to one row per prefix+service (in case multiple files
    // overlap), keeping the first — parsePrefixData already picked the most-common
    // amount.
    const fileMap = new Map<string, HistoricalRow>();
    for (const row of parsed) {
      const k = keyOf(row);
      if (!fileMap.has(k)) fileMap.set(k, row);
    }

    // Split the file against what's already in the table:
    //   • NEW      → key not present yet          → insert
    //   • UPDATED  → key present but a value moved → refresh from the file
    //   • same     → key present, identical        → left alone
    // Non-file rows are NEVER touched.
    const existingByKey = new Map(rows.map((r) => [keyOf(r), r]));
    const sameNum = (a: number | null | undefined, b: number | null | undefined) =>
      (a ?? null) === (b ?? null);
    const sameStr = (a: unknown, b: unknown) => String(a ?? "") === String(b ?? "");
    const toAdd: HistoricalRow[] = [];
    const toUpdate: { id: string; row: HistoricalRow }[] = [];
    for (const [k, row] of fileMap) {
      const ex = existingByKey.get(k);
      if (!ex) {
        toAdd.push(row);
        continue;
      }
      const changed =
        !sameNum(ex.billed_per_day, row.billed_per_day) ||
        !sameNum(ex.paid_per_day, row.paid_per_day) ||
        !sameStr(ex.description, row.description) ||
        !sameStr(ex.code_type, row.code_type) ||
        !sameStr(ex.cpt_code, row.cpt_code) ||
        !sameStr(ex.rev_code, row.rev_code) ||
        !sameStr(ex.prefix_length, row.prefix_length);
      if (changed) toUpdate.push({ id: ex.id, row });
    }
    const unchanged = fileMap.size - toAdd.length - toUpdate.length;

    if (toAdd.length === 0 && toUpdate.length === 0) {
      setBusy(`Nothing to do — all ${fileMap.size.toLocaleString()} rows already match your data.`);
      clearFile();
      setTimeout(() => setBusy(""), 2500);
      return;
    }

    const ok = window.confirm(
      `This file has ${fileMap.size.toLocaleString()} reference rows (prefix + service).\n\n` +
        `• ${toAdd.length.toLocaleString()} are NEW and will be added\n` +
        `• ${toUpdate.length.toLocaleString()} already exist but changed and will be UPDATED to the file's values\n` +
        `• ${unchanged.toLocaleString()} already match and are left as-is\n\n` +
        `Only rows in this file are affected — nothing else is erased. Proceed?`
    );
    if (!ok) {
      setBusy("Cancelled — nothing changed.");
      clearFile();
      setTimeout(() => setBusy(""), 2000);
      return;
    }

    // Add the new rows.
    let added = 0;
    for (const batch of chunk(toAdd, 500)) {
      const { error } = await supabase.from("historical_data").insert(batch);
      if (error) {
        setBusy(`Error adding rows: ${error.message}`);
        return;
      }
      added += batch.length;
      setBusy(`Adding ${added}/${toAdd.length}…`);
    }

    // Apply the updates: replace each changed row with the file's version
    // (delete by id, then insert) — efficient and keeps the same identity key.
    let updated = 0;
    for (const batch of chunk(toUpdate, 400)) {
      const ids = batch.map((u) => u.id);
      const { error: delErr } = await supabase.from("historical_data").delete().in("id", ids);
      if (delErr) {
        setBusy(`Error updating rows: ${delErr.message}`);
        return;
      }
      const { error: insErr } = await supabase.from("historical_data").insert(batch.map((u) => u.row));
      if (insErr) {
        setBusy(`Error updating rows: ${insErr.message}`);
        return;
      }
      updated += batch.length;
      setBusy(`Updating ${updated}/${toUpdate.length}…`);
    }

    setBusy(`✓ Added ${toAdd.length} · updated ${toUpdate.length} · ${unchanged} unchanged`);
    clearFile();
    load();
    setTimeout(() => setBusy(""), 3500);
  };

  const RENDER_CAP = 500;

  // ---- Reorganized view: summary, sorting, grouping ----
  const num = (v: number | null | undefined) => (typeof v === "number" ? v : 0);
  const service = (r: Row) => r.code_used || r.cpt_code || r.rev_code || "";
  const paidPct = (r: Row): number | null => {
    const b = num(r.billed_per_day);
    return b > 0 ? num(r.paid_per_day) / b : null;
  };
  const pctClass = (p: number | null) =>
    p == null ? "text-surface-muted" : p >= 0.25 ? "text-recovered" : p >= 0.15 ? "text-gold" : "text-risk";

  // Headline numbers over the filtered set.
  const summary = useMemo(() => {
    let billedSum = 0;
    let paidSum = 0;
    let bothN = 0;
    let avgBilledSum = 0;
    let avgBilledN = 0;
    let avgPaidSum = 0;
    let avgPaidN = 0;
    const prefixes = new Set<string>();
    const payerSet = new Set<string>();
    const stateSet = new Set<string>();
    for (const r of filtered) {
      if (r.prefix) prefixes.add(r.prefix);
      payerSet.add(payerBucket(r.payer));
      if (r.state) stateSet.add(r.state);
      if (r.billed_per_day != null) {
        avgBilledSum += r.billed_per_day;
        avgBilledN++;
      }
      if (r.paid_per_day != null) {
        avgPaidSum += r.paid_per_day;
        avgPaidN++;
      }
      if (r.billed_per_day != null && r.paid_per_day != null) {
        billedSum += r.billed_per_day;
        paidSum += r.paid_per_day;
        bothN++;
      }
    }
    return {
      prefixes: prefixes.size,
      payers: payerSet.size,
      states: stateSet.size,
      avgBilled: avgBilledN ? avgBilledSum / avgBilledN : 0,
      avgPaid: avgPaidN ? avgPaidSum / avgPaidN : 0,
      blendedPct: billedSum > 0 ? paidSum / billedSum : null,
      _bothN: bothN,
    };
  }, [filtered]);

  // Apply the active header sort to the filtered rows.
  const sorted = useMemo(() => {
    if (!sort) return filtered;
    const valOf = (r: Row): number | string => {
      switch (sort.key) {
        case "prefix": return r.prefix ?? "";
        case "stateyear": return `${r.state ?? ""} ${r.year ?? ""}`;
        case "service": return service(r);
        case "description": return r.description ?? "";
        case "billed": return num(r.billed_per_day);
        case "paid": return num(r.paid_per_day);
        case "pct": return paidPct(r) ?? -1;
        default: return "";
      }
    };
    const copy = [...filtered];
    copy.sort((a, b) => {
      const va = valOf(a);
      const vb = valOf(b);
      const cmp =
        typeof va === "number" && typeof vb === "number"
          ? va - vb
          : String(va).localeCompare(String(vb), undefined, { sensitivity: "base", numeric: true });
      return cmp * sort.dir;
    });
    return copy;
  }, [filtered, sort]);

  // Group the (sorted) rows for the grouped view.
  const groupKeyOf = (r: Row) =>
    groupBy === "payer" ? payerBucket(r.payer) : groupBy === "state" ? r.state || "—" : r.year || "—";
  const groups = useMemo(() => {
    if (groupBy === "none") return null;
    const m = new Map<string, Row[]>();
    for (const r of sorted) {
      const k = groupKeyOf(r);
      if (!m.has(k)) m.set(k, []);
      m.get(k)!.push(r);
    }
    const arr = Array.from(m.entries()).map(([key, rs]) => {
      let billed = 0;
      let paid = 0;
      let paidSum = 0;
      let paidN = 0;
      const pfx = new Set<string>();
      for (const r of rs) {
        if (r.prefix) pfx.add(r.prefix);
        if (r.paid_per_day != null) {
          paidSum += r.paid_per_day;
          paidN++;
        }
        if (r.billed_per_day != null && r.paid_per_day != null) {
          billed += r.billed_per_day;
          paid += r.paid_per_day;
        }
      }
      return {
        key,
        rows: rs,
        prefixes: pfx.size,
        avgPaid: paidN ? paidSum / paidN : 0,
        pct: billed > 0 ? paid / billed : null,
      };
    });
    arr.sort((a, b) => b.rows.length - a.rows.length);
    return arr;
  }, [sorted, groupBy]);

  // Flatten to display items (group headers + rows), capped for render.
  type Item = { t: "g"; g: NonNullable<typeof groups>[number] } | { t: "r"; r: Row };
  const items = useMemo<Item[]>(() => {
    const out: Item[] = [];
    let n = 0;
    if (groups) {
      for (const g of groups) {
        out.push({ t: "g", g });
        if (!collapsed.has(g.key)) {
          for (const r of g.rows) {
            if (n >= RENDER_CAP) break;
            out.push({ t: "r", r });
            n++;
          }
        }
        if (n >= RENDER_CAP) break;
      }
    } else {
      for (const r of sorted) {
        if (n >= RENDER_CAP) break;
        out.push({ t: "r", r });
        n++;
      }
    }
    return out;
  }, [groups, sorted, collapsed]);

  const COLS = 7;
  const SortHead = ({ k, label, right }: { k: string; label: string; right?: boolean }) => (
    <th
      className={`th cursor-pointer select-none hover:text-surface-ink ${right ? "text-right" : ""}`}
      onClick={() => cycleSort(k)}
    >
      {label}
      {sort?.key === k && <span className="ml-1 text-command">{sort.dir === 1 ? "▲" : "▼"}</span>}
    </th>
  );

  const exportXlsx = async () => {
    const XLSX = await import("xlsx");
    const data = filtered.map((r) => ({
      Prefix: r.prefix,
      State: r.state,
      Year: r.year,
      Payer: r.payer,
      "Code Type": r.code_type,
      "Code Used": r.code_used,
      CPT: r.cpt_code,
      Rev: r.rev_code,
      Description: r.description,
      "Billed/Day": r.billed_per_day ?? "",
      "Paid/Day": r.paid_per_day ?? "",
    }));
    const ws = XLSX.utils.json_to_sheet(data);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Historical");
    XLSX.writeFile(wb, `historical-data${stateF !== "all" ? "-" + stateF : ""}.xlsx`);
  };

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center gap-3 border-b border-surface-border bg-surface-card px-6 py-3">
        <input
          placeholder="Search prefix, payer, CPT, description…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="input max-w-[22rem] flex-1"
        />
        <select value={stateF} onChange={(e) => setStateF(e.target.value)} className="input max-w-[8rem]">
          <option value="all">All states</option>
          {states.map((s) => (
            <option key={s} value={s}>{s}</option>
          ))}
        </select>
        <select value={yearF} onChange={(e) => setYearF(e.target.value)} className="input max-w-[8rem]">
          <option value="all">All years</option>
          {years.map((y) => (
            <option key={y} value={y}>{y}</option>
          ))}
        </select>
        <select value={payerF} onChange={(e) => setPayerF(e.target.value)} className="input max-w-[9rem]">
          <option value="all">All payers</option>
          {payers.map((p) => (
            <option key={p} value={p}>{p}</option>
          ))}
        </select>
        <select
          value={groupBy}
          onChange={(e) => setGroupBy(e.target.value as "payer" | "state" | "year" | "none")}
          className="input max-w-[10rem]"
          title="Group the rows"
        >
          <option value="payer">Group by Payer</option>
          <option value="state">Group by State</option>
          <option value="year">Group by Year</option>
          <option value="none">No grouping</option>
        </select>
        <div className="ml-auto flex items-center gap-3 text-xs">
          {busy && <span className="font-medium text-secured">{busy}</span>}
          <span className="text-surface-muted">
            <b className="text-surface-ink">{filtered.length}</b> rows
          </span>
          <button
            onClick={exportXlsx}
            disabled={filtered.length === 0}
            className="rounded-lg border border-surface-border px-2.5 py-1.5 text-xs font-semibold text-surface-muted hover:bg-surface disabled:opacity-50"
          >
            ↓ Export
          </button>
          {canEdit && (
            <>
              <input
                ref={fileRef}
                type="file"
                accept=".xlsx,.xls"
                multiple
                onChange={onImport}
                className="hidden"
                id="hist-file"
              />
              <label htmlFor="hist-file" className="btn-gold cursor-pointer">
                ↥ Upload data
              </label>
            </>
          )}
        </div>
      </div>

      {!loading && (
        <div className="grid grid-cols-2 gap-3 border-b border-surface-border bg-surface px-6 py-3 sm:grid-cols-3 lg:grid-cols-6">
          {[
            { l: "Prefixes", v: summary.prefixes.toLocaleString() },
            { l: "Payers", v: String(summary.payers) },
            { l: "States", v: String(summary.states) },
            { l: "Avg Billed/Day", v: moneyCents(Math.round(summary.avgBilled)) },
            { l: "Avg Paid/Day", v: moneyCents(Math.round(summary.avgPaid)), tone: "text-recovered" },
            {
              l: "Avg Paid %",
              v: summary.blendedPct == null ? "—" : `${Math.round(summary.blendedPct * 100)}%`,
              tone: "text-gold",
            },
          ].map((c) => (
            <div key={c.l} className="rounded-xl border border-surface-border bg-surface-card px-3 py-2">
              <div className="text-[10px] font-semibold uppercase tracking-wide text-surface-muted">{c.l}</div>
              <div className={`mt-0.5 font-display text-lg font-bold ${c.tone ?? "text-surface-ink"}`}>{c.v}</div>
            </div>
          ))}
        </div>
      )}

      <div className="scroll-x min-h-0 flex-1 overflow-auto">
        <table className="w-full border-separate border-spacing-0 text-sm">
          <thead className="sticky top-0 z-10 bg-surface">
            <tr>
              <SortHead k="prefix" label="Prefix" />
              <SortHead k="stateyear" label="State · Yr" />
              <SortHead k="service" label="Service" />
              <SortHead k="description" label="Description" />
              <SortHead k="billed" label="Billed/Day" right />
              <SortHead k="paid" label="Paid/Day" right />
              <SortHead k="pct" label="Paid %" right />
            </tr>
          </thead>
          <tbody>
            {loading && (
              <tr>
                <td colSpan={COLS} className="td py-10 text-center text-surface-muted">Loading…</td>
              </tr>
            )}
            {!loading && filtered.length === 0 && (
              <tr>
                <td colSpan={COLS} className="td py-10 text-center text-surface-muted">
                  {rows.length === 0
                    ? "No reference data yet. Upload a Prefix Data export to build it."
                    : "No matches."}
                </td>
              </tr>
            )}
            {!loading &&
              items.map((it, i) => {
                if (it.t === "g") {
                  const g = it.g;
                  const open = !collapsed.has(g.key);
                  return (
                    <tr key={`g-${g.key}`} className="bg-command/[0.05]">
                      <td colSpan={COLS} className="td">
                        <button onClick={() => toggleGroup(g.key)} className="flex w-full items-center gap-3 text-left">
                          <span className="w-3 text-gold">{open ? "▾" : "▸"}</span>
                          <span className="font-semibold">{g.key || "—"}</span>
                          <span className="badge bg-surface text-surface-muted">{g.prefixes} prefixes</span>
                          <span className="ml-auto font-mono text-xs text-surface-muted">
                            avg paid/day{" "}
                            <b className="text-recovered">{moneyCents(Math.round(g.avgPaid))}</b>
                            {g.pct != null && (
                              <>
                                <span className="mx-1 opacity-50">·</span>
                                <b className={pctClass(g.pct)}>{Math.round(g.pct * 100)}%</b>
                              </>
                            )}
                          </span>
                        </button>
                      </td>
                    </tr>
                  );
                }
                const r = it.r;
                const p = paidPct(r);
                return (
                  <tr key={r.id} className={i % 2 ? "bg-surface/40" : "bg-surface-card"}>
                    <td className="td font-mono font-semibold">{r.prefix || "—"}</td>
                    <td className="td whitespace-nowrap text-xs">
                      {r.state || "—"}
                      {r.year ? <span className="text-surface-muted"> · {r.year}</span> : ""}
                    </td>
                    <td className="td font-mono text-xs" title={r.code_type}>{service(r) || "—"}</td>
                    <td className="td max-w-[22rem] truncate text-xs text-surface-muted" title={r.description}>
                      {r.description || "—"}
                    </td>
                    <td className="td text-right font-mono">{moneyCents(r.billed_per_day)}</td>
                    <td className="td text-right font-mono text-recovered">{moneyCents(r.paid_per_day)}</td>
                    <td className={`td text-right font-mono ${pctClass(p)}`}>
                      {p == null ? "—" : `${Math.round(p * 100)}%`}
                    </td>
                  </tr>
                );
              })}
            {!loading && filtered.length > RENDER_CAP && (
              <tr>
                <td colSpan={COLS} className="td py-3 text-center text-xs text-surface-muted">
                  Showing first {RENDER_CAP} of {filtered.length.toLocaleString()} rows — refine your search or filters.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
