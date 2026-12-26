import { createBrowserRouter } from 'react-router-dom';
import AppShell from '../layouts/AppShell.jsx';
import HomePage from '../pages/HomePage.jsx';
import NotFoundPage from '../pages/NotFoundPage.jsx';
import LoginPage from '../pages/LoginPage.jsx';
import RegisterPage from '../pages/RegisterPage.jsx';
import AccountPage from '../pages/AccountPage.jsx';
import ForbiddenPage from '../pages/ForbiddenPage.jsx';
import { MatchesPage, PlayersPage, TeamsPage, TournamentsPage } from '../pages/public/ListPages.jsx';
import { AskAiPage, PlayerPage, PointsTablePage, TeamPage, TournamentPage } from '../pages/public/DetailPages.jsx';
import MatchPage from '../pages/public/MatchPage.jsx';
import AssignedMatchesPage from '../pages/scoring/AssignedMatchesPage.jsx';
import ScoringPage from '../pages/scoring/ScoringPage.jsx';
import ProtectedRoute from './ProtectedRoute.jsx';
import SessionBootstrap from '../app/SessionBootstrap.jsx';

/**
 * The other role dashboards arrive in Phase 10.
 * Route roles are a UI hint only; the API enforces permissions.
 */
export const router = createBrowserRouter([
  {
    element: <SessionBootstrap><AppShell /></SessionBootstrap>,
    children: [
      { path: '/', element: <HomePage /> },
      { path: '/matches', element: <MatchesPage key="all" /> },
      ...['live', 'upcoming', 'completed'].map((group) => ({ path: `/matches/${group}`, element: <MatchesPage key={group} group={group} /> })),
      { path: '/matches/:matchId', element: <MatchPage /> },
      { path: '/tournaments', element: <TournamentsPage /> },
      { path: '/tournaments/:tournamentId', element: <TournamentPage /> },
      { path: '/points-table/:tournamentId', element: <PointsTablePage /> },
      { path: '/teams', element: <TeamsPage /> },
      { path: '/teams/:teamId', element: <TeamPage /> },
      { path: '/players', element: <PlayersPage /> },
      { path: '/players/:playerId', element: <PlayerPage /> },
      { path: '/ask-ai', element: <AskAiPage /> },
      { path: '/login', element: <LoginPage /> },
      { path: '/register', element: <RegisterPage /> },
      { path: '/forbidden', element: <ForbiddenPage /> },
      {
        element: <ProtectedRoute />,
        children: [{ path: '/account', element: <AccountPage /> }],
      },
      {
        element: <ProtectedRoute roles={['SCORING_OPERATOR']} />,
        children: [
          { path: '/scoring', element: <AssignedMatchesPage /> },
          { path: '/scoring/matches/:matchId', element: <ScoringPage /> },
        ],
      },
      { path: '*', element: <NotFoundPage /> },
    ],
  },
]);
