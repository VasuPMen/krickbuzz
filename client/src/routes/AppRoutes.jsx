import { createBrowserRouter } from 'react-router-dom';
import AppShell from '../layouts/AppShell.jsx';
import HomePage from '../pages/HomePage.jsx';
import NotFoundPage from '../pages/NotFoundPage.jsx';
import LoginPage from '../pages/LoginPage.jsx';
import RegisterPage from '../pages/RegisterPage.jsx';
import AccountPage from '../pages/AccountPage.jsx';
import ForbiddenPage from '../pages/ForbiddenPage.jsx';
import ProtectedRoute from './ProtectedRoute.jsx';
import SessionBootstrap from '../app/SessionBootstrap.jsx';

/**
 * Phase 3 routes. Public cricket routes arrive in Phase 9, and role dashboards in Phase 10.
 * Route roles are a UI hint only; the API enforces permissions.
 */
export const router = createBrowserRouter([
  {
    element: <SessionBootstrap><AppShell /></SessionBootstrap>,
    children: [
      { path: '/', element: <HomePage /> },
      { path: '/login', element: <LoginPage /> },
      { path: '/register', element: <RegisterPage /> },
      { path: '/forbidden', element: <ForbiddenPage /> },
      {
        element: <ProtectedRoute />,
        children: [{ path: '/account', element: <AccountPage /> }],
      },
      { path: '*', element: <NotFoundPage /> },
    ],
  },
]);
