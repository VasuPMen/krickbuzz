import { useNavigate } from 'react-router-dom';
import { authService } from '../services/authService.js';
import { useAuthStore } from '../stores/authStore.js';

/** Signed-in account page. Role-specific dashboards arrive in Phase 10. */
export default function AccountPage() {
  const user = useAuthStore((state) => state.user);
  const navigate = useNavigate();

  async function handleLogout() {
    await authService.logout();
    navigate('/login', { replace: true });
  }

  return (
    <section>
      <h1>Your account</h1>
      <dl className="account-details">
        <dt>Name</dt>
        <dd>{user.displayName}</dd>
        <dt>Email</dt>
        <dd>{user.email}</dd>
        <dt>Role</dt>
        <dd>{user.role}</dd>
      </dl>
      <button type="button" onClick={handleLogout}>Sign out</button>
    </section>
  );
}
