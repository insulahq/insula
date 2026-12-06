/**
 * A restore cart's run, opened from the task center (`restore-cart-progress`).
 *
 * The same step-by-step view the cart page opens on Execute, fed by this
 * panel's cart query (which polls while the run goes), plus a way back to
 * the cart — to retry a failed item or roll back, for instance.
 */
import { useNavigate } from 'react-router-dom';
import { RestoreCartProgressModal } from '@insula/ui-restore-cart';

import { useRestoreCart } from '@/hooks/use-restore-carts';

interface Props {
  readonly cartId: string;
  readonly onClose: () => void;
}

export default function RestoreCartProgressTaskModal({ cartId, onClose }: Props) {
  const q = useRestoreCart(cartId);
  const navigate = useNavigate();
  const cart = q.data?.data;
  const bundleId = cart?.bundleId ?? cart?.items[0]?.bundleId ?? null;
  return (
    <RestoreCartProgressModal
      cart={cart}
      isLoading={q.isLoading}
      error={q.error}
      onClose={onClose}
      onOpenCart={cart && bundleId
        ? () => {
          onClose();
          const qs = new URLSearchParams({ bundleId, tenantId: cart.tenantId, cartId });
          navigate(`/backups/restore?${qs.toString()}`);
        }
        : undefined}
    />
  );
}
