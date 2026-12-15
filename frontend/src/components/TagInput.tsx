// Free-form quick tags with suggestions (used by both rate forms).
//
// • Top tags of the tenant show as clickable chips (what the old fixed list
//   was), fetched with an empty query.
// • Typing shows matching existing tags; picking one reuses its spelling.
// • Enter adds what was typed. If it is only a near miss of an existing tag
//   ("Food nt good" vs "Food not good") we ask "Did you mean…?" first, so the
//   dashboard's "Most mentioned" count does not split across spellings.
// • The backend normalises again (trim, case-insensitive de-dupe, 30 chars,
//   10 tags), so this component is a convenience, not the guard.

import { useEffect, useMemo, useRef, useState } from 'react';
import { Plus, X } from 'lucide-react';

export interface TagSuggestion { tag: string; count: number; }

interface Props {
  value: string[];
  onChange: (tags: string[]) => void;
  fetchSuggestions: (q: string) => Promise<TagSuggestion[]>;
  max?: number;        // default 10
  maxLength?: number;  // default 30
  disabled?: boolean;
}

const DEBOUNCE_MS = 200;

function normalize(s: string, maxLength: number): string {
  return s.replace(/\s+/g, ' ').trim().slice(0, maxLength).trim();
}

// Small Levenshtein for the "did you mean" check; inputs are ≤ 30 chars.
function distance(a: string, b: string): number {
  const m = a.length, n = b.length;
  if (!m) return n; if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}

function closeMatch(typed: string, candidates: string[]): string | null {
  const t = typed.toLowerCase();
  let best: string | null = null; let bestD = Infinity;
  for (const c of candidates) {
    const d = distance(t, c.toLowerCase());
    if (d < bestD) { bestD = d; best = c; }
  }
  if (best === null) return null;
  const allowed = t.length >= 8 ? 2 : t.length >= 4 ? 1 : 0;
  return bestD > 0 && bestD <= allowed ? best : null;
}

const chipBase = 'px-2.5 py-1 text-[11px] rounded-full border transition-colors';
const chipOn = 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border-emerald-300 dark:border-emerald-600/40';
const chipOff = 'bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-400 border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-700';

export default function TagInput({ value, onChange, fetchSuggestions, max = 10, maxLength = 30, disabled }: Props) {
  const [top, setTop] = useState<TagSuggestion[]>([]);
  const [query, setQuery] = useState('');
  const [matches, setMatches] = useState<TagSuggestion[]>([]);
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState<{ typed: string; suggested: string } | null>(null);
  const timer = useRef<number | null>(null);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    fetchSuggestions('').then((list) => { if (alive.current) setTop(list); }).catch(() => { /* chips are optional */ });
    return () => { alive.current = false; if (timer.current) window.clearTimeout(timer.current); };
  }, [fetchSuggestions]);

  // Debounced lookup while typing.
  useEffect(() => {
    if (timer.current) window.clearTimeout(timer.current);
    const q = normalize(query, maxLength);
    if (!q) { setMatches([]); return; }
    timer.current = window.setTimeout(() => {
      fetchSuggestions(q).then((list) => { if (alive.current) setMatches(list); }).catch(() => { /* ignore */ });
    }, DEBOUNCE_MS);
  }, [query, fetchSuggestions, maxLength]);

  const selectedKeys = useMemo(() => new Set(value.map((t) => t.toLowerCase())), [value]);
  const full = value.length >= max;

  function add(tag: string) {
    const t = normalize(tag, maxLength);
    if (!t || selectedKeys.has(t.toLowerCase()) || full) return;
    onChange([...value, t]);
    setQuery(''); setMatches([]); setConfirm(null); setOpen(false);
  }
  function remove(tag: string) {
    onChange(value.filter((t) => t.toLowerCase() !== tag.toLowerCase()));
  }
  function toggle(tag: string) {
    if (selectedKeys.has(tag.toLowerCase())) remove(tag); else add(tag);
  }

  // Enter: reuse an existing spelling if it matches, ask on a near miss, else add as new.
  function commitTyped() {
    const t = normalize(query, maxLength);
    if (!t) return;
    const pool = [...matches, ...top].map((s) => s.tag);
    const exact = pool.find((p) => p.toLowerCase() === t.toLowerCase());
    if (exact) { add(exact); return; }
    const near = closeMatch(t, pool.filter((p) => !selectedKeys.has(p.toLowerCase())));
    if (near) { setConfirm({ typed: t, suggested: near }); setOpen(false); return; }
    add(t);
  }

  // Chips: the tenant's top tags, plus any selected tag that is not among them.
  const chips = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const s of top) { if (!seen.has(s.tag.toLowerCase())) { seen.add(s.tag.toLowerCase()); out.push(s.tag); } }
    for (const t of value) { if (!seen.has(t.toLowerCase())) { seen.add(t.toLowerCase()); out.push(t); } }
    return out;
  }, [top, value]);

  const dropdown = open && query.trim().length > 0 && matches.filter((m) => !selectedKeys.has(m.tag.toLowerCase()));

  return (
    <div className="space-y-2">
      {chips.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {chips.map((tag) => {
            const picked = selectedKeys.has(tag.toLowerCase());
            return (
              <button key={tag} type="button" disabled={disabled || (!picked && full)} onClick={() => toggle(tag)}
                className={`${chipBase} ${picked ? chipOn : chipOff} disabled:opacity-50`}>
                {tag}{picked && <X className="inline h-3 w-3 ml-1 -mr-0.5" />}
              </button>
            );
          })}
        </div>
      )}

      <div className="relative">
        <div className="flex items-center gap-1.5">
          <input
            type="text"
            value={query}
            disabled={disabled || full}
            maxLength={maxLength}
            placeholder={full ? `Up to ${max} tags` : 'Add your own tag…'}
            onChange={(e) => { setQuery(e.target.value); setOpen(true); setConfirm(null); }}
            onFocus={() => setOpen(true)}
            onBlur={() => window.setTimeout(() => setOpen(false), 150)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); commitTyped(); }
              if (e.key === 'Escape') { setOpen(false); setConfirm(null); }
            }}
            className="h-9 flex-1 rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 px-3 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:border-emerald-500 disabled:opacity-60"
            aria-label="Add a tag"
          />
          <button type="button" onClick={commitTyped} disabled={disabled || full || !query.trim()}
            className="h-9 px-2.5 rounded-lg border border-slate-300 dark:border-slate-600 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700 disabled:opacity-50"
            aria-label="Add tag">
            <Plus className="h-4 w-4" />
          </button>
        </div>

        {dropdown && dropdown.length > 0 && (
          <ul className="absolute z-20 mt-1 w-full max-h-44 overflow-auto rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 shadow-lg text-sm">
            {dropdown.map((m) => (
              <li key={m.tag}>
                <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => add(m.tag)}
                  className="w-full flex items-center justify-between px-3 py-1.5 text-left hover:bg-slate-50 dark:hover:bg-slate-700">
                  <span>{m.tag}</span>
                  {m.count > 0 && <span className="text-[11px] text-slate-400">{m.count}</span>}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      {confirm && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-200 dark:border-amber-700/40 bg-amber-50 dark:bg-amber-950/30 px-3 py-2 text-xs text-amber-900 dark:text-amber-200">
          <span>Did you mean <b>{confirm.suggested}</b>?</span>
          <button type="button" onClick={() => add(confirm.suggested)} className="px-2 py-0.5 rounded border border-amber-300 dark:border-amber-600 bg-white dark:bg-slate-800">Use “{confirm.suggested}”</button>
          <button type="button" onClick={() => add(confirm.typed)} className="px-2 py-0.5 rounded border border-transparent underline">Keep “{confirm.typed}”</button>
        </div>
      )}

      <div className="text-[11px] text-slate-400 dark:text-slate-500">
        {value.length}/{max} tags · pick a chip or type and press Enter
      </div>
    </div>
  );
}
