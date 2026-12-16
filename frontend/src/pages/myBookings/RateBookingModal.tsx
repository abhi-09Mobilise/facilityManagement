// Rate modal — opens from the "Rate your past experiences" section on
// /my-bookings. Hits POST /api/ratings and closes on success.
//
// Why we don't inline this into BookingsTable: BookingsTable is a shared
// component (used in facility pages too). Keeping the rating workflow
// self-contained avoids coupling + prop-drilling across pages that don't
// care about ratings.

import { useCallback, useEffect, useRef, useState } from 'react';
import { Star, X } from 'lucide-react';
import { ratingsApi, type Rating } from '@/api/ratings.api';
import { Button } from '@/components/ui/button';
import TagInput from '@/components/TagInput';

// Quick tags are free-form with suggestions (components/TagInput.tsx). The
// list comes from GET /ratings/tags: the tenant's own tags by usage, plus the
// backend's starter set, so "Most mentioned" on the dashboard stays clean.

interface Props {
  bookingId: number;
  facilityName: string;      // "Shivalik"
  slotLabel: string;         // "Fri 10:00–11:00"
  existing?: Rating | null;  // pre-fill if updating an existing rating
  onClose: () => void;
  onSaved: (rating: Rating) => void;
}

const STAR_LABEL = ['', 'Poor', 'Fair', 'Good', 'Great', 'Excellent'];
const COMMENT_MAX = 500;

export default function RateBookingModal({
  bookingId, facilityName, slotLabel, existing, onClose, onSaved,
}: Props) {
  const [stars, setStars] = useState<number>(existing?.stars ?? 0);
  const [hoverStar, setHoverStar] = useState<number>(0);
  const [comment, setComment] = useState<string>(existing?.comment ?? '');
  const [selectedTags, setSelectedTags] = useState<string[]>(existing?.tags ?? []);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchTags = useCallback((q: string) => ratingsApi.tags(q).then((r) => r.data || []), []);

  // Close on Escape — matches the backdrop-click dismiss.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !submitting) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, submitting]);

  const dialogRef = useRef<HTMLDivElement>(null);

  async function handleSubmit() {
    if (stars < 1) { setError('Please pick a star rating'); return; }
    setSubmitting(true);
    setError(null);
    try {
      const res = await ratingsApi.create({
        booking_id: bookingId,
        stars,
        comment: comment.trim() || undefined,
        tags: selectedTags.length > 0 ? selectedTags : undefined,
      });
      if (res.status && res.data?.rating) {
        onSaved(res.data.rating);
        onClose();
      } else {
        setError(res.msg || 'Failed to submit rating');
      }
    } catch (e: unknown) {
      setError((e as { response?: { data?: { msg?: string } } })?.response?.data?.msg
        || 'Failed to submit rating');
    } finally {
      setSubmitting(false);
    }
  }

  const shown = hoverStar || stars;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-[2px] p-4"
      onClick={() => { if (!submitting) onClose(); }}
      role="dialog"
      aria-modal="true"
      aria-label={existing ? 'Update your rating' : 'Rate your experience'}
    >
      <div
        ref={dialogRef}
        className="flex flex-col w-full max-w-[440px] max-h-[88vh] overflow-hidden rounded-2xl bg-white dark:bg-slate-900 shadow-[0_24px_64px_-12px_rgba(15,23,42,0.35)] ring-1 ring-slate-900/5 dark:ring-white/10"
        onClick={(e) => e.stopPropagation()}
      >
        {/* ---------- Header (sticky) ---------- */}
        <div className="flex items-start justify-between gap-3 px-6 pt-5 pb-4 border-b border-slate-100 dark:border-slate-800">
          <div className="min-w-0">
            <h3 className="text-[17px] font-semibold tracking-tight text-slate-900 dark:text-slate-100">
              {existing ? 'Update your rating' : 'Rate your experience'}
            </h3>
            <p className="mt-0.5 text-[12.5px] text-slate-500 dark:text-slate-400 truncate">
              {facilityName} <span className="text-slate-300 dark:text-slate-600">·</span> {slotLabel}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="shrink-0 -mt-0.5 -mr-1.5 grid h-8 w-8 place-items-center rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors disabled:opacity-50"
            aria-label="Close"
          >
            <X className="h-[18px] w-[18px]" />
          </button>
        </div>

        {/* ---------- Scrollable body ---------- */}
        <div className="flex-1 overflow-y-auto px-6 py-5 space-y-6">
          {/* Stars */}
          <section>
            <div className="flex items-baseline justify-between mb-2.5">
              <span className="text-[13px] font-medium text-slate-700 dark:text-slate-300">How was it?</span>
              <span
                className={
                  'text-[13px] font-medium transition-colors ' +
                  (shown ? 'text-amber-600 dark:text-amber-400' : 'text-slate-300 dark:text-slate-600')
                }
              >
                {shown ? STAR_LABEL[shown] : 'Tap to rate'}
              </span>
            </div>
            <div
              className="flex items-center gap-1.5"
              onMouseLeave={() => setHoverStar(0)}
              role="radiogroup"
              aria-label="Star rating"
            >
              {[1, 2, 3, 4, 5].map((n) => {
                const active = shown >= n;
                return (
                  <button
                    key={n}
                    type="button"
                    role="radio"
                    aria-checked={stars === n}
                    onMouseEnter={() => setHoverStar(n)}
                    onFocus={() => setHoverStar(n)}
                    onBlur={() => setHoverStar(0)}
                    onClick={() => { setStars(n); setError(null); }}
                    className="group grid h-11 w-11 place-items-center rounded-xl focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/70 transition-colors hover:bg-amber-50 dark:hover:bg-amber-500/10"
                    aria-label={`${n} star${n > 1 ? 's' : ''}`}
                  >
                    <Star
                      className={
                        'h-7 w-7 transition-all duration-150 ' +
                        (active
                          ? 'fill-amber-400 text-amber-400 drop-shadow-sm scale-105'
                          : 'text-slate-300 dark:text-slate-600 group-hover:text-amber-300')
                      }
                    />
                  </button>
                );
              })}
            </div>
          </section>

          {/* Comment */}
          <section>
            <label htmlFor="rate-comment" className="flex items-baseline justify-between mb-1.5">
              <span className="text-[13px] font-medium text-slate-700 dark:text-slate-300">
                Comment <span className="text-slate-400 dark:text-slate-500 font-normal">· optional</span>
              </span>
              <span className={'text-[11px] tabular-nums ' + (comment.length >= COMMENT_MAX ? 'text-rose-500' : 'text-slate-400 dark:text-slate-500')}>
                {comment.length}/{COMMENT_MAX}
              </span>
            </label>
            <textarea
              id="rate-comment"
              value={comment}
              onChange={(e) => setComment(e.target.value.slice(0, COMMENT_MAX))}
              placeholder="Anything we should know?"
              rows={3}
              className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50/60 dark:bg-slate-800/60 px-3.5 py-2.5 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 resize-none transition-shadow focus:outline-none focus:bg-white dark:focus:bg-slate-800 focus:border-emerald-400 focus:ring-4 focus:ring-emerald-500/10"
            />
          </section>

          {/* Tags */}
          <section>
            <div className="mb-2 text-[13px] font-medium text-slate-700 dark:text-slate-300">
              Quick tags <span className="text-slate-400 dark:text-slate-500 font-normal">· optional</span>
            </div>
            <TagInput value={selectedTags} onChange={setSelectedTags} fetchSuggestions={fetchTags} disabled={submitting} />
          </section>

          {/* Error */}
          {error && (
            <div className="rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800/50 px-3.5 py-2.5 text-[12.5px] text-rose-700 dark:text-rose-300">
              {error}
            </div>
          )}
        </div>

        {/* ---------- Footer (sticky) ---------- */}
        <div className="flex items-center justify-end gap-2.5 px-6 py-4 border-t border-slate-100 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-900/50">
          <Button variant="outline" size="sm" className="h-9 px-4" onClick={onClose} disabled={submitting}>
            Cancel
          </Button>
          <Button
            size="sm"
            onClick={handleSubmit}
            disabled={submitting || stars < 1}
            className="h-9 px-5 bg-emerald-600 hover:bg-emerald-700 text-white shadow-sm shadow-emerald-600/20 disabled:shadow-none"
          >
            {submitting ? 'Submitting…' : (existing ? 'Update rating' : 'Submit rating')}
          </Button>
        </div>
      </div>
    </div>
  );
}
