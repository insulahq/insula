import type { CursorPageMeta, PaginationMeta } from '@insula/api-contracts';

export type { PaginationMeta };

export interface ApiResponse<T> {
  readonly data: T;
}

export interface PaginatedApiResponse<T, P extends CursorPageMeta = PaginationMeta> {
  readonly data: T[];
  readonly pagination: P;
}

export interface ApiErrorResponse {
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly status: number;
    readonly timestamp: string;
    readonly request_id: string;
    readonly details?: Record<string, unknown>;
    readonly remediation?: string;
  };
}

export function success<const T>(data: T): ApiResponse<T> {
  return { data };
}

export function paginated<T, P extends CursorPageMeta>(
  data: T[],
  pagination: P,
): PaginatedApiResponse<T, P> {
  return { data, pagination };
}

export function errorResponse(
  code: string,
  message: string,
  status: number,
  requestId: string,
  details?: Record<string, unknown>,
  remediation?: string,
): ApiErrorResponse {
  return {
    error: {
      code,
      message,
      status,
      timestamp: new Date().toISOString(),
      request_id: requestId,
      ...(details && { details }),
      ...(remediation && { remediation }),
    },
  };
}
