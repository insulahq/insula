/**
 * One commit figure for a Longhorn disk: committed of the disk less what is
 * held back, as the storage warning tells it. Production showed a disk at
 * 67% on the dashboard, 80% in the warning, and a third figure here
 * (committed plus held back, of the whole disk).
 */
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import NodeStorageCard from '@/components/NodeStorageCard';

const GiB = 1024 ** 3;
vi.mock('@/hooks/use-node-storage', () => ({
  useNodeStorage: () => ({
    isLoading: false, error: null,
    data: { data: { disks: [{
      diskKey: 'default-disk', path: '/var/lib/longhorn', tags: [], allowScheduling: true,
      storageMaximum: 314 * GiB, storageAvailable: 260 * GiB, storageScheduled: 211 * GiB, storageReserved: 51 * GiB,
    }] } },
  }),
  usePatchNodeDisk: () => ({ mutate: vi.fn(), isPending: false }),
}));

describe('NodeStorageCard', () => {
  it('★ reads 80% committed, the warning\'s figure, and draws held back as its own band', () => {
    const { container } = render(<NodeStorageCard nodeName="sv2" />);
    const text = screen.getByTestId('disk-default-disk-figures').textContent ?? '';
    expect(text).toContain('Committed 211.0 GiB (80%)');
    expect(text).toContain('Free 52.0 GiB');
    expect(text).toContain('51.0 GiB held back');
    const band = container.querySelector('[data-band="reserved"]') as HTMLElement;
    expect(band.className).toMatch(/dark:/);
    expect(band.style.width).toBe('16.2%');
    // Below the 90% "capacity pressure" line now: 80, not (211 + 51) / 314 = 83.
    expect(screen.queryByText(/Capacity pressure/)).toBeNull();
  });
});
