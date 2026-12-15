// Pantry ordering for Embassy users (route /pantry).
//
// 1. Pick the room you are in. Rooms come from the Embassy sync. A room served
//    by several pantries shows up once, with a pantry chooser under it.
//    Preselection order: the room of the booking running right now (061:
//    facilities.source_ref == the Embassy room id)  ->  ?location_id=<FM id>
//    ->  ?loc=<Embassy room id>  ->  last used (localStorage)  ->  first in the list.
// 2. Choose quantities from that pantry's current menu and place the order.
//    FM forwards it to Embassy; a failure keeps the order as "Failed" with a
//    Retry button (same reference, so nothing is ordered twice).
// 3. "My orders" shows every order with its live status. Status changes come
//    from Embassy via webhook, so while any order is still moving we re-read
//    the list every 15 seconds.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { CalendarCheck, Coffee, Loader2, MapPin, Minus, Plus, RefreshCw, RotateCcw, ShoppingBag } from 'lucide-react';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import {
  pantryOrdersApi, ACTIVE_ORDER_STATUSES, ORDER_STATUS_LABEL,
  type CurrentPantryBooking, type OrderableLocation, type OrderableMenuItem, type PantryOrderRecord, type PantryOrderStatus,
} from '@/api/pantryOrders.api';

const LAST_LOCATION_KEY = 'fm_pantry_location';
const POLL_MS = 15000;

const STATUS_CLASS: Record<PantryOrderStatus, string> = {
  pending_sync: 'bg-muted text-muted-foreground',
  confirmed:    'bg-sky-100 text-sky-800 dark:bg-sky-900/40 dark:text-sky-200',
  accepted:     'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200',
  dispatched:   'bg-indigo-100 text-indigo-800 dark:bg-indigo-900/40 dark:text-indigo-200',
  delivered:    'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200',
  cancelled:    'bg-rose-100 text-rose-800 dark:bg-rose-900/40 dark:text-rose-200',
  failed:       'bg-rose-100 text-rose-800 dark:bg-rose-900/40 dark:text-rose-200',
};

type ApiError = { response?: { status?: number; data?: { msg?: string } } };
function errMsg(e: unknown, fallback: string): string {
  return (e as ApiError)?.response?.data?.msg || fallback;
}

function fmtTime(s: string | null | undefined): string {
  if (!s) return '';
  const d = new Date(s.replace(' ', 'T'));
  if (Number.isNaN(d.getTime())) return s;
  return d.toLocaleString(undefined, { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
}

function locationLabel(l: OrderableLocation): string {
  if (l.is_wildcard) return `Any location — collect at ${l.pantry.name}`;
  return l.name;
}

// The physical room behind an entry. Embassy maps a room to each pantry that
// serves it, so one room can arrive as several entries (one per pantry); they
// share the Embassy room id. "Any location" entries are one per pantry.
function placeKey(l: OrderableLocation): string {
  return l.is_wildcard ? `w:${l.id}` : `r:${l.source_ref ?? l.name}`;
}

// Group rooms by site / floor for the <optgroup>s — one option per room.
function groupLocations(list: OrderableLocation[]): { key: string; label: string; items: OrderableLocation[] }[] {
  const groups = new Map<string, { key: string; label: string; items: OrderableLocation[] }>();
  const seen = new Set<string>();
  for (const l of list) {
    const pk = placeKey(l);
    if (seen.has(pk)) continue;
    seen.add(pk);
    const label = [l.site_name, l.floor_name].filter(Boolean).join(' · ') || 'Other';
    if (!groups.has(label)) groups.set(label, { key: label, label, items: [] });
    groups.get(label)!.items.push(l);
  }
  return [...groups.values()];
}

function StatusChip({ status }: { status: PantryOrderStatus }) {
  return (
    <span className={cn('inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium', STATUS_CLASS[status])}>
      {status === 'pending_sync' && <Loader2 className="mr-1 h-3 w-3 animate-spin" />}
      {ORDER_STATUS_LABEL[status]}
    </span>
  );
}

// The step an order is at, for the small progress strip on each card.
const STEPS: PantryOrderStatus[] = ['confirmed', 'accepted', 'dispatched', 'delivered'];
function stepIndex(status: PantryOrderStatus): number {
  const i = STEPS.indexOf(status);
  return i < 0 ? -1 : i;
}

export default function PantryOrderPage() {
  const [searchParams] = useSearchParams();

  const [locations, setLocations] = useState<OrderableLocation[]>([]);
  const [locationId, setLocationId] = useState<number | null>(null);
  const [booking, setBooking] = useState<CurrentPantryBooking | null>(null);
  const [menu, setMenu] = useState<OrderableMenuItem[]>([]);
  const [qty, setQty] = useState<Record<number, number>>({});
  const [notes, setNotes] = useState('');
  const [loadingLocations, setLoadingLocations] = useState(true);
  const [loadingMenu, setLoadingMenu] = useState(false);
  const [placing, setPlacing] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [formOk, setFormOk] = useState<string | null>(null);

  const [orders, setOrders] = useState<PantryOrderRecord[]>([]);
  const [loadingOrders, setLoadingOrders] = useState(true);
  const [ordersError, setOrdersError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState<number | null>(null);

  // ----- locations -------------------------------------------------------
  useEffect(() => {
    let alive = true;
    setLoadingLocations(true);
    Promise.all([
      pantryOrdersApi.locations(),
      pantryOrdersApi.currentBooking().catch(() => ({ status: false, msg: '', data: null })),
    ]).then(([r, bk]) => {
      if (!alive) return;
      const list = r.status ? (r.data || []) : [];
      setLocations(list);
      const running = bk.status ? (bk.data || null) : null;
      setBooking(running);
      if (list.length === 0) return;

      const byBooking = running?.facility.source_ref ?? null;
      const byId = Number(searchParams.get('location_id'));
      const byLoc = Number(searchParams.get('loc'));
      let remembered: number | null = null;
      try { remembered = Number(localStorage.getItem(LAST_LOCATION_KEY)) || null; } catch { /* ignore */ }

      // Within a room, the remembered entry wins (keeps the pantry the user used last).
      const inRoom = (ref: number) => list.find((l) => l.id === remembered && l.source_ref === ref) || list.find((l) => l.source_ref === ref);
      const pick =
        (byBooking && inRoom(byBooking)) ||
        (byId && list.find((l) => l.id === byId)) ||
        (byLoc && inRoom(byLoc)) ||
        (remembered && list.find((l) => l.id === remembered)) ||
        list[0];
      setLocationId(pick.id);
    }).catch((e) => {
      if (alive) setFormError(errMsg(e, 'Could not load locations'));
    }).finally(() => { if (alive) setLoadingLocations(false); });
    return () => { alive = false; };
    // searchParams are read once on mount by design.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const location = useMemo(() => locations.find((l) => l.id === locationId) || null, [locations, locationId]);
  const groups = useMemo(() => groupLocations(locations), [locations]);
  // Every pantry serving the chosen room (length > 1 = let the user choose).
  const siblings = useMemo(
    () => (location ? locations.filter((l) => placeKey(l) === placeKey(location)) : []),
    [locations, location],
  );
  // The <option> that stands for the chosen room (first entry of that room).
  const roomOptionId = siblings.length > 0 ? siblings[0].id : (locationId ?? '');
  const bookedHere = !!(booking && location && !location.is_wildcard && booking.facility.source_ref === location.source_ref);

  function chooseRoom(optionId: number) {
    const first = locations.find((l) => l.id === optionId);
    if (!first) return;
    const same = locations.filter((l) => placeKey(l) === placeKey(first));
    let remembered: number | null = null;
    try { remembered = Number(localStorage.getItem(LAST_LOCATION_KEY)) || null; } catch { /* ignore */ }
    const keep = same.find((l) => l.id === remembered);
    setLocationId((keep || first).id);
  }

  // ----- menu for the chosen location -----------------------------------
  useEffect(() => {
    if (!locationId) { setMenu([]); return; }
    let alive = true;
    setLoadingMenu(true);
    setQty({});
    setFormError(null);
    try { localStorage.setItem(LAST_LOCATION_KEY, String(locationId)); } catch { /* ignore */ }
    pantryOrdersApi.menu(locationId).then((r) => {
      if (!alive) return;
      setMenu(r.status && r.data ? r.data.items : []);
    }).catch((e) => {
      if (alive) setFormError(errMsg(e, 'Could not load the menu'));
    }).finally(() => { if (alive) setLoadingMenu(false); });
    return () => { alive = false; };
  }, [locationId]);

  const lines = useMemo(
    () => menu.filter((m) => (qty[m.id] || 0) > 0).map((m) => ({ item: m, quantity: qty[m.id] })),
    [menu, qty],
  );
  const total = useMemo(() => lines.reduce((s, l) => s + l.quantity * Number(l.item.price || 0), 0), [lines]);

  function bump(id: number, delta: number) {
    setQty((q) => ({ ...q, [id]: Math.max(0, Math.min(50, (q[id] || 0) + delta)) }));
  }

  // ----- my orders -------------------------------------------------------
  const loadOrders = useCallback(async (silent = false) => {
    if (!silent) setLoadingOrders(true);
    try {
      const r = await pantryOrdersApi.mine(50);
      setOrders(r.status ? (r.data || []) : []);
      setOrdersError(null);
    } catch (e) {
      setOrdersError(errMsg(e, 'Could not load your orders'));
    } finally {
      if (!silent) setLoadingOrders(false);
    }
  }, []);
  useEffect(() => { loadOrders(); }, [loadOrders]);

  // Poll while anything is still moving (status comes in by webhook).
  const hasActive = orders.some((o) => ACTIVE_ORDER_STATUSES.includes(o.status));
  const pollRef = useRef<number | null>(null);
  useEffect(() => {
    if (pollRef.current) { window.clearInterval(pollRef.current); pollRef.current = null; }
    if (!hasActive) return;
    pollRef.current = window.setInterval(() => { loadOrders(true); }, POLL_MS);
    return () => { if (pollRef.current) window.clearInterval(pollRef.current); };
  }, [hasActive, loadOrders]);

  // ----- place / retry ---------------------------------------------------
  async function placeOrder() {
    if (!locationId || lines.length === 0) return;
    setPlacing(true);
    setFormError(null);
    setFormOk(null);
    try {
      const r = await pantryOrdersApi.create({
        location_id: locationId,
        items: lines.map((l) => ({ menu_item_id: l.item.id, quantity: l.quantity })),
        notes: notes.trim() || undefined,
      });
      if (!r.status) throw new Error(r.msg || 'Order failed');
      setFormOk(`Order #${r.data?.id} placed${r.data?.external_ref ? ` (Embassy #${r.data.external_ref})` : ''}.`);
      setQty({});
      setNotes('');
    } catch (e) {
      // 422/502 still saved the order (as failed) — the list below shows it with Retry.
      setFormError(errMsg(e, (e as Error).message || 'Could not place the order'));
    } finally {
      setPlacing(false);
      loadOrders(true);
    }
  }

  async function retry(id: number) {
    setRetrying(id);
    try {
      await pantryOrdersApi.retry(id);
    } catch (e) {
      setOrdersError(errMsg(e, 'Retry failed'));
    } finally {
      setRetrying(null);
      loadOrders(true);
    }
  }

  // ----- render ----------------------------------------------------------
  return (
    <div className="space-y-6 max-w-7xl">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h1 className="text-2xl font-bold flex items-center gap-2"><Coffee className="h-6 w-6" /> Pantry</h1>
          <p className="text-sm text-muted-foreground">
            Order from the pantry that serves your location. Your order goes to the pantry team and the status updates here.
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={() => loadOrders()} disabled={loadingOrders}>
          <RefreshCw className={cn('h-4 w-4 mr-2', loadingOrders && 'animate-spin')} /> Refresh
        </Button>
      </div>

      <div className="grid gap-6 lg:grid-cols-5">
        {/* ---------------- order form ---------------- */}
        <Card className="lg:col-span-3">
          <CardContent className="p-5 space-y-5">
            <div className="space-y-2">
              <label className="text-sm font-medium flex items-center gap-2"><MapPin className="h-4 w-4" /> Where are you?</label>
              {loadingLocations ? (
                <div className="text-sm text-muted-foreground flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" /> Loading locations…</div>
              ) : locations.length === 0 ? (
                <div className="text-sm text-muted-foreground">
                  No pantry serves any location for your account yet. Ask your administrator to run the Embassy pantry sync.
                </div>
              ) : (
                <select
                  className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
                  value={roomOptionId}
                  onChange={(e) => chooseRoom(Number(e.target.value))}
                >
                  {groups.map((g) => (
                    <optgroup key={g.key} label={g.label}>
                      {g.items.map((l) => <option key={l.id} value={l.id}>{locationLabel(l)}</option>)}
                    </optgroup>
                  ))}
                </select>
              )}
              {booking && (
                <p className="text-xs text-muted-foreground flex items-center gap-1">
                  <CalendarCheck className="h-3.5 w-3.5" />
                  You're booked in <b>{booking.facility.name}</b> until {fmtTime(booking.end_at)}
                  {bookedHere ? ' — that room is selected, the order will be linked to this booking.' : '.'}
                </p>
              )}
              {location && siblings.length > 1 ? (
                <div className="space-y-1">
                  <div className="text-xs text-muted-foreground">This room is served by {siblings.length} pantries. Order from:</div>
                  <div className="flex flex-wrap gap-2">
                    {siblings.map((l) => (
                      <Button
                        key={l.id} type="button" size="sm"
                        variant={l.id === locationId ? 'default' : 'outline'}
                        onClick={() => setLocationId(l.id)}
                      >
                        <Coffee className="h-3.5 w-3.5 mr-1" />{l.pantry.name}{l.pantry.floor_name ? ` · ${l.pantry.floor_name}` : ''}
                      </Button>
                    ))}
                  </div>
                </div>
              ) : location && (
                <p className="text-xs text-muted-foreground">
                  Served by <b>{location.pantry.name}</b>{location.pantry.floor_name ? ` · ${location.pantry.floor_name}` : ''}
                </p>
              )}
            </div>

            {location && (
              <div className="space-y-2">
                <div className="text-sm font-medium">Menu</div>
                {loadingMenu ? (
                  <div className="text-sm text-muted-foreground flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" /> Loading menu…</div>
                ) : menu.length === 0 ? (
                  <div className="text-sm text-muted-foreground">This pantry has no items on today's menu.</div>
                ) : (
                  <ul className="divide-y rounded-md border">
                    {menu.map((m) => {
                      const q = qty[m.id] || 0;
                      const paid = Number(m.is_paid) === 1 && Number(m.price) > 0;
                      return (
                        <li key={m.id} className={cn('flex items-center justify-between gap-3 px-3 py-2', q > 0 && 'bg-primary/5')}>
                          <div className="min-w-0">
                            <div className="text-sm font-medium truncate">{m.name}</div>
                            <div className="text-xs text-muted-foreground">{paid ? `₹ ${Number(m.price).toFixed(2)}` : 'Free'}</div>
                          </div>
                          <div className="flex items-center gap-1">
                            <Button type="button" variant="outline" size="icon" className="h-8 w-8" onClick={() => bump(m.id, -1)} disabled={q === 0} aria-label={`Fewer ${m.name}`}>
                              <Minus className="h-3.5 w-3.5" />
                            </Button>
                            <span className="w-7 text-center text-sm tabular-nums">{q}</span>
                            <Button type="button" variant="outline" size="icon" className="h-8 w-8" onClick={() => bump(m.id, +1)} disabled={q >= 50} aria-label={`More ${m.name}`}>
                              <Plus className="h-3.5 w-3.5" />
                            </Button>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            )}

            {location && menu.length > 0 && (
              <>
                <div className="space-y-1">
                  <label className="text-sm font-medium" htmlFor="pantry-notes">Note for the pantry (optional)</label>
                  <Input id="pantry-notes" value={notes} maxLength={255} onChange={(e) => setNotes(e.target.value)} placeholder="Less sugar, no ice…" />
                </div>

                <div className="flex items-center justify-between gap-3 flex-wrap pt-1">
                  <div className="text-sm">
                    {lines.length === 0
                      ? <span className="text-muted-foreground">Pick at least one item.</span>
                      : <>{lines.reduce((s, l) => s + l.quantity, 0)} item(s){total > 0 ? <> · <b>₹ {total.toFixed(2)}</b></> : ' · Free'}</>}
                  </div>
                  <Button onClick={placeOrder} disabled={placing || lines.length === 0}>
                    {placing ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <ShoppingBag className="h-4 w-4 mr-2" />}
                    Place order
                  </Button>
                </div>
              </>
            )}

            {formError && <div className="rounded-md border border-rose-300 bg-rose-50 dark:bg-rose-950/30 px-3 py-2 text-sm text-rose-800 dark:text-rose-200">{formError}</div>}
            {formOk && <div className="rounded-md border border-emerald-300 bg-emerald-50 dark:bg-emerald-950/30 px-3 py-2 text-sm text-emerald-800 dark:text-emerald-200">{formOk}</div>}
          </CardContent>
        </Card>

        {/* ---------------- my orders ---------------- */}
        <Card className="lg:col-span-2">
          <CardContent className="p-5 space-y-3">
            <div className="flex items-center justify-between">
              <div className="text-sm font-medium">My orders</div>
              {hasActive && <span className="text-xs text-muted-foreground flex items-center gap-1"><Loader2 className="h-3 w-3 animate-spin" /> live</span>}
            </div>
            {ordersError && <div className="text-sm text-rose-700">{ordersError}</div>}
            {loadingOrders && orders.length === 0 ? (
              <div className="text-sm text-muted-foreground flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</div>
            ) : orders.length === 0 ? (
              <div className="text-sm text-muted-foreground">You have not ordered anything yet.</div>
            ) : (
              <ul className="space-y-3">
                {orders.map((o) => {
                  const step = stepIndex(o.status);
                  return (
                    <li key={o.id} className="rounded-md border p-3 space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <div className="text-sm font-medium">
                          Order #{o.id}{o.external_ref ? <span className="text-muted-foreground font-normal"> · Embassy #{o.external_ref}</span> : null}
                        </div>
                        <StatusChip status={o.status} />
                      </div>
                      <div className="text-xs text-muted-foreground">
                        {o.pantry_name}{o.location_name ? ` → ${o.location_name}` : ''} · {fmtTime(o.ordered_at)}
                      </div>
                      {o.booking && (
                        <div className="text-xs text-muted-foreground">
                          During booking #{o.booking.id}{o.booking.facility_name ? ` · ${o.booking.facility_name}` : ''}
                        </div>
                      )}
                      <ul className="text-sm">
                        {o.items.map((it) => (
                          <li key={it.id} className="flex justify-between gap-2">
                            <span>{it.quantity} × {it.item_name}</span>
                            {it.unit_price > 0 && <span className="text-muted-foreground">₹ {(it.quantity * it.unit_price).toFixed(2)}</span>}
                          </li>
                        ))}
                      </ul>
                      {o.notes && <div className="text-xs text-muted-foreground italic">“{o.notes}”</div>}
                      {step >= 0 && (
                        <div className="flex items-center gap-1 pt-1" aria-label={`Progress: ${ORDER_STATUS_LABEL[o.status]}`}>
                          {STEPS.map((s, i) => (
                            <div key={s} className={cn('h-1.5 flex-1 rounded-full', i <= step ? 'bg-primary' : 'bg-muted')} title={ORDER_STATUS_LABEL[s]} />
                          ))}
                        </div>
                      )}
                      {o.status === 'failed' && (
                        <div className="flex items-start justify-between gap-2 pt-1">
                          <div className="text-xs text-rose-700 dark:text-rose-300">{o.sync_error || 'Could not be sent to the pantry.'}</div>
                          <Button size="sm" variant="outline" onClick={() => retry(o.id)} disabled={retrying === o.id}>
                            {retrying === o.id ? <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" /> : <RotateCcw className="h-3.5 w-3.5 mr-1" />} Retry
                          </Button>
                        </div>
                      )}
                      {o.status === 'delivered' && o.delivered_at && <div className="text-xs text-muted-foreground">Delivered {fmtTime(o.delivered_at)}</div>}
                      {o.status === 'cancelled' && o.cancelled_at && <div className="text-xs text-muted-foreground">Cancelled {fmtTime(o.cancelled_at)}</div>}
                    </li>
                  );
                })}
              </ul>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
