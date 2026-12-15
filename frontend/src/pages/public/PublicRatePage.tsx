// Public rating page — the destination of the "Rate this booking" link in
// the feedbackMailer email. No auth required: the signed token in the URL
// (`/rate/:token`) is the proof of identity.
//
// URL supports an optional `?stars=N` query param so the email can show
// 5 clickable star icons that each deep-link with the chosen rating
// pre-selected — one-click rating for users who don't want to add a
// comment or tags.
//
// Styling is intentionally kept in step with the admin Feedback inbox
// (amber stars, rounded-2xl surfaces, slate palette, dark-mode aware) so the
// feedback experience feels like one product from the email through to admin.

import { useCallback, useEffect, useState } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { Loader2, Star, CheckCircle2, CalendarClock, MapPin } from 'lucide-react';
import { publicApi } from '@/api/public.api';
import { Button } from '@/components/ui/button';
import TagInput from '@/components/TagInput';
import PublicShell from './components/PublicShell';

// Quick tags are free-form with suggestions (components/TagInput.tsx), served
// by GET /public/ratings/:token/tags for the booking's tenant.

interface BookingInfo {
  id: number;
  facility_name: string;
  facility_type: string;
  site_name: string | null;
  start_at: string;
  end_at: string;
}

const STAR_LABELS = ['', 'Poor', 'Fair', 'Good', 'Great', 'Excellent'];

export default function PublicRatePage() {
  const { token = '' } = useParams();
  const [searchParams] = useSearchParams();
  const presetStars = Number(searchParams.get('stars')) || 0;

  const [booking, setBooking] = useState<BookingInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [existingLoaded, setExistingLoaded] = useState(false);

  const [stars, setStars] = useState<number>(0);
  const [hoverStar, setHoverStar] = useState<number>(0);
  const [comment, setComment] = useState<string>('');
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState(false);

  useEffect(() => {
    let alive = true;
    publicApi.getRatingBooking(token).then((r) => {
      if (!alive) return;
      if (r.status && r.data?.booking) {
        setBooking(r.data.booking);
        // Pre-fill from existing rating if the user already submitted once.
        const ex = r.data.existing_rating;
        if (ex) {
          setStars(ex.stars);
          setComment(ex.comment || '');
          setSelectedTags(ex.tags || []);
        } else if (presetStars >= 1 && presetStars <= 5) {
          // Pre-select stars from the email click so one tap submits.
          setStars(presetStars);
        }
        setExistingLoaded(true);
      } else {
        setLoadError(r.msg || 'Rating link is invalid or expired');
      }
    }).catch(() => {
      if (alive) setLoadError('Rating link is invalid or expired');
    }).finally(() => {
      if (alive) setLoading(false);
    });
    return () => { alive = false; };
  }, [token, presetStars]);

  const fetchTags = useCallback(
    (q: string) => publicApi.ratingTags(token, q).then((r) => (r.status && r.data) || []),
    [token],
  );

  async function handleSubmit() {
    if (stars < 1) { setSubmitError('Please pick a star rating'); return; }
    setSubmitting(true);
    setSubmitError(null);
    try {
      const r = await publicApi.submitRating(token, {
        stars,
        comment: comment.trim() || undefined,
        tags: selectedTags.length > 0 ? selectedTags : undefined,
      });
      if (r.status) {
        setSubmitted(true);
      } else {
        setSubmitError(r.msg || 'Failed to submit rating');
      }
    } catch {
      setSubmitError('Failed to submit rating');
    } finally {
      setSubmitting(false);
    }
  }

  if (loading) {
    return (
      <PublicShell>
        <div className="page-shell flex justify-center py-24">
          <Loader2 className="h-6 w-6 animate-spin text-slate-400 dark:text-slate-500" />
        </div>
      </PublicShell>
    );
  }

  if (loadError || !booking) {
    return (
      <PublicShell>
        <div className="page-shell">
          <div className="max-w-md mx-auto mt-10 rounded-2xl bg-white dark:bg-slate-800 border border-slate-200/70 dark:border-slate-700/70 shadow-sm p-8 text-center">
            <div className="text-lg font-bold text-slate-900 dark:text-slate-100 mb-1.5">Link not valid</div>
            <div className="text-sm text-slate-600 dark:text-slate-400">{loadError || 'This rating link is invalid or expired.'}</div>
          </div>
        </div>
      </PublicShell>
    );
  }

  if (submitted) {
    return (
      <PublicShell>
        <div className="page-shell">
          <div className="max-w-md mx-auto mt-10 rounded-2xl bg-white dark:bg-slate-800 border border-slate-200/70 dark:border-slate-700/70 shadow-sm overflow-hidden text-center">
            <div className="bg-gradient-to-b from-emerald-50 to-transparent dark:from-emerald-950/40 pt-10 pb-6 px-6">
              <CheckCircle2 className="h-16 w-16 text-emerald-500 dark:text-emerald-400 mx-auto mb-4" />
              <h1 className="text-2xl font-bold text-slate-900 dark:text-slate-100 mb-2">Thanks for your feedback!</h1>
              <p className="text-sm text-slate-600 dark:text-slate-400">
                Your rating helps us improve <strong>{booking.facility_name}</strong> for everyone.
              </p>
            </div>
            {stars > 0 && (
              <div className="pb-8 flex items-center justify-center gap-1">
                {[1, 2, 3, 4, 5].map((n) => (
                  <Star key={n} className={'h-5 w-5 ' + (n <= stars ? 'fill-amber-400 text-amber-400' : 'text-slate-200 dark:text-slate-700')} />
                ))}
              </div>
            )}
          </div>
        </div>
      </PublicShell>
    );
  }

  const slotLabel = formatSlotLabel(booking.start_at, booking.end_at);
  const facilityType = (booking.facility_type || '').replace(/_/g, ' ');
  const isUpdate = existingLoaded && stars > 0;

  return (
    <PublicShell>
      <div className="page-shell">
        <div className="max-w-xl mx-auto mt-6 sm:mt-10">
          <div className="rounded-2xl bg-white dark:bg-slate-800 border border-slate-200/70 dark:border-slate-700/70 shadow-sm overflow-hidden">
            {/* Header band — carries the facility context the email was about. */}
            <div className="bg-gradient-to-br from-amber-50 via-white to-white dark:from-amber-950/30 dark:via-slate-800 dark:to-slate-800 px-6 pt-6 pb-5 border-b border-slate-100 dark:border-slate-700/60">
              <div className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-amber-600 dark:text-amber-400 mb-2">
                <Star className="h-3.5 w-3.5 fill-amber-400 text-amber-400" />
                {isUpdate ? 'Update your rating' : 'Share your feedback'}
              </div>
              <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100 leading-tight">
                How was <span className="text-amber-600 dark:text-amber-400">{booking.facility_name}</span>?
              </h1>
              <div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
                {facilityType && (
                  <span className="inline-flex items-center gap-1 capitalize">
                    <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />{facilityType}
                  </span>
                )}
                {booking.site_name && (
                  <span className="inline-flex items-center gap-1">
                    <MapPin className="h-3.5 w-3.5" />{booking.site_name}
                  </span>
                )}
                <span className="inline-flex items-center gap-1">
                  <CalendarClock className="h-3.5 w-3.5" />{slotLabel}
                </span>
              </div>
            </div>

            {/* Body */}
            <div className="px-6 py-6">
              {/* Stars */}
              <div className="text-sm font-medium text-slate-700 dark:text-slate-300 mb-2">Tap to rate</div>
              <div className="flex items-center gap-1" onMouseLeave={() => setHoverStar(0)}>
                {[1, 2, 3, 4, 5].map((n) => {
                  const active = (hoverStar || stars) >= n;
                  return (
                    <button
                      key={n}
                      type="button"
                      onMouseEnter={() => setHoverStar(n)}
                      onClick={() => setStars(n)}
                      className="p-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 rounded"
                      aria-label={`${n} star${n > 1 ? 's' : ''}`}
                    >
                      <Star
                        className={
                          'h-10 w-10 transition-transform ' +
                          (active ? 'fill-amber-400 text-amber-400 scale-110' : 'text-slate-300 dark:text-slate-600')
                        }
                      />
                    </button>
                  );
                })}
                {stars > 0 && (
                  <span className="ml-3 text-sm font-semibold text-amber-600 dark:text-amber-400">
                    {STAR_LABELS[stars]}
                  </span>
                )}
              </div>

              {/* Comment */}
              <div className="mt-6">
                <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                  Comment <span className="text-slate-400 dark:text-slate-500 font-normal">(optional)</span>
                </label>
                <textarea
                  value={comment}
                  onChange={(e) => setComment(e.target.value.slice(0, 500))}
                  placeholder="Anything we should know?"
                  rows={3}
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900/40 text-slate-900 dark:text-slate-100 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-400/60 focus:border-amber-400 resize-none"
                />
                <div className="text-[11px] text-slate-400 dark:text-slate-500 text-right mt-0.5">{comment.length}/500</div>
              </div>

              {/* Tags */}
              <div className="mt-4">
                <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-2">
                  Quick tags <span className="text-slate-400 dark:text-slate-500 font-normal">(optional)</span>
                </label>
                <TagInput value={selectedTags} onChange={setSelectedTags} fetchSuggestions={fetchTags} disabled={submitting} />
              </div>

              {submitError && (
                <div className="mt-4 p-2.5 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-700/40 text-xs text-rose-700 dark:text-rose-300">
                  {submitError}
                </div>
              )}

              <div className="mt-6">
                <Button
                  onClick={handleSubmit}
                  disabled={submitting || stars < 1}
                  className="w-full bg-emerald-600 hover:bg-emerald-700 text-white"
                >
                  {submitting ? 'Submitting…' : (isUpdate ? 'Update rating' : 'Submit rating')}
                </Button>
              </div>
            </div>
          </div>

          <p className="text-center text-[11px] text-slate-400 dark:text-slate-500 mt-4">
            This link is personal to your booking — please don't share it.
          </p>
        </div>
      </div>
    </PublicShell>
  );
}

function formatSlotLabel(startAt: string, endAt: string): string {
  const s = parseDt(startAt);
  const e = parseDt(endAt);
  if (!s || !e) return `${startAt} → ${endAt}`;
  const weekday = s.toLocaleDateString('en-GB', { weekday: 'short' });
  const date = s.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  const hhmm = (d: Date) =>
    `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return `${weekday}, ${date} · ${hhmm(s)}–${hhmm(e)}`;
}

function parseDt(s: string): Date | null {
  if (!s) return null;
  const d = new Date(s.replace(' ', 'T'));
  return Number.isNaN(d.getTime()) ? null : d;
}
