import { createBrowserRouter } from 'react-router-dom';
import AppShell from '../layouts/AppShell.jsx';
import HomePage from '../pages/HomePage.jsx';
import ErrorPage from '../pages/ErrorPage.jsx';
import NotFoundPage from '../pages/NotFoundPage.jsx';
import LoginPage from '../pages/LoginPage.jsx';
import RegisterPage from '../pages/RegisterPage.jsx';
import AccountPage from '../pages/AccountPage.jsx';
import ForbiddenPage from '../pages/ForbiddenPage.jsx';
import { MatchesPage, PlayersPage, TeamsPage, TournamentsPage } from '../pages/public/ListPages.jsx';
import { PlayerPage, PointsTablePage, TeamPage, TournamentPage } from '../pages/public/DetailPages.jsx';
import MatchPage from '../pages/public/MatchPage.jsx';
import ProtectedRoute from './ProtectedRoute.jsx';
import SessionBootstrap from '../app/SessionBootstrap.jsx';

/** Loads one named page when it is first opened, so each role downloads only its own workspace. */
const page = (load, name, props) => ({
  lazy: async () => { const { [name]: Page } = await load(); return { element: <Page {...props} /> }; },
});
const layouts = () => import('../layouts/Workspaces.jsx');
const shared = () => import('../components/dashboard/shared.jsx');
const superAdmin = () => import('../pages/superAdmin/pages.jsx');
const admin = () => import('../pages/admin/pages.jsx');
const user = () => import('../pages/user/pages.jsx');
const analytics = () => import('../pages/public/AnalyticsPages.jsx');
const aiPages = () => import('../components/ai/ai.jsx');
const scoring = () => import('../pages/scoring/pages.jsx');
const workspace = (role, path, layout, children) => ({
  element: <ProtectedRoute roles={[role]} />, children: [{ path, ...page(layouts, layout), children: [...children, { path: '*', element: <NotFoundPage /> }] }],
});

/** Route roles are a UI hint only; the API enforces permissions. */
export const router = createBrowserRouter([
  {
    element: <SessionBootstrap><AppShell /></SessionBootstrap>,
    errorElement: <ErrorPage />,
    hydrateFallbackElement: <p role="status" className="session-loading">Loading...</p>,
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
      { path: '/statistics', ...page(analytics, 'StatisticsPage') },
      { path: '/compare-teams', ...page(analytics, 'CompareTeamsPage') },
      { path: '/ask-ai', ...page(aiPages, 'AskAi') },
      { path: '/login', element: <LoginPage /> },
      { path: '/register', element: <RegisterPage /> },
      { path: '/forbidden', element: <ForbiddenPage /> },
      { element: <ProtectedRoute />, children: [{ path: '/account', element: <AccountPage /> }] },
      workspace('SUPER_ADMIN', '/super-admin', 'SuperAdminLayout', [
        { index: true, ...page(superAdmin, 'Overview') },
        ...Object.entries({ admins: 'Admins', accounts: 'Accounts', roles: 'Roles', statistics: 'Statistics', tournaments: 'Tournaments', matches: 'Matches', operators: 'Operators', audit: 'Audit', health: 'Health', configuration: 'Configuration' }).map(([path, name]) => ({ path, ...page(superAdmin, name) })),
      ]),
      workspace('ADMIN', '/admin', 'AdminLayout', [
        { index: true, ...page(admin, 'Overview') },
        ...Object.entries({ tournaments: 'Tournaments', 'tournaments/:id': 'Tournament', teams: 'Teams', players: 'Players', venues: 'Venues', matches: 'Matches', 'matches/:id': 'MatchSetup', operators: 'Operators', live: 'Live', analytics: 'Analytics', insights: 'Insights' }).map(([path, name]) => ({ path, ...page(admin, name) })),
      ]),
      workspace('SCORING_OPERATOR', '/scoring', 'ScoringLayout', [
        { index: true, ...page(scoring, 'ScoringOverview') },
        { path: 'matches', ...page(() => import('../pages/scoring/AssignedMatchesPage.jsx'), 'default') },
        { path: 'upcoming', ...page(scoring, 'UpcomingAssigned') },
        { path: 'notifications', ...page(shared, 'NotificationsPage') },
        { path: 'matches/:matchId', ...page(() => import('../pages/scoring/ScoringPage.jsx'), 'default') },
      ]),
      workspace('USER', '/user', 'UserLayout', [
        { index: true, ...page(user, 'MyCricket') },
        ...['live', 'upcoming', 'completed'].map((group) => ({ path: group, ...page(user, 'MatchesBy', { group }) })),
        ...Object.entries({ favorites: 'Favorites', history: 'MatchHistory', statistics: 'UserStatistics', preferences: 'Preferences' }).map(([path, name]) => ({ path, ...page(user, name) })),
        { path: 'notifications', ...page(shared, 'NotificationsPage') },
        { path: 'profile', ...page(shared, 'ProfilePage') },
        { path: 'ask-ai', ...page(aiPages, 'AskAi') },
      ]),
      { path: '*', element: <NotFoundPage /> },
    ],
  },
]);
