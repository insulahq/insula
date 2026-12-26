import { useMutation } from '@tanstack/react-query';
import type { ApiEnvelope, ChangePasswordRequest, ChangePasswordResponse } from '@insula/api-contracts';
import { apiFetch } from '@insula/panel-api';

/** Wire shape from @insula/api-contracts. */
type ChangePasswordInput = ChangePasswordRequest;

export function useChangePassword() {
  return useMutation({
    mutationFn: (input: ChangePasswordInput) =>
      apiFetch<ApiEnvelope<ChangePasswordResponse>>('/api/v1/auth/password', {
        method: 'PATCH',
        body: JSON.stringify(input),
      }),
  });
}
