// Customers CRUD — the level between Organisation and Site (migration 060).
// Backend module at /customers returns the standard paginated envelope.
import { createCrudApi } from './createCrudApi';
import type { Customer } from '@/types';

export const customersApi = createCrudApi<Customer>('/customers');
