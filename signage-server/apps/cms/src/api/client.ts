let currentCsrfToken: string | null = null;

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function setCsrfToken(token: string | null): void {
  currentCsrfToken = token && token.trim() ? token.trim() : null;
}

export function getCsrfToken(): string | null {
  return currentCsrfToken;
}

export async function apiFetch(path: string, options: RequestInit = {}) {
  const headers: Record<string, string> = {};
  if (options.body && typeof options.body === 'string') {
    headers['Content-Type'] = 'application/json';
  }

  const method = (options.method || 'GET').toUpperCase();
  if (UNSAFE_METHODS.has(method) && currentCsrfToken) {
    headers['X-CSRF-Token'] = currentCsrfToken;
  }

  if (options.headers) {
    Object.assign(headers, options.headers);
  }

  const res = await fetch(path, {
    ...options,
    headers,
    credentials: 'include'
  });

  if (!res.ok) {
    let errorMsg = `HTTP ${res.status}`;
    try {
      const errorBody = await res.json();
      errorMsg = errorBody.error || errorBody.message || errorMsg;
    } catch {
      errorMsg = res.statusText || errorMsg;
    }
    throw new Error(errorMsg);
  }

  const data = await res.json().catch(() => ({}));
  if (data && typeof data === 'object' && typeof data.csrf_token === 'string') {
    setCsrfToken(data.csrf_token);
  }
  return data;
}
