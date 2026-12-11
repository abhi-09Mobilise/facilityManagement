// Blocks CRUD — the level between Site and Building (migration 060).
// Backend module at /blocks returns the standard paginated envelope.
import { createCrudApi } from './createCrudApi';
import type { Block } from '@/types';

export const blocksApi = createCrudApi<Block>('/blocks');
