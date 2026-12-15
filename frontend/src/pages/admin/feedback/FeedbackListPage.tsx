// Feedback inbox — the admin-facing list of every facility rating.
//
// This is the "Feedback page" that was missing from the UI: capture already
// happened (My bookings + the /rate/:token email link) and the dashboard shows
// an aggregate, but there was nowhere to browse the individual reviews. This
// page fills that gap — a scannable feed of ratings with an at-a-glance summary
// strip, star + search filters, and the Embassy push state per row.
//
// Scope: inherits the navbar Tenant → Organisation → Customer scope
// (TenantScopeContext); star + search filters are page-local. Backed by
// GET /api/ratings (ratingsApi.adminList), which also returns the aggregate
// summary over the whole filtered set.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Star, Search, Loader2, MessageSquareText, RefreshCw, CheckCircle2, AlertTriangle, Clock } from 'lucide-react';
import { ratingsApi, type AdminRating, type RatingSummary } from '@/api/ratings.api';
import { useTenantScope } from '@/context/TenantScopeContext';
import { useRegisterRefresh } from '@/context/RefreshContext';

const PER_PAGE = 15;

const EMPTY_SUMMARY: RatingSummary = {
  average: 0,
  count: 0,
  distribution: [5, 4, 3, 2, 1].map((stars) => ({ stars, count: 0, percent: 0 })),
};

export default function FeedbackListPage() {
  const scope = useTenantScope();

  const [rows, setRows] = useState<AdminRating[]>([]);
  const [summary, setSummary] = useState<RatingSummary>(EMPTY_SUMMARY);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [stars, setStars] = useState<number | null>(null); // exact-star filter
  const [searchInput, setSearchInput] = useState('');
  const [q, setQ] = useState('');                            // debounced
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Debounce the search box so we don't fire a request per keystroke.
  useEffect(() => {
    const t = setTimeout(() => { setQ(searchInput.trim()); setPage(1); }, 350);
    return () => clearTimeout(t);
  }, [searchInput]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const r = await ratingsApi.adminList({
        page,
        limit: PER_PAGE,
        q: q || undefined,
        stars: stars ?? undefined,
        tenant_id: scope.tenantId ?? undefined,
        organisation_id: scope.organisationId ?? undefined,
        customer_id: scope.customerId ?? undefined,
      });
      const payload = r.data;
      setRows(payload?.data || []);
      setTotal(payload?.total || 0);
      setSummary(payload?.summary || EMPTY_SUMMARY);
    } catch {
      setError('Could not load feedback. Please try again.');
      setRows([]);
      setTotal(0);
      setSummary(EMPTY_SUMMARY);
    } finally {
      setLoading(false);
    }
  }, [page, q, stars, scope.tenantId, scope.organisationId, scope.customerId]);

  useEffect(() => { load(); }, [load]);
  useRegisterRefresh(load);

  const lastPage = Math.max(1, Math.ceil(total / PER_PAGE));
  const rangeFrom = total === 0 ? 0 : (page - 1) * PER_PAGE + 1;
  const rangeTo = Math.min(page * PER_PAGE, total);

  function pickStar(next: number | null) {
    setStars((cur) => (cur === next ? null : next));
    setPage(1);
  }

  return (
    <div className="mx-auto max-w-5xl">
      {/* Header */}
      <div className="flex items-start justify-between gap-3 flex-wrap mb-5">
        <div className="flex items-start gap-3">
          <div className="h-10 w-10 rounded-xl bg-amber-50 dark:bg-amber-950/40 text-amber-600 dark:text-amber-400 flex items-center justify-center shrink-0">
            <MessageSquareText className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100 leading-tight">Feedback</h1>
            <p className="text-sm text-slate-500 dark:text-slate-400">Every rating left after a booking, newest first</p>
          </div>
        </div>
        <button
          type="button"
          onClick={load}
          disabled={loading}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-1.5 text-sm font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700/60 disabled:opacity-50 transition-colors"
        >
          <RefreshCw className={'h-3.5 w-3.5 ' + (loading ? 'animate-spin' : '')} />
          Refresh
        </button>
      </div>

      {/* Summary strip */}
      <SummaryStrip summary={summary} activeStar={stars} onPickStar={pickStar} />

      {/* Toolbar: star segmented filter + search */}
      <div className="mt-5 flex items-center justify-between gap-3 flex-wrap">
        <div className="inline-flex rounded-xl bg-slate-100 dark:bg-slate-800 p-0.5 text-sm">
          <StarTab label="All" active={stars === null} onClick={() => pickStar(null)} />
          {[5, 4, 3, 2, 1].map((n) => (
            <StarTab
              key={n}
              label={<span className="inline-flex items-center gap-0.5">{n}<Star className="h-3 w-3 fill-current" /></span>}
              active={stars === n}
              onClick={() => pickStar(n)}
            />
          ))}
        </div>

        <div className="relative w-full sm:w-72">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400 dark:text-slate-500 pointer-events-none" />
          <input
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder="Search comment, facility or person…"
            className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 pl-9 pr-3 py-2 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-amber-400/60 focus:border-amber-400"
          />
        </div>
      </div>

      {/* List */}
      <div className="mt-4">
        {loading ? (
          <div className="flex justify-center py-20">
            <Loader2 className="h-6 w-6 animate-spin text-slate-400 dark:text-slate-500" />
          </div>
        ) : error ? (
          <div className="rounded-2xl border border-rose-200 dark:border-rose-800/50 bg-rose-50 dark:bg-rose-950/30 p-6 text-center text-sm text-rose-700 dark:text-rose-300">
            {error}
          </div>
        ) : rows.length === 0 ? (
          <EmptyState filtered={stars !== null || q !== ''} />
        ) : (
          <ul className="space-y-3">
            {rows.map((r) => <FeedbackCard key={r.id} row={r} />)}
          </ul>
        )}
      </div>

      {/* Pagination */}
      {!loading && !error && total > 0 && (
        <div className="mt-5 flex items-center justify-between gap-3 text-sm">
          <span className="text-slate-500 dark:text-slate-400">
            Showing <span className="font-medium text-slate-700 dark:text-slate-200">{rangeFrom}–{rangeTo}</span> of{' '}
            <span className="font-medium text-slate-700 dark:text-slate-200">{total}</span>
          </span>
          <div className="flex items-center gap-2">
            <PagerButton disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>Previous</PagerButton>
            <span className="text-slate-500 dark:text-slate-400">Page {page} / {lastPage}</span>
            <PagerButton disabled={page >= lastPage} onClick={() => setPage((p) => Math.min(lastPage, p + 1))}>Next</PagerButton>
          </div>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Summary strip — big average + star distribution bars. Each bar is a filter.
// ---------------------------------------------------------------------------
function SummaryStrip({
  summary, activeStar, onPickStar,
}: { summary: RatingSummary; activeStar: number | null; onPickStar: (n: number | null) => void }) {
  return (
    <div className="rounded-2xl bg-white dark:bg-slate-800 border border-slate-200/70 dark:border-slate-700/70 shadow-sm p-5 grid grid-cols-1 sm:grid-cols-[auto_1fr] gap-6">
      {/* Average block */}
      <div className="flex sm:flex-col items-center sm:items-start gap-4 sm:gap-1 sm:pr-6 sm:border-r border-slate-100 dark:border-slate-700/60">
        <div className="text-5xl font-bold text-slate-900 dark:text-slate-100 leading-none">
          {summary.average.toFixed(1)}
          <span className="text-xl text-slate-400 dark:text-slate-500 font-normal"> / 5</span>
        </div>
        <div>
          <div className="flex items-center gap-0.5 text-amber-500">
            {[1, 2, 3, 4, 5].map((n) => (
              <Star key={n} className={'h-4 w-4 ' + (n <= Math.round(summary.average) ? 'fill-amber-400 text-amber-400' : 'text-amber-200 dark:text-amber-900')} />
            ))}
          </div>
          <div className="text-xs text-slate-500 dark:text-slate-400 mt-1">
            {summary.count.toLocaleString()} rating{summary.count === 1 ? '' : 's'}
          </div>
        </div>
      </div>

      {/* Distribution bars */}
      <div className="space-y-1.5 self-center">
        {summary.distribution.map((d) => {
          const active = activeStar === d.stars;
          return (
            <button
              key={d.stars}
              type="button"
              onClick={() => onPickStar(d.stars)}
              className={
                'group flex items-center gap-2.5 w-full text-xs rounded-md px-1.5 py-0.5 -mx-1.5 transition-colors ' +
                (active ? 'bg-amber-50 dark:bg-amber-950/40' : 'hover:bg-slate-50 dark:hover:bg-slate-700/40')
              }
            >
              <span className="w-7 text-slate-600 dark:text-slate-300 inline-flex items-center gap-0.5 shrink-0">
                {d.stars}<Star className="h-3 w-3 fill-amber-400 text-amber-400" />
              </span>
              <div className="flex-1 h-2 rounded-full bg-slate-100 dark:bg-slate-700/60 overflow-hidden">
                <div
                  className={'h-full rounded-full transition-all ' + (active ? 'bg-amber-500' : 'bg-amber-400 group-hover:bg-amber-500')}
                  style={{ width: `${d.percent}%` }}
                />
              </div>
              <span className="w-14 text-right text-slate-500 dark:text-slate-400 tabular-nums shrink-0">
                {d.count} · {d.percent}%
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// One rating card.
// ---------------------------------------------------------------------------
function FeedbackCard({ row }: { row: AdminRating }) {
  const name = row.reviewer_name?.trim() || row.reviewer_username || 'Unknown';
  const { bg, fg } = avatarColor(name);
  const initials = makeInitials(name);
  const facilityType = (row.facility_type || '').replace(/_/g, ' ');

  return (
    <li className="rounded-2xl bg-white dark:bg-slate-800 border border-slate-200/70 dark:border-slate-700/70 shadow-sm p-4 sm:p-5 hover:shadow-md transition-shadow">
      <div className="flex items-start gap-3.5">
        <div className={`h-10 w-10 rounded-full ${bg} ${fg} flex items-center justify-center text-sm font-semibold shrink-0`}>
          {initials}
        </div>

        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-3 flex-wrap">
            <div className="min-w-0">
              <div className="font-semibold text-sm text-slate-900 dark:text-slate-100 leading-tight truncate">{name}</div>
              <div className="text-xs text-slate-500 dark:text-slate-400 leading-tight mt-0.5 truncate">
                <span className="font-medium text-slate-600 dark:text-slate-300">{row.facility_name}</span>
                {facilityType && <> · {facilityType}</>}
                {row.site_name && <> · {row.site_name}</>}
              </div>
            </div>
            <div className="flex items-center gap-2.5 shrink-0">
              <StarRow value={row.stars} />
              <span className="text-xs text-slate-400 dark:text-slate-500 whitespace-nowrap">{formatDate(row.created_at)}</span>
            </div>
          </div>

          {row.comment && (
            <p className="mt-2.5 text-sm text-slate-700 dark:text-slate-300 whitespace-pre-wrap break-words">
              {row.comment}
            </p>
          )}

          {/* Tags (if any) on the left, Embassy sync state pinned right. */}
          <div className="mt-2.5 flex items-center gap-1.5 flex-wrap">
            {row.tags?.map((t) => (
              <span key={t} className="inline-block px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-700/60 text-slate-600 dark:text-slate-300 text-[11px]">
                {t}
              </span>
            ))}
            <span className="ml-auto"><SyncBadge row={row} /></span>
          </div>
        </div>
      </div>
    </li>
  );
}

function StarRow({ value }: { value: number }) {
  return (
    <div className="flex items-center gap-0.5" title={`${value} / 5`}>
      {[1, 2, 3, 4, 5].map((n) => (
        <Star key={n} className={'h-4 w-4 ' + (n <= value ? 'fill-amber-400 text-amber-400' : 'text-slate-300 dark:text-slate-600')} />
      ))}
    </div>
  );
}

// Embassy push state → small badge. Synced = green, failed = amber (with the
// error as a tooltip), otherwise a quiet "Pending" chip.
function SyncBadge({ row }: { row: AdminRating }) {
  if (row.embassy_synced_at) {
    return (
      <span className="inline-flex items-center gap-1 text-[11px] text-emerald-600 dark:text-emerald-400">
        <CheckCircle2 className="h-3.5 w-3.5" /> Synced
      </span>
    );
  }
  if (row.embassy_sync_error) {
    return (
      <span
        className="inline-flex items-center gap-1 text-[11px] text-amber-600 dark:text-amber-400"
        title={row.embassy_sync_error}
      >
        <AlertTriangle className="h-3.5 w-3.5" /> Sync failed
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 text-[11px] text-slate-400 dark:text-slate-500">
      <Clock className="h-3.5 w-3.5" /> Pending
    </span>
  );
}

function StarTab({ label, active, onClick }: { label: React.ReactNode; active: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={
        'px-3 py-1 rounded-lg transition-colors ' +
        (active
          ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-slate-100 font-semibold shadow-sm'
          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100')
      }
    >
      {label}
    </button>
  );
}

function PagerButton({ disabled, onClick, children }: { disabled: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-1.5 font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700/60 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
    >
      {children}
    </button>
  );
}

function EmptyState({ filtered }: { filtered: boolean }) {
  return (
    <div className="rounded-2xl border border-dashed border-slate-200 dark:border-slate-700 bg-slate-50/60 dark:bg-slate-800/40 py-16 text-center">
      <div className="h-12 w-12 rounded-2xl bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-300 dark:text-slate-600 flex items-center justify-center mx-auto mb-3">
        <MessageSquareText className="h-6 w-6" />
      </div>
      <div className="text-sm font-semibold text-slate-700 dark:text-slate-200">
        {filtered ? 'No feedback matches these filters' : 'No feedback yet'}
      </div>
      <div className="text-xs text-slate-500 dark:text-slate-400 mt-1">
        {filtered
          ? 'Try clearing the star filter or search.'
          : 'Ratings appear here once people review their completed bookings.'}
      </div>
    </div>
  );
}

// ----- small helpers -------------------------------------------------------

const AVATAR_PALETTE: { bg: string; fg: string }[] = [
  { bg: 'bg-amber-100 dark:bg-amber-900/40',   fg: 'text-amber-700 dark:text-amber-300' },
  { bg: 'bg-blue-100 dark:bg-blue-900/40',     fg: 'text-blue-700 dark:text-blue-300' },
  { bg: 'bg-purple-100 dark:bg-purple-900/40', fg: 'text-purple-700 dark:text-purple-300' },
  { bg: 'bg-emerald-100 dark:bg-emerald-900/40', fg: 'text-emerald-700 dark:text-emerald-300' },
  { bg: 'bg-rose-100 dark:bg-rose-900/40',     fg: 'text-rose-700 dark:text-rose-300' },
  { bg: 'bg-cyan-100 dark:bg-cyan-900/40',     fg: 'text-cyan-700 dark:text-cyan-300' },
];

function avatarColor(seed: string) {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  return AVATAR_PALETTE[hash % AVATAR_PALETTE.length];
}

function makeInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'U';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

function formatDate(raw: string): string {
  const d = new Date((raw || '').replace(' ', 'T'));
  if (Number.isNaN(d.getTime())) return raw || '';
  const now = Date.now();
  const diffMs = now - d.getTime();
  const day = 24 * 60 * 60 * 1000;
  if (diffMs < day && diffMs >= 0) {
    const hrs = Math.floor(diffMs / (60 * 60 * 1000));
    if (hrs < 1) return 'Just now';
    return `${hrs}h ago`;
  }
  if (diffMs < 7 * day && diffMs >= 0) {
    return `${Math.floor(diffMs / day)}d ago`;
  }
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}
