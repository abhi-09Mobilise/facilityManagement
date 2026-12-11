// Block form — create + edit under /admin/masters/blocks/:id.
//
// Fields: Organisation (UI-level gate for the Site list), Site (required,
// locked on edit), Name (required), Code, Status. tenant_id comes from the
// parent site on the backend.

import { useEffect, useState } from 'react';
import { Alert, Box, Button, CircularProgress, MenuItem, Paper, Stack, TextField, Snackbar } from '@mui/material';
import { useNavigate, useParams } from 'react-router-dom';
import PageHeader from '@/components/PageHeader';
import { blocksApi } from '@/api/blocks.api';
import { sitesApi } from '@/api/sites.api';
import { organisationsApi } from '@/api/organisations.api';
import { useMastersFilter } from '@/contexts/MastersFilterContext';
import { useTenantScope } from '@/context/TenantScopeContext';
import type { Block, Organisation, Site } from '@/types';

export default function BlockFormPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const filter = useMastersFilter();
  const scope = useTenantScope();
  const editing = id && id !== 'new';

  const [form, setForm] = useState<Partial<Block>>({ status: 1 });
  const [organisationId, setOrganisationId] = useState<number | ''>('');
  const [organisations, setOrganisations] = useState<Organisation[]>([]);
  const [orgsLoading, setOrgsLoading] = useState(false);
  const [sites, setSites] = useState<Site[]>([]);
  const [sitesLoading, setSitesLoading] = useState(false);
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
    if (scope.organisationId && !organisationId) setOrganisationId(scope.organisationId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing, scope.organisationId]);

  useEffect(() => {
    if (!organisationId) { setSites([]); return; }
    setSitesLoading(true);
    const params: Record<string, unknown> = { organisation_id: Number(organisationId), limit: 200 };
    if (!editing && filter.customerId !== null) params.customer_id = filter.customerId;
    sitesApi.list(params)
      .then((r) => setSites(r.data?.data || []))
      .catch(() => setSites([]))
      .finally(() => setSitesLoading(false));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [organisationId, editing, filter.customerId]);

  useEffect(() => {
    if (editing) return;
    if (filter.siteId && !form.site_id) setForm((f) => ({ ...f, site_id: filter.siteId as number }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing, filter.siteId]);

  useEffect(() => {
    if (!editing) return;
    setLoading(true);
    blocksApi.getOne(Number(id)).then((r) => {
      if (r.data) {
        const b = r.data as Block;
        setForm(b);
        if (b.organisation_id) setOrganisationId(b.organisation_id);
      }
    }).finally(() => setLoading(false));
  }, [editing, id]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setSubmitted(true);
    setError(null);
    if (!editing && !organisationId) { setError('Please pick an organisation.'); return; }
    if (!editing && !form.site_id)   { setError('Please pick a site.'); return; }
    if (!(form.name || '').trim())   { setError('Name is required.'); return; }
    setSaving(true);
    try {
      const payload: Partial<Block> & Record<string, unknown> = {
        name: (form.name || '').trim(),
        code: form.code || null,
        status: form.status ?? 1,
      };
      if (!editing) payload.site_id = form.site_id;
      if (editing) { await blocksApi.update(Number(id), payload); navigate('/admin/masters/blocks'); }
      else {
        await blocksApi.create(payload);
        setToast('Block created');
        setTimeout(() => navigate('/admin/masters/blocks'), 900);
      }
    } catch (err: unknown) {
      setError((err as { response?: { data?: { msg?: string } } })?.response?.data?.msg || 'Save failed');
    } finally { setSaving(false); }
  }

  if (loading) return <Box display="flex" justifyContent="center" p={5}><CircularProgress /></Box>;

  return (
    <Box maxWidth={720} mx="auto">
      <PageHeader title={editing ? `Edit block #${id}` : 'New block'} back="/admin/masters/blocks" />
      <Paper sx={{ p: 3 }}>
        <form onSubmit={submit}>
          <Stack spacing={2}>
            {editing && form.source_system && (
              <Alert severity="info">This block is synced from {form.source_system}. Its name is refreshed by the daily sync.</Alert>
            )}
            <TextField
              select required label="Organisation" fullWidth
              value={organisationId}
              onChange={(e) => { setOrganisationId(e.target.value === '' ? '' : Number(e.target.value)); setForm((f) => ({ ...f, site_id: undefined })); }}
              disabled={!!editing || orgsLoading}
              error={submitted && !editing && !organisationId}
              helperText={editing ? 'Organisation cannot be changed after creation.' : 'Sites are filtered to this organisation.'}
            >
              {organisations.map((o) => <MenuItem key={o.id} value={o.id}>{o.name}</MenuItem>)}
            </TextField>
            <TextField
              select required label="Site" fullWidth
              value={form.site_id ?? ''}
              onChange={(e) => setForm({ ...form, site_id: Number(e.target.value) })}
              disabled={!!editing || !organisationId || sitesLoading}
              error={submitted && !editing && !form.site_id}
              helperText={editing ? 'Site cannot be moved after creation.'
                : (!organisationId ? 'Pick an organisation first.'
                  : (sitesLoading ? 'Loading sites…' : (sites.length === 0 ? 'No sites for this organisation.' : 'The tenant is inherited from this site.')))}
            >
              {sites.map((s) => <MenuItem key={s.id} value={s.id}>{s.name}{s.customer_name ? ` · ${s.customer_name}` : ''}</MenuItem>)}
            </TextField>
            <Stack direction={{ xs: 'column', md: 'row' }} spacing={2}>
              <TextField required label="Name" fullWidth value={form.name || ''}
                onChange={(e) => setForm({ ...form, name: e.target.value })} />
              <TextField label="Code" sx={{ width: 200 }} value={form.code || ''}
                onChange={(e) => setForm({ ...form, code: e.target.value })} />
            </Stack>
            <TextField select label="Status" sx={{ width: 200 }} value={form.status ?? 1}
              onChange={(e) => setForm({ ...form, status: Number(e.target.value) as 0 | 1 })}>
              <MenuItem value={1}>Active</MenuItem>
              <MenuItem value={0}>Inactive</MenuItem>
            </TextField>
            {error && <Alert severity="error">{error}</Alert>}
            <Stack direction="row" justifyContent="flex-end" spacing={1}>
              <Button onClick={() => navigate('/admin/masters/blocks')}>Cancel</Button>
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
