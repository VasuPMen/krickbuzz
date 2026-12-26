import { useRouteError } from 'react-router-dom';

/** Shown when a page crashes or its file cannot be loaded, for example right after a new version was released. */
export default function ErrorPage() {
  console.error('page failed', useRouteError());
  return (
    <main role="alert" className="app-main">
      <h1>Something went wrong</h1>
      <p>This page could not be shown. Your saved scores and settings are not affected.</p>
      <p><button type="button" onClick={() => window.location.reload()}>Reload the page</button> <a href="/">Go to the home page</a></p>
    </main>
  );
}
