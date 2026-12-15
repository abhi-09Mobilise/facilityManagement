// Customers list — Masters tab for the level between Organisation and Site
// (migration 060). Embassy calls this "Customer master".
//
// Scope model: Tenant + Organisation come from the navbar (TenantScopeContext);
// search stays page-local via the FilterPopover.

import { useEffect, useMemo, useState } from 'react';
import { Box, Stack, Switch, TextField, Typography } from '@mui/material';
import type { GridColDef } from '@mui/x-data-grid';
import { useNavigate } from 'react-router-dom';
import PageHeader from '@/components/PageHeader';
import CrudTable from '@/components/CrudTable';
import FilterPopover from '@/components/FilterPopover';
import { customersApi } from '@/api/customers.api';
import { useTenantScope } from '@/context/TenantScopeContext';
import { useRegisterRefresh } from '@/context/RefreshContext';
import type { Customer } from '@/types';

type CustomerRow = Customer & { _sno: number };

export default function CustomersListPage() {
  const navigate = useNavigate();
  const scope = useTenantScope();

  const [rows, setRows] = useState<Customer[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [q, setQ] = useState('');
  const [loading, setLoading] = useState(false);
  const [draftQ, setDraftQ] = useState('');

  async function load() {
    setLoading(true);
    try {
      const params: Record<string, unknown> = { page, limit: pageSize, q };
      if (scope.tenantId !== null)       params.tenant_id       = scope.tenantId;
      if (scope.organisationId !== null) params.organisation_id = scope.organisationId;
      const r = await customersApi.list(params);
      setRows(r.data?.data || []);
      setTotal(r.data?.total || 0);
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page, pageSize, q, scope.tenantId, scope.organisationId]);

  useRegisterRefresh(load);

  const [savingId, setSavingId] = useState<number | null>(null);
  async function toggleStatus(row: Customer, on: boolean) {
    const next: 0 | 1 = on ? 1 : 0;
    if (row.status === next) return;
    setSavingId(row.id);
    setRows((rs) => rs.map((r) => (r.id === row.id ? { ...r, status: next } : r)));
    try {
      await customersApi.update(row.id, { status: next });
    } catch (err) {
      setRows((rs) => rs.map((r) => (r.id === row.id ? { ...r, status: row.status } : r)));
      alert((err as { response?: { data?: { msg?: string } } })?.response?.data?.msg
        || (err as Error)?.message || 'Failed to update status');
    } finally {
      setSavingId(null);
    }
  }

  const displayRows: CustomerRow[] = useMemo(
    () => rows.map((r, i) => ({ ...r, _sno: (page - 1) * pageSize + i + 1 })),
    [rows, page, pageSize],
  );

  const columns: GridColDef<CustomerRow>[] = [
    { field: '_sno', headerName: 'S.No', width: 80, sortable: false, filterable: false },
    { field: 'tenant_name', headerName: 'Tenant', width: 160,
      valueGetter: (_v, row) => row.tenant_name || row.tenant_id },
    { field: 'organisation_name', headerName: 'Organisation', width: 180,
      valueGetter: (_v, row) => row.organisation_name || '—' },
    { field: 'name', headerName: 'Name', flex: 1, minWidth: 220 },
    { field: 'code', headerName: 'Code', width: 140 },
    { field: 'site_count', headerName: 'Sites', width: 90,
      valueGetter: (_v, row) => row.site_count ?? 0 },
    { field: 'source_system', headerName: 'Source', width: 110,
      valueGetter: (_v, row) => (row.source_system ? row.source_system : 'manual') },
    {
      field: 'status', headerName: 'Status', width: 140, sortable: false,
      renderCell: (p) => {
        const isActive = p.row.status === 1;
        return (
          <Stack direction="row" alignItems="center" spacing={0.5}>
            <Switch size="small" checked={isActive} disabled={savingId === p.row.id}
              onChange={(_e, on) => toggleStatus(p.row, on)} onClick={(e) => e.stopPropagation()} />
            <Typography variant="caption" sx={{ color: isActive ? 'success.main' : 'text.secondary', fontWeight: 500 }}>
              {isActive ? 'Active' : 'Inactive'}
            </Typography>
          </Stack>
        );
      },
    },
  ];

  return (
    <Box>
      <PageHeader
        title="Customers"
        subtitle="Clients / profit lines within an organisation — sites belong to a customer"
        addLabel="New customer"
        onAdd={() => navigate('/admin/masters/customers/new')}
      >
        <FilterPopover
          count={q ? 1 : 0}
          onOpen={() => setDraftQ(q)}
          onApply={() => { setQ(draftQ); setPage(1); }}
          onClear={() => { setDraftQ(''); setQ(''); setPage(1); }}
        >
          <TextField label="Search" size="small" value={draftQ} onChange={(e) => setDraftQ(e.target.value)}
            placeholder="Name or code" autoFocus />
        </FilterPopover>
      </PageHeader>

      <CrudTable<CustomerRow>
        rows={displayRows} columns={columns} loading={loading}
        emptyMessage="No customers yet."
        emptyHint="Add a customer, then create its sites under it."
        getRowId={(r) => r.id}
        rowCount={total} page={page} pageSize={pageSize}
        onPageChange={(p, ps) => { setPage(p); setPageSize(ps); }}
        onEdit={(row) => navigate(`/admin/masters/customers/${row.id}`)}
        onDelete={async (row) => { await customersApi.remove(row.id); load(); }}
      />
    </Box>
  );
}
