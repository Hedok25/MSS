import { lazy, Suspense } from 'react';
import { Routes, Route, Navigate } from 'react-router-dom';
import Layout from './components/Layout';
import PrivateRoute from './components/PrivateRoute';

// Route-level code splitting: each page is its own chunk, so the initial
// download only contains the login/dashboard entry. recharts/d3 land in the
// shared "charts" chunk (see vite.config.ts manualChunks) and load on demand
// when the user opens Dashboard or Reports.
const LoginPage = lazy(() => import('./pages/LoginPage'));
const DashboardPage = lazy(() => import('./pages/DashboardPage'));
const DataTablePage = lazy(() => import('./pages/DataTablePage'));
const UsersPage = lazy(() => import('./pages/UsersPage'));
const TokensPage = lazy(() => import('./pages/TokensPage'));
const SettingsPage = lazy(() => import('./pages/SettingsPage'));
const ReportsPage = lazy(() => import('./pages/ReportsPage'));

function PageFallback() {
  return (
    <div
      style={{
        display: 'flex',
        justifyContent: 'center',
        alignItems: 'center',
        height: '100vh',
        color: '#888',
        fontSize: 16,
      }}
    >
      Загрузка…
    </div>
  );
}

export default function AppRoutes() {
  return (
    <Suspense fallback={<PageFallback />}>
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route
          element={
            <PrivateRoute>
              <Layout />
            </PrivateRoute>
          }
        >
          <Route path="/" element={<DashboardPage />} />
          <Route path="/data" element={<DataTablePage />} />
          <Route path="/reports" element={<ReportsPage />} />
          <Route
            path="/users"
            element={
              <PrivateRoute roles={['OWNER']}>
                <UsersPage />
              </PrivateRoute>
            }
          />
          <Route
            path="/tokens"
            element={
              <PrivateRoute roles={['OWNER', 'ADMIN', 'DIRECTOR']}>
                <TokensPage />
              </PrivateRoute>
            }
          />
          <Route
            path="/settings"
            element={
              <PrivateRoute roles={['OWNER']}>
                <SettingsPage />
              </PrivateRoute>
            }
          />
        </Route>
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </Suspense>
  );
}
