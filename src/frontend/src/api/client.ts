/**
 * Axios HTTP client with JWT interceptor + automatic refresh on 401.
 *
 *  - Every request gets `Authorization: Bearer <access_token>` when present.
 *  - On a 401, the interceptor tries one refresh; on success the original
 *    request is replayed, on failure the auth store is cleared and the user
 *    is bounced to /login.
 */
import axios, { type AxiosInstance, type InternalAxiosRequestConfig } from 'axios';
import { useAuth } from '../store/auth.js';

const api: AxiosInstance = axios.create({
  baseURL: '/api/v1',
  timeout: 20_000,
});

api.interceptors.request.use((config: InternalAxiosRequestConfig) => {
  const token = useAuth.getState().accessToken;
  if (token) {
    config.headers = config.headers ?? {};
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

let refreshing: Promise<string | null> | null = null;

async function doRefresh(): Promise<string | null> {
  const { refreshToken, setTokens, logout } = useAuth.getState();
  if (!refreshToken) return null;
  try {
    const res = await axios.post('/api/v1/auth/refresh', { refresh_token: refreshToken });
    setTokens(res.data.access_token, res.data.refresh_token);
    return res.data.access_token as string;
  } catch {
    logout();
    return null;
  }
}

api.interceptors.response.use(
  (response) => response,
  async (error) => {
    const original = error.config as (InternalAxiosRequestConfig & { _retry?: boolean }) | undefined;
    if (error.response?.status === 401 && original && !original._retry) {
      original._retry = true;
      refreshing = refreshing ?? doRefresh();
      const newToken = await refreshing;
      refreshing = null;
      if (newToken) {
        original.headers = original.headers ?? {};
        original.headers.Authorization = `Bearer ${newToken}`;
        return api(original);
      }
      // Refresh failed — let the caller see the 401; the router will redirect.
    }
    return Promise.reject(error);
  },
);

export default api;
