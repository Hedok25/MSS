import { type ReactNode, useEffect } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useAuth } from '../store/auth';
import api from '../api/client';

/**
 * PrivateRoute — wraps any page that requires authentication.
 *
 *  - If no access token, redirect to /login.
 *  - If a token exists but no user profile yet, fetch /auth/me once.
 *  - Optional `roles` prop restricts access to given roles.
 */
export default function PrivateRoute({
  children,
  roles,
}: {
  children: ReactNode;
  roles?: string[];
}) {
  const { accessToken, user, setUser, logout } = useAuth();
  const location = useLocation();

  useEffect(() => {
    if (accessToken && !user) {
      api
        .get('/auth/me')
        .then((res) => setUser(res.data))
        .catch(() => logout());
    }
  }, [accessToken, user, setUser, logout]);

  if (!accessToken) {
    return <Navigate to="/login" state={{ from: location }} replace />;
  }
  if (roles && user && !roles.includes(user.role)) {
    return <Navigate to="/" replace />;
  }
  return <>{children}</>;
}
