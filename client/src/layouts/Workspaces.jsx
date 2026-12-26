import { NavLink, Outlet } from 'react-router-dom';
import { useApi } from '../hooks/useApi.js';
import styles from '../components/dashboard/dashboard.module.css';

const Nav = ({ label, links }) => <nav aria-label={label}>{links.map(([to, text]) => <NavLink key={to} to={to} end={to.split('/').length === 2}>{text}</NavLink>)}</nav>;
/** The unread count comes from the server and is refreshed every minute. */
function useNotificationsLink(to) {
  const unread = useApi('/me/notifications?unread=true&pageSize=1', { every: 60_000 }).data?.unread ?? 0;
  return [to, unread > 0 ? `Notifications (${unread})` : 'Notifications'];
}

/** Control room: a fixed side menu for monitoring the whole platform. */
export function SuperAdminLayout() {
  const links = [['/super-admin', 'Overview'], ['/super-admin/admins', 'Admins'], ['/super-admin/accounts', 'Accounts'], ['/super-admin/roles', 'Roles'], ['/super-admin/statistics', 'Statistics'], ['/super-admin/tournaments', 'Tournaments'], ['/super-admin/matches', 'Matches'], ['/super-admin/operators', 'Operators'], ['/super-admin/audit', 'Audit logs'], ['/super-admin/health', 'System health'], ['/super-admin/configuration', 'Configuration']];
  return <div className={`${styles.scope} ${styles.sidebar}`}><Nav label="Super Admin" links={links} /><div><Outlet /></div></div>;
}
/** Tournament desk: tabs in the order a tournament is set up. */
export function AdminLayout() {
  const links = [['/admin', 'Overview'], ['/admin/tournaments', 'Tournaments and squads'], ['/admin/teams', 'Teams'], ['/admin/players', 'Players'], ['/admin/venues', 'Venues'], ['/admin/matches', 'Fixtures'], ['/admin/operators', 'Operators'], ['/admin/live', 'Live'], ['/admin/analytics', 'Analytics'], ['/admin/insights', 'AI insights']];
  return <div className={`${styles.scope} ${styles.tabs}`}><Nav label="Admin" links={links} /><Outlet /></div>;
}
/** Scoring box: a slim bar, so the scoring controls keep the space. */
export function ScoringLayout() {
  const links = [['/scoring', 'Overview'], ['/scoring/matches', 'Assigned matches'], ['/scoring/upcoming', 'Upcoming'], useNotificationsLink('/scoring/notifications')];
  return <><div className={`${styles.scope} ${styles.bar}`}><Nav label="Scoring" links={links} /></div><Outlet /></>;
}
/** Follower's home. */
export function UserLayout() {
  const links = [['/user', 'My cricket'], ['/user/live', 'Live'], ['/user/upcoming', 'Upcoming'], ['/user/completed', 'Results'], ['/user/favorites', 'Favorites'], useNotificationsLink('/user/notifications'), ['/user/history', 'Match history'], ['/user/statistics', 'Statistics'], ['/user/ask-ai', 'Ask AI'], ['/user/profile', 'Profile'], ['/user/preferences', 'Preferences']];
  return <div className={`${styles.scope} ${styles.home}`}><Nav label="My Krikbuzz" links={links} /><Outlet /></div>;
}
