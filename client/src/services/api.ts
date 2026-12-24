const API_BASE_URL = import.meta.env.VITE_API_URL || '';
const DEFAULT_TIMEOUT_MS = 45000;

interface RequestOptions extends RequestInit {
  data?: any;
  timeoutMs?: number;
}

export async function apiRequest<T = any>(endpoint: string, options: RequestOptions = {}): Promise<T> {
  const { data, headers, timeoutMs = DEFAULT_TIMEOUT_MS, signal: externalSignal, ...customConfig } = options;

  const defaultHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
  };

  const token = typeof window !== 'undefined' ? localStorage.getItem('cb_token') : null;
  if (token) {
    defaultHeaders['Authorization'] = `Bearer ${token}`;
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const config: RequestInit = {
    ...customConfig,
    headers: {
      ...defaultHeaders,
      ...headers,
    },
    credentials: 'include', // Include HTTP-only cookies
    signal: controller.signal,
  };

  if (data) {
    config.body = JSON.stringify(data);
  }

  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}${endpoint}`, config);
  } catch (err: any) {
    const isAbort = err?.name === 'AbortError' || controller.signal.aborted;
    const isExternalCancel = Boolean(externalSignal?.aborted);
    if (isAbort && !isExternalCancel) {
      const timeoutErr: any = new Error(
        'The server took too long to respond (it may be waking up from sleep). Please wait a few seconds and try again.'
      );
      timeoutErr.statusCode = 0;
      timeoutErr.code = 'REQUEST_TIMEOUT';
      throw timeoutErr;
    }
    const networkErr: any = new Error(
      'Unable to reach the contest server. It may be starting up or experiencing a temporary connection issue. Please wait a few seconds and try again.'
    );
    networkErr.statusCode = 0;
    networkErr.code = 'NETWORK_ERROR';
    throw networkErr;
  } finally {
    clearTimeout(timeoutId);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }

  const result = await response.json().catch(() => ({}));

  if (!response.ok) {
    const isGatewayWakeError = [502, 503, 504].includes(response.status) && !result.message;
    const message = isGatewayWakeError
      ? `The contest server is temporarily unavailable or waking up (HTTP ${response.status}). Please wait a few seconds and try again.`
      : result.message || 'Network request failed';
    const error: any = new Error(message);
    error.statusCode = response.status;
    error.code = isGatewayWakeError ? 'SERVER_UNAVAILABLE' : result.code || 'UNKNOWN_ERROR';
    error.data = result;
    throw error;
  }

  return result as T;
}

export const api = {
  get: <T = any>(endpoint: string, options?: RequestOptions) =>
    apiRequest<T>(endpoint, { ...options, method: 'GET' }),

  post: <T = any>(endpoint: string, data?: any, options?: RequestOptions) =>
    apiRequest<T>(endpoint, { ...options, method: 'POST', data }),

  patch: <T = any>(endpoint: string, data?: any, options?: RequestOptions) =>
    apiRequest<T>(endpoint, { ...options, method: 'PATCH', data }),

  delete: <T = any>(endpoint: string, data?: any, options?: RequestOptions) =>
    apiRequest<T>(endpoint, { ...options, method: 'DELETE', data }),
};
