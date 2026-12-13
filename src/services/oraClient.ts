import axios from 'axios';
import { logger } from '../utils/logger';

const getOraBaseUrl = (): string =>
  (process.env.ORANGE_CREATOR_API_URL || '').trim().replace(/\/+$/, '');

const getOraHeaders = (): Record<string, string> => {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const secret =
    process.env.ORANGE_CREATOR_INTERNAL_SECRET?.trim() ||
    process.env.ORANGEFLOW_INTERNAL_SECRET?.trim();
  if (secret) headers['x-service-secret'] = secret;
  const apiKey = process.env.ORANGE_CREATOR_API_KEY?.trim();
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  return headers;
};

export interface OraResponse<T = any> {
  ok: boolean;
  fallback?: boolean;
  data?: T;
  error?: string;
}

export async function callOraApi<T = any>(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  payload?: unknown
): Promise<OraResponse<T>> {
  const baseUrl = getOraBaseUrl();
  if (!baseUrl) {
    return { ok: false, fallback: true, error: 'ORANGE_CREATOR_API_URL is not configured.' };
  }

  try {
    const res = await axios({
      method,
      url: `${baseUrl}${path.startsWith('/') ? path : `/${path}`}`,
      headers: getOraHeaders(),
      ...(payload !== undefined ? { data: payload } : {}),
      timeout: 8000,
    });
    return { ok: true, data: res.data?.data ?? res.data };
  } catch (err: any) {
    const message = err?.response?.data?.message || err?.message || 'Ora API request failed';
    logger.warn(`Ora API ${method} ${path} fallback: ${message}`);
    return { ok: false, fallback: true, error: message };
  }
}

export function isOraConfigured(): boolean {
  return Boolean(getOraBaseUrl());
}
