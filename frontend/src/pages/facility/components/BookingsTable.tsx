import { useMemo, useState } from 'react';
import {
  Box, Paper, Stack, Tabs, Tab, TextField, MenuItem, InputAdornment,
  Table, TableBody, TableCell, TableContainer, TableHead, TableRow,
  Typography, Button, Chip, IconButton, Tooltip, Rating,
} from '@mui/material';
import SearchIcon from '@mui/icons-material/Search';
import CancelIcon from '@mui/icons-material/Cancel';
import RateReviewIcon from '@mui/icons-material/RateReview';
import InfoOutlinedIcon from '@mui/icons-material/InfoOutlined';
import ChevronLeftIcon from '@mui/icons-material/ChevronLeft';
import ChevronRightIcon from '@mui/icons-material/ChevronRight';
import type { BookingStatus, LiveBooking } from '@/types';
import type { Rating as RatingValue } from '@/api/ratings.api';

interface Props {
  upcoming: LiveBooking[];
  past: LiveBooking[];
  onCancel?: (booking: LiveBooking) => Promise<void> | void;
  // Feedback action (My bookings only): when provided, completed Past-tab rows
  // get a Rate / Edit action. `ratedMap` (booking id → existing rating) decides
  // which. Omitting onRate keeps the table rating-free for pages that reuse it.
  onRate?: (booking: LiveBooking) => void;
  ratedMap?: Record<number, RatingValue | undefined>;
}

const STATUS_COLOR: Record<BookingStatus, 'warning' | 'success' | 'error' | 'default' | 'info'> = {
  pending:   'warning',
  approved:  'success',
  rejected:  'error',
  cancelled: 'default',
  completed: 'info',
  released:  'default',
};

function fmt(s?: string) {
  if (!s) return '';
  const d = new Date(s.replace(' ', 'T'));
  if (Number.isNaN(d.getTime())) return s;
  return d.toLocaleString();
}

/**
 * Content of the informational popover shown on a disabled Rate button.
 * An info icon + short heading + one supporting line — a calm "this isn't
 * available yet" state, not an error. Colours come from the app's design
 * tokens so it reads correctly in light and dark themes. The Tooltip wrapper
 * (in the row) supplies the surface, border, shadow and arrow.
 */
function RateUnavailable({ heading, body }: { heading: string; body: string }) {
  return (
    <Stack direction="row" spacing={1} sx={{ px: 1.5, py: 1.25, alignItems: 'flex-start' }}>
      <InfoOutlinedIcon sx={{ fontSize: 18, color: 'var(--amber, #D98A0B)', mt: '1px', flexShrink: 0 }} />
      <Box sx={{ minWidth: 0 }}>
        <Typography sx={{ fontSize: 12.5, fontWeight: 700, lineHeight: 1.3, color: 'var(--text, #1C2433)' }}>
          {heading}
        </Typography>
        <Typography sx={{ fontSize: 12, lineHeight: 1.45, mt: 0.25, color: 'var(--muted-x, #667089)' }}>
          {body}
        </Typography>
      </Box>
    </Stack>
  );
}

/**
 * Live booking table with Upcoming / Past tabs, search, facility filter,
 * and per-row cancel (when applicable).
 *
 * For pending bookings the Status cell now also surfaces the "Pending with"
 * approver name + email (truncated) so the user can see who's holding up
 * their booking without opening the detail page.
 */
export default function BookingsTable({ upcoming, past, onCancel, onRate, ratedMap }: Props) {
  const [tab, setTab] = useState<0 | 1>(0);
  const [search, setSearch] = useState('');
  const [facility, setFacility] = useState('');
  const [page, setPage] = useState(1);
  const pageSize = 8;

  const source = tab === 0 ? upcoming : past;

  const facilities = useMemo(() => {
    const set = new Set<string>();
    source.forEach((b) => b.facility_name && set.add(b.facility_name));
    return Array.from(set).sort();
  }, [source]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return source.filter((b) => {
      if (facility && b.facility_name !== facility) return false;
      if (!q) return true;
      const blob = [
        String(b.id),
        b.title || '',
        b.facility_name || '',
        b.booker_name || '',
        b.booker_lname || '',
      ].join(' ').toLowerCase();
      return blob.includes(q);
    });
  }, [source, search, facility]);

  const total = filtered.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(page, totalPages);
  const rows = filtered.slice((safePage - 1) * pageSize, safePage * pageSize);

  const canCancel = (b: LiveBooking) => b.status === 'pending' || b.status === 'approved';

  // Tooltip content for the Rate button. For a completed booking it is a plain
  // "Leave feedback" hint; otherwise it explains why rating isn't available yet
  // (only 'completed' bookings are rateable — the backend enforces the same).
  const rateReason = (b: LiveBooking): { heading: string; body: string } | null => {
    if (b.status === 'completed') return null; // enabled button → simple hint, no info card
    if (b.status === 'released') {
      return { heading: 'Rating unavailable', body: 'This booking was auto-released because no one checked in.' };
    }
    if (b.status === 'cancelled') {
      return { heading: 'Rating unavailable', body: 'Cancelled bookings can’t be rated.' };
    }
    if (b.status === 'rejected') {
      return { heading: 'Rating unavailable', body: 'Rejected bookings can’t be rated.' };
    }
    return { heading: 'Rating not yet available', body: 'You can rate a booking once it’s completed — checked in and out.' };
  };

  return (
    <Paper variant="outlined" sx={{ p: 2 }}>
      <Stack
        direction={{ xs: 'column', md: 'row' }}
        alignItems={{ xs: 'stretch', md: 'center' }}
        spacing={2} mb={1}
      >
        <Typography variant="h6" sx={{ fontWeight: 600, flexGrow: 1 }}>
          My bookings
        </Typography>
        <TextField
          size="small" placeholder="Search by ID, title, room..."
          value={search}
          onChange={(e) => { setSearch(e.target.value); setPage(1); }}
          InputProps={{
            startAdornment: <InputAdornment position="start"><SearchIcon fontSize="small" /></InputAdornment>,
          }}
          sx={{ minWidth: 240 }}
        />
        <TextField
          select size="small" label="Filter by facility" value={facility}
          onChange={(e) => { setFacility(e.target.value); setPage(1); }}
          sx={{ minWidth: 200 }}
        >
          <MenuItem value="">All facilities</MenuItem>
          {facilities.map((f) => <MenuItem key={f} value={f}>{f}</MenuItem>)}
        </TextField>
      </Stack>

      <Tabs value={tab} onChange={(_, v) => { setTab(v as 0 | 1); setPage(1); }} sx={{ mb: 1 }}>
        <Tab label={`Upcoming (${upcoming.length})`} />
        <Tab label={`Past (${past.length})`} />
      </Tabs>

      <TableContainer>
        <Table size="small">
          <TableHead>
            <TableRow>
              <TableCell sx={{ fontWeight: 700 }}>ID</TableCell>
              <TableCell sx={{ fontWeight: 700 }}>Title</TableCell>
              <TableCell sx={{ fontWeight: 700 }}>Facility</TableCell>
              <TableCell sx={{ fontWeight: 700 }}>When</TableCell>
              <TableCell sx={{ fontWeight: 700 }}>Status</TableCell>
              <TableCell sx={{ fontWeight: 700 }} align="right">Actions</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {rows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={6} align="center" sx={{ py: 4, color: 'text.secondary' }}>
                  No bookings to show.
                </TableCell>
              </TableRow>
            ) : rows.map((b) => (
              <TableRow key={b.id} hover>
                <TableCell>{b.id}</TableCell>
                <TableCell>{b.title || <em style={{ color: '#999' }}>untitled</em>}</TableCell>
                <TableCell>
                  <Chip size="small" label={b.facility_name || `#${b.facility_id}`} variant="outlined" />
                </TableCell>
                <TableCell>{fmt(b.start_at)} {"→"} {fmt(b.end_at)}</TableCell>
                <TableCell>
                  <Stack spacing={0.5}>
                    <Chip size="small" color={STATUS_COLOR[b.status]} label={b.status} sx={{ alignSelf: 'flex-start' }} />
                    {b.status === 'pending' && b.pending_with_name && (
                      <Tooltip title={b.pending_with_email || ''} placement="top" arrow>
                        <Typography variant="caption" color="text.secondary" sx={{ maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          Pending with: <strong>{b.pending_with_name}</strong>
                          {b.pending_with_email ? <> ({b.pending_with_email})</> : null}
                        </Typography>
                      </Tooltip>
                    )}
                  </Stack>
                </TableCell>
                <TableCell align="right">
                  <Stack direction="row" alignItems="center" justifyContent="flex-end" spacing={1}>
                    {/* Feedback action. Shown on every Past-tab row so the
                        option is visible, but only clickable once the booking
                        is 'completed' — the backend rejects anything else. For
                        a non-completed row the button is disabled and its
                        tooltip explains why. */}
                    {onRate && tab === 1 && (
                      ratedMap?.[b.id] ? (
                        <Tooltip title="Edit your feedback">
                          <Stack direction="row" alignItems="center" spacing={0.5}
                            onClick={() => onRate(b)} sx={{ cursor: 'pointer' }}>
                            <Rating value={ratedMap[b.id]!.stars} readOnly size="small" />
                            <Typography variant="caption" color="primary" sx={{ fontWeight: 600 }}>Edit</Typography>
                          </Stack>
                        </Tooltip>
                      ) : (() => {
                        const reason = rateReason(b);       // null when completed (enabled)
                        const isCompleted = b.status === 'completed';
                        return (
                          <Tooltip
                            title={reason ? <RateUnavailable {...reason} /> : 'Leave feedback'}
                            placement="top-end"
                            arrow
                            enterTouchDelay={0}
                            leaveTouchDelay={4000}
                            slotProps={reason ? {
                              tooltip: {
                                sx: {
                                  p: 0,
                                  maxWidth: 260,
                                  // --card is an HSL triplet, so it must be wrapped in hsl().
                                  bgcolor: 'hsl(var(--card))',
                                  backgroundColor: 'hsl(var(--card))',
                                  color: 'var(--text, #1C2433)',
                                  border: '1px solid hsl(var(--border))',
                                  borderRadius: 2,
                                  boxShadow: '0 8px 24px -6px rgba(16,24,40,0.18), 0 2px 6px -2px rgba(16,24,40,0.12)',
                                  backdropFilter: 'none',
                                  opacity: 1,
                                  transformOrigin: 'bottom center',
                                },
                              },
                              arrow: { sx: { color: 'hsl(var(--card))', '&::before': { backgroundColor: 'hsl(var(--card))', border: '1px solid hsl(var(--border))' } } },
                              popper: { modifiers: [{ name: 'preventOverflow', options: { padding: 8 } }] },
                            } : { popper: { modifiers: [{ name: 'preventOverflow', options: { padding: 8 } }] } }}
                          >
                            {/* span wrapper: a disabled MUI Button swallows the
                                hover/focus event, so the Tooltip needs a live
                                element to anchor to. tabIndex keeps it keyboard-
                                reachable while disabled. */}
                            <span style={{ display: 'inline-flex' }} tabIndex={isCompleted ? undefined : 0}>
                              <Button size="small" variant="outlined"
                                startIcon={<RateReviewIcon fontSize="small" />}
                                disabled={!isCompleted}
                                onClick={() => onRate(b)}>
                                Rate
                              </Button>
                            </span>
                          </Tooltip>
                        );
                      })()
                    )}
                    {/* Cancel only on the Upcoming tab — a past booking has
                        already ended, and the backend refuses to cancel it. */}
                    {tab === 0 && onCancel && canCancel(b) && (
                      <Tooltip title="Cancel booking">
                        <IconButton size="small" onClick={() => onCancel(b)}>
                          <CancelIcon fontSize="small" />
                        </IconButton>
                      </Tooltip>
                    )}
                  </Stack>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </TableContainer>

      <Stack direction="row" alignItems="center" justifyContent="space-between" sx={{ mt: 2 }}>
        <Typography variant="body2" color="text.secondary">
          Results ({rows.length} of {total})
        </Typography>
        <Stack direction="row" alignItems="center" spacing={1}>
          <Button startIcon={<ChevronLeftIcon />} size="small"
            onClick={() => setPage((p) => Math.max(1, p - 1))} disabled={safePage <= 1}>Previous</Button>
          <Box sx={{ px: 1.5, py: 0.5, border: '1px solid', borderColor: 'divider', borderRadius: 1, fontSize: 13, color: 'text.secondary' }}>
            Page {safePage} / {totalPages}
          </Box>
          <Button endIcon={<ChevronRightIcon />} size="small"
            onClick={() => setPage((p) => Math.min(totalPages, p + 1))} disabled={safePage >= totalPages}>Next</Button>
        </Stack>
      </Stack>
    </Paper>
  );
}
