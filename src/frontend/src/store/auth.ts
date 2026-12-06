/**
 * Auth store (Zustand) — keeps the access/refresh tokens and the current user
 * profile. Persists tokens to localStorage so a page refresh keeps you logged
 * in; the access token is short-lived and refreshed by the axios interceptor.
 */
import { create } from 'zustand';

export interface UserProfile {
  id: string;
  email: string;
  role: 'OWNER' | 'ADMIN' | 'MANAGER' | 'DIRECTOR' | 'ANALYST' | 'WAREHOUSE' | 'GUEST';
  permissions: Record<string, boolean>;
  shopAccess: string[] | null;
}

interface AuthState {
  accessToken: string | null;
  refreshToken: string | null;
  user: UserProfile | null;
  loading: boolean;
  setTokens: (access: string, refresh: string) => void;
  setUser: (user: UserProfile) => void;
  setLoading: (loading: boolean) => void;
  logout: () => void;
  isAuthenticated: () => boolean;
}

const ACCESS_KEY = 'mp_access_token';
const REFRESH_KEY = 'mp_refresh_token';

function load(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function save(key: string, value: string | null): void {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch {
    /* ignore */
  }
}

export const useAuth = create<AuthState>((set, get) => ({
  accessToken: load(ACCESS_KEY),
  refreshToken: load(REFRESH_KEY),
  user: null,
  loading: false,
  setTokens: (access, refresh) => {
    save(ACCESS_KEY, access);
    save(REFRESH_KEY, refresh);
    set({ accessToken: access, refreshToken: refresh });
  },
  setUser: (user) => set({ user }),
  setLoading: (loading) => set({ loading }),
  logout: () => {
    save(ACCESS_KEY, null);
    save(REFRESH_KEY, null);
    set({ accessToken: null, refreshToken: null, user: null });
  },
  isAuthenticated: () => !!get().accessToken,
}));
