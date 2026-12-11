// MastersFilterContext — the shared Site -> Building -> Floor cascade that
// lives inside the Masters tabbed shell (below the navbar Tenant + Org).
//
// Rules:
//   - Setting a higher tier clears every lower tier (change site -> clear
//     building/floor). Mirrors the FK hierarchy.
//   - State is mirrored into sessionStorage so a page refresh keeps the
//     picked scope. Persisted under key 'fm.mastersFilter'.
//   - reset() clears everything at once.
//
// Note: organisationId used to live here too. It's since been promoted to
// TenantScopeContext because the navbar owns it and pages outside the
// masters shell (Dashboard, etc.) also need it. Anything that used to read
// filter.organisationId now reads useTenantScope().organisationId.

import {
  createContext, useCallback, useContext, useEffect, useMemo, useState,
  type ReactNode,
} from 'react';

const STORAGE_KEY = 'fm.mastersFilter';

export interface MastersFilter {
  customerId: number | null;   // 060: above site
  siteId: number | null;
  blockId: number | null;      // 060: between site and building
  buildingId: number | null;
  floorId: number | null;
  setCustomerId: (id: number | null) => void;
  setSiteId: (id: number | null) => void;
  setBlockId: (id: number | null) => void;
  setBuildingId: (id: number | null) => void;
  setFloorId: (id: number | null) => void;
  reset: () => void;
}

interface Persisted {
  customerId: number | null;
  siteId: number | null;
  blockId: number | null;
  buildingId: number | null;
  floorId: number | null;
}

const EMPTY: Persisted = {
  customerId: null,
  siteId: null,
  blockId: null,
  buildingId: null,
  floorId: null,
};

function loadPersisted(): Persisted {
  if (typeof window === 'undefined') return EMPTY;
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return EMPTY;
    const parsed = JSON.parse(raw) as Partial<Persisted>;
    return {
      customerId: typeof parsed.customerId === 'number' ? parsed.customerId : null,
      siteId:     typeof parsed.siteId     === 'number' ? parsed.siteId     : null,
      blockId:    typeof parsed.blockId    === 'number' ? parsed.blockId    : null,
      buildingId: typeof parsed.buildingId === 'number' ? parsed.buildingId : null,
      floorId:    typeof parsed.floorId    === 'number' ? parsed.floorId    : null,
    };
  } catch {
    return EMPTY;
  }
}

function persist(v: Persisted): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(v));
  } catch {
    /* quota / private-mode — best-effort only */
  }
}

const Ctx = createContext<MastersFilter | undefined>(undefined);

export function MastersFilterProvider({ children }: { children: ReactNode }): JSX.Element {
  const [state, setState] = useState<Persisted>(() => loadPersisted());

  useEffect(() => { persist(state); }, [state]);

  const setCustomerId = useCallback((id: number | null) => {
    // Cascade: changing customer clears site + block + building + floor.
    setState((prev) => ({ ...prev, customerId: id, siteId: null, blockId: null, buildingId: null, floorId: null }));
  }, []);

  const setSiteId = useCallback((id: number | null) => {
    // Cascade: changing site clears block + building + floor.
    setState((prev) => ({ ...prev, siteId: id, blockId: null, buildingId: null, floorId: null }));
  }, []);

  const setBlockId = useCallback((id: number | null) => {
    // Cascade: changing block clears building + floor.
    setState((prev) => ({ ...prev, blockId: id, buildingId: null, floorId: null }));
  }, []);

  const setBuildingId = useCallback((id: number | null) => {
    // Cascade: changing building clears floor.
    setState((prev) => ({ ...prev, buildingId: id, floorId: null }));
  }, []);

  const setFloorId = useCallback((id: number | null) => {
    setState((prev) => ({ ...prev, floorId: id }));
  }, []);

  const reset = useCallback(() => setState(EMPTY), []);

  const value = useMemo<MastersFilter>(() => ({
    customerId: state.customerId,
    siteId:     state.siteId,
    blockId:    state.blockId,
    buildingId: state.buildingId,
    floorId:    state.floorId,
    setCustomerId,
    setSiteId,
    setBlockId,
    setBuildingId,
    setFloorId,
    reset,
  }), [state, setCustomerId, setSiteId, setBlockId, setBuildingId, setFloorId, reset]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useMastersFilter(): MastersFilter {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useMastersFilter must be used within <MastersFilterProvider>');
  return ctx;
}

// Non-throwing variant for pages that are shared between the Masters shell
// and legacy standalone routes. Returns a stub with all-null values and
// no-op setters when the provider isn't mounted so the caller can uniformly
// call `filter.setSiteId(...)` without extra gating.
export function useMastersFilterOptional(): MastersFilter & { mounted: boolean } {
  const ctx = useContext(Ctx);
  if (!ctx) {
    return {
      customerId: null,
      siteId:     null,
      blockId:    null,
      buildingId: null,
      floorId:    null,
      setCustomerId:  () => {},
      setSiteId:      () => {},
      setBlockId:     () => {},
      setBuildingId:  () => {},
      setFloorId:     () => {},
      reset:          () => {},
      mounted: false,
    };
  }
  return { ...ctx, mounted: true };
}
