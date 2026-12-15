export function normalizeAuthToken(token?: unknown): string {
  if (typeof token !== 'string') {
    return '';
  }
  const trimmed = token.trim();
  if (!trimmed) {
    return '';
  }
  return trimmed.replace(/^bearer\s+/i, '').trim();
}

export function buildAuthHeaders(
  authToken?: string | null,
  existingHeaders?: Record<string, string>,
): Record<string, string> | undefined {
  const headers: Record<string, string> = existingHeaders ? { ...existingHeaders } : {};
  const normalized = normalizeAuthToken(authToken);

  if (normalized) {
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === 'authorization') {
        delete headers[key];
      }
    }
    headers.Authorization = `Bearer ${normalized}`;
  }

  return Object.keys(headers).length > 0 ? headers : undefined;
}

export function sanitizePluginConfigForLogging<T extends Record<string, unknown>>(config?: T): Record<string, unknown> {
  if (!config) {
    return {};
  }

  const sanitized: Record<string, unknown> = { ...config };
  if ('authToken' in sanitized) {
    sanitized.hasAuthToken = Boolean(normalizeAuthToken(sanitized.authToken));
    delete sanitized.authToken;
  }

  if (sanitized.headers && typeof sanitized.headers === 'object' && !Array.isArray(sanitized.headers)) {
    const redactedHeaders: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(sanitized.headers as Record<string, unknown>)) {
      redactedHeaders[key] = key.toLowerCase() === 'authorization' ? '[REDACTED]' : value;
    }
    sanitized.headers = redactedHeaders;
  }

  return sanitized;
}
