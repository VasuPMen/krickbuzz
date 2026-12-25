import { createBrowserRouter } from 'react-router-dom';
import AppShell from '../layouts/AppShell.jsx';
import HomePage from '../pages/HomePage.jsx';
import NotFoundPage from '../pages/NotFoundPage.jsx';

/** Phase 1 routes. Public cricket routes are added in Phase 9. */
export const router = createBrowserRouter([
  {
    element: <AppShell />,
    children: [
      { path: '/', element: <HomePage /> },
      { path: '*', element: <NotFoundPage /> },
    ],
  },
]);
