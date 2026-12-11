// Customer form — create + edit under /admin/masters/customers/:id.
//
// Fields: Organisation (required on create, locked on edit), Name (required),
// Code, Logo URL, Status. tenant_id is derived from the organisation on the
// backend. Synced customers (source_system set) keep name/code editable but
// the next Embassy sync will overwrite them — the banner says so.

import { useEffect, useState } from 'react';
import { Alert, Box, Button, CircularProgress, MenuItem, Paper, Stack, TextField, Snackbar } from '@mui/material';
import { useNavigate, useParams } from 'react-router-dom';
import PageHeader from '@/components/PageHeader';
import { customersApi } from '@/api/customers.api';
import { organisationsApi } from '@/api/organisations.api';
import { useTenantScope } from '@/context/TenantScopeContext';
import { useAuth } from '@/context/AuthContext';
import type { Customer, Organisation } from '@/types';

export default function CustomerFormPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const scope = useTenantScope();
  const { user } = useAuth();
  const editing = id && id !== 'new';

  const [form, setForm] = useState<Partial<Customer>>({ status: 1 });
  const [organisations, setOrganisations] = useState<Organisation[]>([]);
  const [orgsLoading, setOrgsLoading] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  useEffect(() => {
    setOrgsLoading(true);
    organisationsApi.list({ limit: 200, tenant_id: scope.tenantId ?? undefined })
      .then((r) => setOrganisations(r.data?.data || []))
      .catch(() => setOrganisations([]))
      .finally(() => setOrgsLoading(false));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope.tenantId, scope.organisationId]);

  useEffect(() => {
    if (editing) return;
    if (scope.organisationId && !form.organisation_id) {
      setForm((f) => ({ ...f, organisation_id: scope.organisationId as number }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing, scope.organisationId]);

  useEffect(() => {
    if (editing) {
      setLoading(true);
      customersApi.getOne(Number(id)).then((r) => r.data && setForm(r.data)).finally(() => setLoading(false));
    }
  }, [editing, id]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setSubmitted(true);
    setError(null);
    if (!editing && !form.organisation_id) { setError('Please pick an organisation.'); return; }
    if (!(form.name || '').trim()) { setError('Name is required.'); return; }
    setSaving(true);
    try {
      const payload: Partial<Customer> & Record<string, unknown> = {
        name: (form.name || '').trim(),
        code: form.code || null,
        logo_url: form.logo_url || null,
        status: form.status ?? 1,
      };
      if (!editing) {
        payload.organisation_id = form.organisation_id;
        if (user?.tenant_id) payload.tenant_id = user.tenant_id;
      }
      if (editing) { await customersApi.update(Number(id), payload); navigate('/admin/masters/customers'); }
      else {
        await customersApi.create(payload);
        setToast('Customer created');
        setTimeout(() => navigate('/admin/masters/customers'), 900);
      }
    } catch (err: unknown) {
      setError((err as { response?: { data?: { msg?: string } } })?.response?.data?.msg || 'Save failed');
    } finally { setSaving(false); }
  }

  if (loading) return <Box display="flex" justifyContent="center" p={5}><CircularProgress /></Box>;

  return (
    <Box maxWidth={720} mx="auto">
      <PageHeader title={editing ? `Edit customer #${id}` : 'New customer'} back="/admin/masters/customers" />
      <Paper sx={{ p: 3 }}>
        <form onSubmit={submit}>
          <Stack spacing={2}>
            {editing && form.source_system && (
              <Alert severity="info">
                This customer is synced from {form.source_system}. Name and code are refreshed by the daily sync.
              </Alert>
            )}
            <TextField
              select required label="Organisation" fullWidth
              value={form.organisation_id ?? ''}
              onChange={(e) => setForm({ ...form, organisation_id: Number(e.target.value) })}
              disabled={!!editing || orgsLoading}
              error={submitted && !editing && !form.organisation_id}
              helperText={editing
                ? 'Organisation cannot be changed after creation.'
                : (orgsLoading ? 'Loading organisations…'
                  : (organisations.length === 0 ? 'No organisations found — create one first at Masters → Organisations.'
                    : 'The tenant is inherited from this organisation.'))}
            >
              {organisations.map((o) => <MenuItem key={o.id} value={o.id}>{o.name}</MenuItem>)}
            </TextField>
            <Stack direction={{ xs: 'column', md: 'row' }} spacing={2}>
              <TextField required label="Name" fullWidth value={form.name || ''}
                onChange={(e) => setForm({ ...form, name: e.target.value })} />
              <TextField label="Code" sx={{ width: 200 }} value={form.code || ''}
                onChange={(e) => setForm({ ...form, code: e.target.value })} />
            </Stack>
            <TextField label="Logo URL" fullWidth value={form.logo_url || ''}
              onChange={(e) => setForm({ ...form, logo_url: e.target.value })} />
            <TextField select label="Status" sx={{ width: 180 }} value={form.status ?? 1}
              onChange={(e) => setForm({ ...form, status: Number(e.target.value) as 0 | 1 })}>
              <MenuItem value={1}>Active</MenuItem>
              <MenuItem value={0}>Inactive</MenuItem>
            </TextField>
            {error && <Alert severity="error">{error}</Alert>}
            <Stack direction="row" justifyContent="flex-end" spacing={1}>
              <Button onClick={() => navigate('/admin/masters/customers')}>Cancel</Button>
              <Button type="submit" variant="contained" disabled={saving}>{saving ? 'Saving…' : 'Save'}</Button>
            </Stack>
          </Stack>
        </form>
      </Paper>
      <Snackbar open={!!toast} autoHideDuration={3000} onClose={() => setToast(null)}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}>
        <Alert severity="success" onClose={() => setToast(null)}>{toast}</Alert>
      </Snackbar>
    </Box>
  );
}
