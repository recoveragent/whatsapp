import { describe, expect, it, vi } from 'vitest';
import { getAdminFlowPresetSnapshot } from './admin-flow-preset-store';

describe('global flow snapshot lookup', () => {
  it('prefers an organization override over the built-in snapshot', async () => {
    const snapshot = { name: 'Edited', trigger_type: 'keyword', nodes: [] };
    const maybeSingle = vi.fn().mockResolvedValue({ data: { payload: snapshot }, error: null });
    const eq = vi.fn().mockReturnThis();
    const select = vi.fn().mockReturnValue({ eq, maybeSingle });
    const db = { from: vi.fn().mockReturnValue({ select }) };
    const result = await getAdminFlowPresetSnapshot(db as never, 'org-one', 'checkout_payment_recovery');
    expect(result?.name).toBe('Edited');
    expect(eq).toHaveBeenCalledWith('organization_id', 'org-one');
    expect(eq).toHaveBeenCalledWith('slug', 'checkout_payment_recovery');
  });
  it('uses the built-in snapshot when there is no saved override', async () => {
    const maybeSingle = vi.fn().mockResolvedValue({ data: null, error: null });
    const eq = vi.fn().mockReturnThis();
    const db = { from: vi.fn().mockReturnValue({ select: () => ({ eq, maybeSingle }) }) };
    expect(await getAdminFlowPresetSnapshot(db as never, 'org-one', 'checkout_payment_recovery')).not.toBeNull();
  });
});
