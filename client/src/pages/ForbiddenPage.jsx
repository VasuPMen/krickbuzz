import { Link } from 'react-router-dom';

export default function ForbiddenPage() {
  return (
    <section>
      <h1>Access denied</h1>
      <p>Your account does not have permission to view this page.</p>
      <Link to="/">Back to home</Link>
    </section>
  );
}
