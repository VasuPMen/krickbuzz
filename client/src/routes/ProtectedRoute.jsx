import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { useAuthStore } from '../stores/authStore.js';

/**
 * Route guard. This is a UI convenience only: the backend enforces every permission.
 * `roles` limits which signed-in roles may see the children.
 */
export default function ProtectedRoute({ roles }) {
  const { status, user } = useAuthStore();
  const location = useLocation();

  if (status !== 'authenticated') {
    return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  }
  if (roles && !roles.includes(user.role)) {
    return <Navigate to="/forbidden" replace />;
  }
  return <Outlet />;
}
