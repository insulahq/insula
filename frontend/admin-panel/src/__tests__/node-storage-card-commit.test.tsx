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
const disk = vi.hoisted(() => ({
  current: {} as Record<string, unknown>,
}));
vi.mock('@/hooks/use-node-storage', () => ({
  useNodeStorage: () => ({
    isLoading: false, error: null,
    data: { data: { disks: [disk.current] } },
  }),
  usePatchNodeDisk: () => ({ mutate: vi.fn(), isPending: false }),
}));

const sv2 = {
  diskKey: 'default-disk', path: '/var/lib/longhorn', tags: [], allowScheduling: true,
  storageMaximum: 314 * GiB, storageAvailable: 260 * GiB, storageScheduled: 211 * GiB, storageReserved: 51 * GiB,
};

describe('NodeStorageCard', () => {
  it('★ reads 80% committed, the warning\'s figure, and draws held back as its own band', () => {
    disk.current = sv2;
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
    expect(screen.queryByTestId('disk-default-disk-mail-reserved')).toBeNull();
  });

  it('★ says how much of the held-back space is mail data', () => {
    // A mail standby: the rule's 35 GiB plus a 61 GiB copy of the mailboxes.
    disk.current = {
      ...sv2, storageMaximum: 150 * GiB, storageAvailable: 69 * GiB, storageScheduled: 29 * GiB,
      storageReserved: 96 * GiB, mailReservedBytes: 61 * GiB,
    };
    render(<NodeStorageCard nodeName="sv3" />);
    const text = screen.getByTestId('disk-default-disk-figures').textContent ?? '';
    expect(text).toContain('96.0 GiB held back (61.0 GiB of it mail data)');
    expect(text).toContain('Committed 29.0 GiB (54%)');
  });
});
