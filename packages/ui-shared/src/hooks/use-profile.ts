import { useMutation } from '@tanstack/react-query';
import type { ApiEnvelope, ProfileResponse, UpdateProfileRequest } from '@insula/api-contracts';
import { apiFetch } from '@insula/panel-api';

/** Wire shape from @insula/api-contracts. */
type UpdateProfileInput = UpdateProfileRequest;

export function useUpdateProfile() {
  return useMutation({
    mutationFn: (input: UpdateProfileInput) =>
      apiFetch<ApiEnvelope<ProfileResponse>>('/api/v1/auth/profile', {
        method: 'PATCH',
        body: JSON.stringify(input),
      }),
  });
}
