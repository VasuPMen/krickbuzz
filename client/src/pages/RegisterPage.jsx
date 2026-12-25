import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { authService } from '../services/authService.js';
import { ApiError } from '../services/apiClient.js';

export default function RegisterPage() {
  const navigate = useNavigate();
  const [form, setForm] = useState({ displayName: '', email: '', password: '' });
  const [error, setError] = useState(null);
  const [submitting, setSubmitting] = useState(false);

  const update = (field) => (event) => setForm((prev) => ({ ...prev, [field]: event.target.value }));

  async function handleSubmit(event) {
    event.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      // The same response is returned for new and existing emails, so the page never claims that
      // an account was created. The user continues to sign-in with a neutral notice.
      await authService.register(form);
      navigate('/login', { replace: true, state: { notice: 'Registration received. Sign in to continue.' } });
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 422 && caught.details) {
        setError(caught.details.map((d) => `${d.path}: ${d.message}`).join('; '));
      } else {
        setError(caught instanceof ApiError ? caught.message : 'Registration failed. Please try again.');
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section className="auth-page">
      <h1>Create account</h1>
      <form onSubmit={handleSubmit} noValidate>
        <label>
          Display name
          <input value={form.displayName} onChange={update('displayName')} minLength={2} maxLength={60} required />
        </label>
        <label>
          Email
          <input type="email" autoComplete="email" value={form.email} onChange={update('email')} required />
        </label>
        <label>
          Password (at least 12 characters)
          <input type="password" autoComplete="new-password" value={form.password} onChange={update('password')} minLength={12} required />
        </label>
        {error && <p role="alert" className="form-error">{error}</p>}
        <button type="submit" disabled={submitting}>{submitting ? 'Creating...' : 'Create account'}</button>
      </form>
      <p>Already have an account? <Link to="/login">Sign in</Link></p>
    </section>
  );
}
