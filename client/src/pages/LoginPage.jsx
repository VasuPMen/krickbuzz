import { useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { authService } from '../services/authService.js';
import { ApiError } from '../services/apiClient.js';

export default function LoginPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState(null);
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(event) {
    event.preventDefault();
    if (submitting) return; // Prevent duplicate submissions.
    setSubmitting(true);
    setError(null);
    try {
      const user = await authService.login({ email, password });
      const home = user.role === 'SCORING_OPERATOR' ? '/scoring' : '/account';
      navigate(location.state?.from ?? home, { replace: true });
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Sign-in failed. Please try again.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section className="auth-page">
      <h1>Sign in</h1>
      {location.state?.notice && <p role="status">{location.state.notice}</p>}
      <form onSubmit={handleSubmit} noValidate>
        <label>
          Email
          <input type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
        </label>
        <label>
          Password
          <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
        </label>
        {error && <p role="alert" className="form-error">{error}</p>}
        <button type="submit" disabled={submitting}>{submitting ? 'Signing in...' : 'Sign in'}</button>
      </form>
      <p>New to Krikbuzz? <Link to="/register">Create an account</Link></p>
    </section>
  );
}
