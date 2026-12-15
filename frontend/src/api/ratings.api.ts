// Facility feedback ratings — authenticated client.
//
// Used by /my-bookings "Rate" modal to submit a rating and check whether
// the user already rated a given booking (so the UI can toggle between
// "Rate" and "✓ Rated" without a separate flag on the booking row).
//
// Public (token-based) submission from the email link lives in a separate
// public.ratings.api.ts client — this file is for signed-in users only.

import api from './client';
import type { ApiEnvelope } from '@/types';

export interface Rating {
  id: number;
  stars: number;         // 1-5
  comment: string | null;
  tags: string[];
  created_at: string;
}

export interface TagSuggestion { tag: string; count: number; }

export interface CreateRatingPayload {
  booking_id: number;
  stars: number;         // 1-5
  comment?: string;
  tags?: string[];
}

// ----- Admin feedback inbox (GET /ratings) --------------------------------

// One row in the admin feedback list — the rating plus the facility, site and
// reviewer it belongs to, and the Embassy push state.
export interface AdminRating {
  id: number;
  booking_id: number;
  facility_id: number;
  stars: number;
  comment: string | null;
  tags: string[];
  created_at: string;
  updated_at: string;
  facility_name: string;
  facility_type: string;
  site_name: string | null;
  reviewer_name: string;        // "First Last" (may be empty → fall back to username)
  reviewer_username: string;
  embassy_synced_at: string | null;
  embassy_sync_error: string | null;
  embassy_sync_attempts: number;
}

export interface RatingDistributionBucket { stars: number; count: number; percent: number; }

export interface RatingSummary {
  average: number;                          // mean stars over the filtered set
  count: number;                            // total ratings in the filtered set
  distribution: RatingDistributionBucket[]; // 5★ … 1★
}

export interface AdminRatingList {
  data: AdminRating[];
  total: number;
  current_page: number;
  per_page: number;
  summary: RatingSummary;
}

export interface AdminRatingQuery {
  page?: number;
  limit?: number;
  q?: string;
  stars?: number;             // 1-5 exact-star filter
  tenant_id?: number;         // super_admin only
  organisation_id?: number;
  customer_id?: number;
  site_id?: number;
  facility_id?: number;
}

// Strip empty / null / undefined params so we never send ?stars=&q= etc.
function cleanParams(p: AdminRatingQuery): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  (Object.keys(p) as (keyof AdminRatingQuery)[]).forEach((k) => {
    const v = p[k];
    if (v !== undefined && v !== null && v !== '') out[k] = v;
  });
  return out;
}

export const ratingsApi = {
  // Admin feedback inbox — paginated list + an aggregate summary over the
  // whole filtered set. Role-gated on the backend (admins only).
  adminList(params: AdminRatingQuery = {}) {
    return api
      .get<ApiEnvelope<AdminRatingList>>('/ratings', { params: cleanParams(params) })
      .then((r) => r.data);
  },
  // Quick-tag suggestions for the rate form (tenant's own tags + starters).
  // Empty q returns the top tags used as clickable chips.
  tags(q = '', limit = 12) {
    return api
      .get<ApiEnvelope<TagSuggestion[]>>('/ratings/tags', { params: { q, limit } })
      .then((r) => r.data);
  },
  // Returns the caller's existing rating for this booking, or `null` if
  // they haven't rated yet. 404-shaped responses from the backend (not
  // the user's booking) also come back as `rating: null`.
  mineForBooking(bookingId: number) {
    return api
      .get<ApiEnvelope<{ rating: Rating | null }>>(`/ratings/mine/${bookingId}`)
      .then((r) => r.data);
  },
  // Submits or updates (upsert on booking_id) the rating for a completed
  // booking. Backend enforces status === 'completed' and user ownership.
  create(payload: CreateRatingPayload) {
    return api
      .post<ApiEnvelope<{ rating: Rating }>>('/ratings', payload)
      .then((r) => r.data);
  },
};
