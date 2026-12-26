import { useAction, useApi } from '../../hooks/useApi.js';
import { useAuthStore } from '../../stores/authStore.js';

/** Follows or unfollows a team, player or tournament. Only cricket followers have favorites, so others see nothing. */
export default function FollowButton({ type, id, name }) {
  const isUser = useAuthStore((s) => s.user?.role === 'USER');
  const favorites = useApi('/user/favorites', { enabled: isUser });
  const action = useAction();
  if (!isUser || !favorites.data) return null;
  const mine = favorites.data.items.find((f) => f.targetType === type && f.target.id === id);
  const change = () => (mine
    ? action.run('DELETE', `/user/favorites/${mine.id}`, undefined, `You no longer follow ${name}.`)
    : action.run('POST', '/user/favorites', { targetType: type, targetId: id }, `You now follow ${name}.`));
  return (
    <p>
      <button type="button" disabled={action.busy} onClick={change}>{mine ? `Stop following ${name}` : `Follow ${name}`}</button>
      {action.error ? <span role="alert"> {action.error}</span> : <span role="status"> {action.done}</span>}
    </p>
  );
}
