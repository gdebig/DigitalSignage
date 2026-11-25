export async function apiFetch(path: string, options: RequestInit = {}) {
  const headers: Record<string, string> = {};
  if (options.body && typeof options.body === 'string') {
    headers['Content-Type'] = 'application/json';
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

  return res.json().catch(() => ({}));
}
