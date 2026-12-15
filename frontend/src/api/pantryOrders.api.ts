// Pantry orders placed from FM and fulfilled by Embassy (backend module
// pantryOrders). Status changes arrive by webhook; the UI just re-reads.
import api from './client';
import type { ApiEnvelope } from '@/types';

export type PantryOrderStatus =
  | 'pending_sync' | 'confirmed' | 'accepted' | 'dispatched' | 'delivered' | 'cancelled' | 'failed';

// Statuses the user is still waiting on (UI keeps polling while any exists).
export const ACTIVE_ORDER_STATUSES: PantryOrderStatus[] = ['pending_sync', 'confirmed', 'accepted', 'dispatched'];

export const ORDER_STATUS_LABEL: Record<PantryOrderStatus, string> = {
  pending_sync: 'Sending…',
  confirmed:    'Order placed',
  accepted:     'Preparing',
  dispatched:   'On the way',
  delivered:    'Delivered',
  cancelled:    'Cancelled',
  failed:       'Failed',
};

// A room the caller can order to, plus the pantry that serves it.
export interface OrderableLocation {
  id: number;
  name: string;
  is_wildcard: 0 | 1;           // 1 = the pantry serves every room; delivery is at the pantry
  site_id: number | null;
  site_name: string | null;
  floor_id: number | null;
  floor_name: string | null;
  source_ref: number | null;    // Embassy room id
  pantry: { id: number; name: string; floor_name: string | null };
}

export interface OrderableMenuItem {
  id: number;
  name: string;
  is_paid: 0 | 1;
  price: number | string;
  meal_time_id: number | null;
}

export interface PantryOrderItem {
  id: number;
  menu_item_id: number | null;
  item_name: string;
  quantity: number;
  unit_price: number;
}

export interface PantryOrderRecord {
  id: number;
  status: PantryOrderStatus;
  pantry_id: number | null;
  pantry_name: string | null;
  site_name: string | null;
  floor_name: string | null;
  location_name: string | null;
  external_ref: number | null;  // Embassy order id
  ordered_at: string;
  confirmed_at: string | null;
  accepted_at: string | null;
  dispatched_at: string | null;
  delivered_at: string | null;
  cancelled_at: string | null;
  last_event_at: string | null;
  rating: number | null;
  sync_error: string | null;
  notes: string | null;
  total: number;
  items: PantryOrderItem[];
  user: { id: number; name: string | null } | null;
  // Booking that was running when the order was placed (null if none).
  booking: { id: number; title: string | null; facility_name: string | null; start_at: string | null; end_at: string | null } | null;
}

// The caller's approved booking running right now (null if none), with the
// Embassy room id of its facility so the page can preselect that room.
export interface CurrentPantryBooking {
  id: number;
  title: string | null;
  start_at: string;
  end_at: string;
  facility: {
    id: number; name: string; source_ref: number | null;
    site_id: number | null; site_name: string | null; floor_id: number | null; floor_name: string | null;
  };
}

export interface CreatePantryOrderPayload {
  location_id: number;
  items: { menu_item_id: number; quantity: number }[];
  notes?: string;
}

export const pantryOrdersApi = {
  locations() {
    return api.get<ApiEnvelope<OrderableLocation[]>>('/pantry-orders/locations').then((r) => r.data);
  },
  currentBooking() {
    return api.get<ApiEnvelope<CurrentPantryBooking | null>>('/pantry-orders/booking').then((r) => r.data);
  },
  menu(locationId: number) {
    return api.get<ApiEnvelope<{ location: OrderableLocation; items: OrderableMenuItem[] }>>(
      '/pantry-orders/menu', { params: { location_id: locationId } },
    ).then((r) => r.data);
  },
  mine(limit = 50) {
    return api.get<ApiEnvelope<PantryOrderRecord[]>>('/pantry-orders/mine', { params: { limit } }).then((r) => r.data);
  },
  list(params?: { status?: PantryOrderStatus; limit?: number; tenant_id?: number }) {
    return api.get<ApiEnvelope<PantryOrderRecord[]>>('/pantry-orders', { params }).then((r) => r.data);
  },
  getOne(id: number) {
    return api.get<ApiEnvelope<PantryOrderRecord>>(`/pantry-orders/${id}`).then((r) => r.data);
  },
  create(payload: CreatePantryOrderPayload) {
    return api.post<ApiEnvelope<PantryOrderRecord>>('/pantry-orders', payload).then((r) => r.data);
  },
  retry(id: number) {
    return api.post<ApiEnvelope<PantryOrderRecord>>(`/pantry-orders/${id}/retry`).then((r) => r.data);
  },
};
