"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState } from "react";
import { tabsForProfile } from "@/lib/nav";
import type { Profile } from "@/lib/types";

// Clean, consistent stroke icons by route (replaces the mismatched emoji glyphs
// on mobile). Unknown routes fall back to a neutral dot.
function NavIcon({ href, className = "" }: { href: string; className?: string }) {
  const p: Record<string, React.ReactNode> = {
    "/overview": <><rect x="3" y="3" width="7" height="9" rx="1.5" /><rect x="14" y="3" width="7" height="5" rx="1.5" /><rect x="14" y="12" width="7" height="9" rx="1.5" /><rect x="3" y="16" width="7" height="5" rx="1.5" /></>,
    "/home": <><path d="M3 10.5 12 4l9 6.5" /><path d="M5 9.5V20h14V9.5" /></>,
    "/queue": <><path d="M4 5h16M4 12h16M4 19h10" /></>,
    "/collections": <><rect x="5" y="3" width="14" height="18" rx="2" /><path d="M9 7h6M9 11h6M9 15h4" /></>,
    "/payments": <><circle cx="12" cy="12" r="9" /><path d="M12 7v10M9.5 9.5a2.5 2 0 0 1 5 0c0 2.5-5 1.5-5 4a2.5 2 0 0 0 5 0" /></>,
    "/census": <><rect x="3" y="5" width="18" height="16" rx="2" /><path d="M3 9h18M8 3v4M16 3v4" /></>,
    "/billed": <><path d="M6 3h8l4 4v14H6z" /><path d="M14 3v4h4M9 13h6M9 17h6" /></>,
    "/authorizations": <><path d="M12 3 5 6v5c0 4.5 3 7.5 7 9 4-1.5 7-4.5 7-9V6z" /><path d="m9 12 2 2 4-4" /></>,
    "/negotiations": <><path d="M4 8h12l-3-3M20 16H8l3 3" /></>,
    "/projections": <><path d="M4 19V5M4 19h16" /><path d="m7 15 3-4 3 2 4-6" /></>,
    "/repricing": <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>,
    "/historical": <><rect x="3" y="4" width="18" height="4" rx="1" /><path d="M5 8v11h14V8M9 12h6" /></>,
    "/medical-records": <><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /></>,
    "/reporting": <><path d="M4 20V4M4 20h16" /><rect x="7" y="11" width="3" height="6" /><rect x="12" y="7" width="3" height="10" /><rect x="17" y="13" width="3" height="4" /></>,
    "/management": <><circle cx="12" cy="8" r="3" /><path d="M5 20a7 7 0 0 1 14 0" /></>,
    "/import": <><path d="M12 3v12M8 11l4 4 4-4" /><path d="M4 19h16" /></>,
  };
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden>
      {p[href] ?? <circle cx="12" cy="12" r="3.5" />}
    </svg>
  );
}

// Phone navigation: a fixed bottom bar with the 4 most-used tabs + a "More"
// sheet for the rest. Desktop keeps the left Sidebar; this is hidden at md+.
export default function MobileBottomNav({ profile }: { profile: Profile }) {
  const pathname = usePathname();
  const [moreOpen, setMoreOpen] = useState(false);
  const all = tabsForProfile(profile);
  const mobileTabs = all.filter((t) => t.mobile);
  const list = mobileTabs.length ? mobileTabs : all;
  const primary = list.slice(0, 4);
  const isActive = (href: string) => pathname === href || pathname.startsWith(href + "/");
  const moreActive = !primary.some((t) => isActive(t.href)) && all.some((t) => isActive(t.href));

  return (
    <>
      {/* "More" sheet */}
      {moreOpen && (
        <div className="fixed inset-0 z-50 md:hidden" onClick={() => setMoreOpen(false)}>
          <div className="absolute inset-0 bg-black/40" />
          <div
            className="absolute inset-x-0 bottom-0 max-h-[70vh] overflow-y-auto rounded-t-2xl border-t border-surface-border bg-surface-card p-4 pb-[calc(1rem+env(safe-area-inset-bottom))] shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-surface-border" />
            <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-surface-muted">
              All sections
            </div>
            <div className="grid grid-cols-3 gap-2">
              {all.map((t) => {
                const active = isActive(t.href);
                return (
                  <Link
                    key={t.href}
                    href={t.href}
                    onClick={() => setMoreOpen(false)}
                    className={`flex flex-col items-center gap-1.5 rounded-xl border p-3 text-center text-[11px] font-semibold leading-tight ${
                      active
                        ? "border-command bg-command/10 text-command"
                        : "border-surface-border text-surface-ink hover:bg-surface"
                    }`}
                  >
                    <NavIcon href={t.href} className="h-6 w-6" />
                    <span className="line-clamp-2">{t.label}</span>
                  </Link>
                );
              })}
            </div>
          </div>
        </div>
      )}

      <nav
        className="shrink-0 border-t border-command-border bg-command text-command-text md:hidden"
        style={{ paddingBottom: "env(safe-area-inset-bottom)" }}
      >
        <div className="grid grid-cols-5">
          {primary.map((item) => {
            const active = isActive(item.href);
            return (
              <Link
                key={item.href}
                href={item.href}
                className={`relative flex flex-col items-center justify-center gap-1 py-2.5 text-[10.5px] font-semibold leading-none transition-colors ${
                  active ? "text-brand-blue" : "text-command-muted"
                }`}
              >
                {active && (
                  <span className="absolute inset-x-5 top-0 h-0.5 rounded-full bg-brand-blue" aria-hidden />
                )}
                <NavIcon href={item.href} className="h-[22px] w-[22px]" />
                <span className="max-w-full truncate px-0.5">{item.label}</span>
              </Link>
            );
          })}
          <button
            type="button"
            onClick={() => setMoreOpen(true)}
            className={`relative flex flex-col items-center justify-center gap-1 py-2.5 text-[10.5px] font-semibold leading-none transition-colors ${
              moreActive ? "text-brand-blue" : "text-command-muted"
            }`}
          >
            {moreActive && (
              <span className="absolute inset-x-5 top-0 h-0.5 rounded-full bg-brand-blue" aria-hidden />
            )}
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" className="h-[22px] w-[22px]" aria-hidden>
              <circle cx="5" cy="12" r="1.6" fill="currentColor" stroke="none" />
              <circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none" />
              <circle cx="19" cy="12" r="1.6" fill="currentColor" stroke="none" />
            </svg>
            <span>More</span>
          </button>
        </div>
      </nav>
    </>
  );
}
