import { useCallback, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { scoringService } from '../services/scoringService.js';

const matchKey = (matchId) => ['scoring', 'match', matchId];

export const useAssignedMatches = () => useQuery({
  queryKey: ['scoring', 'matches'], queryFn: ({ signal }) => scoringService.matches(signal), refetchOnWindowFocus: true, staleTime: 0,
});

export const useScoringMatch = (matchId) => useQuery({
  queryKey: matchKey(matchId), queryFn: ({ signal }) => scoringService.match(matchId, signal), refetchOnWindowFocus: true, staleTime: 0,
});

export const useInningsHistory = (matchId, inningsId, version) => useQuery({
  queryKey: [...matchKey(matchId), 'history', inningsId, version],
  queryFn: ({ signal }) => scoringService.history(matchId, inningsId, signal),
  placeholderData: (previous) => previous,
});

/** No answer, or a server fault: the command may or may not have been saved. */
const isUnconfirmed = (error) => !error.status || error.status >= 500;

/**
 * Sends scoring commands one at a time.
 *
 * `busy` stays true until the new score has been loaded, so a second tap cannot send another ball. A command whose outcome
 * is unknown is kept in `unconfirmed` and can only be sent again exactly as it was. It carries the same idempotency key, so
 * the server never scores it twice.
 */
export function useScoringCommand(matchId) {
  const queryClient = useQueryClient();
  const sending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [unconfirmed, setUnconfirmed] = useState(null);

  const send = useCallback(async (command) => {
    if (sending.current) return false;
    sending.current = true;
    setBusy(true);
    setError(null);
    let saved = false;
    try {
      await scoringService.send(command);
      saved = true;
      setUnconfirmed(null);
    } catch (caught) {
      const keep = isUnconfirmed(caught) || caught.code === 'MATCH_BUSY' || caught.code === 'OPERATOR_BUSY';
      setUnconfirmed(keep ? command : null);
      setError(caught);
    }
    try {
      await queryClient.invalidateQueries({ queryKey: ['scoring'] });
    } finally {
      sending.current = false;
      setBusy(false);
    }
    return saved;
  }, [queryClient]);

  return { send, busy, error, unconfirmed, dismissError: () => setError(null), resend: () => send(unconfirmed), matchId };
}
