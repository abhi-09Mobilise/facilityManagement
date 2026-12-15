// F06 - Pantries + menu items + facility-link API.
import api from './client';
import type { ApiEnvelope } from '@/types';

export interface Pantry {
  id: number;
  tenant_id?: number;
  site_id: number;
  site_name?: string;
  // Optional floor (migration 055). Null = site-level pantry.
  floor_id?: number | null;
  floor_name?: string | null;
  name: string;
  status: 0 | 1;
  menu_count?: number;
  // Set when the row is mirrored from an external system (e.g. 'embassy');
  // such pantries are read-only here except for status.
  source_system?: string | null;
}

// A room this pantry serves (synced from Embassy's room -> pantry map).
export interface PantryLocation {
  id: number;
  name: string;
  site_id: number | null;
  floor_id: number | null;
  floor_name?: string | null;
  is_wildcard: 0 | 1; // 1 = serves every room
  status: 0 | 1;
}

export interface PantryMenuItem {
  id?: number;
  pantry_id?: number;
  name: string;
  meal_time_id?: number | null;
  // Whether the item carries a price; when 0 the backend forces price to 0
  // so the booker-side panel can show a "Free" badge instead of a price.
  is_paid?: 0 | 1;
  price: number;
  status?: 0 | 1;
}

export interface PantryDetail extends Pantry {
  menu: PantryMenuItem[];
  locations?: PantryLocation[];
}

// Used by FacilityDetailPage to render the booking pantry panel.
export interface FacilityMenuPantry {
  id: number;
  name: string;
  site_id: number;
  items: { id: number; pantry_id: number; name: string; meal_time_id: number | null; price: number }[];
}

export const pantriesApi = {
  list(params?: { site_id?: number; tenant_id?: number }) {
    return api.get<ApiEnvelope<Pantry[]>>('/pantries', { params }).then((r) => r.data);
  },
  getOne(id: number) {
    return api.get<ApiEnvelope<PantryDetail>>(`/pantries/${id}`).then((r) => r.data);
  },
  create(payload: Partial<Pantry>) {
    return api.post<ApiEnvelope<{ id: number }>>('/pantries', payload).then((r) => r.data);
  },
  update(id: number, payload: Partial<Pantry>) {
    return api.put<ApiEnvelope>(`/pantries/${id}`, payload).then((r) => r.data);
  },
  remove(id: number) {
    return api.delete<ApiEnvelope>(`/pantries/${id}`).then((r) => r.data);
  },
  listMenu(id: number) {
    return api.get<ApiEnvelope<PantryMenuItem[]>>(`/pantries/${id}/menu`).then((r) => r.data);
  },
  replaceMenu(id: number, items: PantryMenuItem[]) {
    return api.put<ApiEnvelope<{ count: number }>>(`/pantries/${id}/menu`, { items }).then((r) => r.data);
  },
};

// Facility <-> pantries helpers (mounted under /facilities/:id/pantries
// + /facilities/:id/menu).
export const facilityPantriesApi = {
  list(facilityId: number) {
    return api.get<ApiEnvelope<Pantry[]>>(`/facilities/${facilityId}/pantries`).then((r) => r.data);
  },
  replace(facilityId: number, pantryIds: number[]) {
    return api.put<ApiEnvelope<{ count: number }>>(`/facilities/${facilityId}/pantries`, { pantry_ids: pantryIds })
      .then((r) => r.data);
  },
  // For the booking page - returns pantries+items linked to a facility.
  menu(facilityId: number) {
    // Backend mounts this at GET /facilities/:id/menu (facilities.routes.js),
    // NOT under /facilities/:id/pantries — that sub-router only has list/replace.
    return api.get<ApiEnvelope<FacilityMenuPantry[]>>(`/facilities/${facilityId}/menu`).then((r) => r.data);
  },
};
