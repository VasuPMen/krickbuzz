import { useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { apiRequest } from '../../services/apiClient.js';
import { errorText, useAction, useApi, withParams } from '../../hooks/useApi.js';
import { useAuthStore } from '../../stores/authStore.js';
import { Async, Outcome, Pages, useFilters } from '../dashboard/ui.jsx';
import styles from '../dashboard/dashboard.module.css';
import ai from './ai.module.css';

const PATHS = { match: 'matches', team: 'teams', player: 'players', tournament: 'tournaments' };

/** An AI answer. Official figures, AI wording and predictions are always labelled apart. */
export function Answer({ result }) {
  return (
    <div className={ai.answer}>
      <p>{result.answer}</p>
      {result.prediction && <p className={ai.prediction}><strong>AI prediction, not a fact:</strong> {result.prediction}</p>}
      {result.facts.length > 0 && <details open={result.fallback}><summary>Official figures used</summary><ul>{result.facts.map((fact) => <li key={fact}>{fact}</li>)}</ul></details>}
      {result.sources.length > 0 && <p className={styles.meta}>From: {result.sources.map((s, i) => <span key={`${s.type}${s.id}`}>{i > 0 && ', '}<Link to={`/${PATHS[s.type]}/${s.id}`}>{s.name}</Link></span>)}</p>}
    </div>
  );
}

/** Sends one AI request at a time and says what went wrong. */
function useAi() {
  const [state, setState] = useState({ busy: false, error: null });
  async function send(path, body) {
    setState({ busy: true, error: null });
    try {
      const result = await apiRequest(`/ai${path}`, { method: 'POST', body, auth: true });
      setState({ busy: false, error: null });
      return result;
    } catch (error) {
      setState({ busy: false, error: errorText(error) });
      return null;
    }
  }
  return { ...state, send };
}
const Progress = ({ busy, error }) => (busy ? <p role="status">Reading the official figures...</p> : error && <p role="alert" className={styles.warning}>{error}</p>);

function SignInFirst() {
  const { pathname } = useLocation();
  return <p><Link to="/login" state={{ from: pathname }}>Sign in</Link> or <Link to="/register">create an account</Link> to use Match AI.</p>;
}

const EXAMPLES = ['What is happening in the live match?', 'Who is the top scorer?', 'Compare the two teams'];
function Chat({ matchId, conversationId, earlier = [], onStarted }) {
  const [turns, setTurns] = useState([]);
  const [current, setCurrent] = useState(conversationId);
  const [question, setQuestion] = useState('');
  const { busy, error, send } = useAi();
  async function ask(text) {
    const result = await send('/ask', { question: text, ...(matchId ? { matchId } : {}), ...(current ? { conversationId: current } : {}) });
    if (!result) return;
    setTurns((t) => [...t, { question: text, result }]);
    setQuestion('');
    if (!current) { setCurrent(result.conversationId); onStarted?.(); }
  }
  return (
    <div>
      <div aria-live="polite">
        {earlier.map((m) => (m.role === 'USER' ? <p key={m.id} className={ai.question}>{m.question}</p> : <Answer key={m.id} result={m} />))}
        {turns.map((t, i) => <div key={`${i}${t.question}`}><p className={ai.question}>{t.question}</p><Answer result={t.result} /></div>)}
      </div>
      {earlier.length + turns.length === 0 && <div className={styles.filters}>{EXAMPLES.map((e) => <button key={e} type="button" disabled={busy} onClick={() => ask(e)}>{e}</button>)}</div>}
      <form className={styles.filters} onSubmit={(e) => { e.preventDefault(); ask(question.trim()); }}>
        <input className={ai.input} aria-label="Your question" placeholder="Ask about a match, team, player or tournament" value={question} minLength={3} maxLength={500} required onChange={(e) => setQuestion(e.target.value)} />
        <button type="submit" className={styles.primary} disabled={busy || question.trim().length < 3}>Ask</button>
      </form>
      <Progress busy={busy} error={error} />
      <p className={styles.meta}>Match AI can make mistakes. Open "Official figures used" to check an answer.</p>
    </div>
  );
}

/** The full Ask AI page, with this person's earlier conversations. */
export function AskAi() {
  const signedIn = useAuthStore((s) => s.status === 'authenticated');
  return <section className={styles.scope}><h1>Ask Match AI</h1><p>Answers come only from the official data on Krikbuzz Live.</p>{signedIn ? <Conversations /> : <SignInFirst />}</section>;
}
function Conversations() {
  const [open, setOpen] = useState(null);
  const [fresh, setFresh] = useState(0);
  const [filters, set] = useFilters([]);
  const path = withParams('/ai/conversations', { page: filters.page, pageSize: 15 });
  const list = useApi(path);
  const chosen = useApi(`/ai/conversations/${open}`, { enabled: Boolean(open) });
  const queryClient = useQueryClient();
  const action = useAction();
  const start = () => { setOpen(null); setFresh((n) => n + 1); };
  return (
    <>
      {open
        ? <Async query={chosen}>{(c) => (c.id === open ? <Chat key={`${open}:${c.messages.length}`} conversationId={open} earlier={c.messages} /> : null)}</Async>
        : <Chat key={fresh} onStarted={() => queryClient.invalidateQueries({ queryKey: ['api', path] })} />}
      <h2>Your conversations</h2>
      <Outcome action={action} />
      <Async query={list}>
        {({ items, ...paging }) => (paging.total === 0 ? <p className={styles.empty}>Your questions will be kept here. Only you can see them.</p> : (
          <>
            <button type="button" onClick={start}>New conversation</button>
            <ul className={styles.list}>{items.map((c) => <li key={c.id}><button type="button" aria-pressed={open === c.id} onClick={() => setOpen(c.id)}>{c.title}</button><button type="button" disabled={action.busy} aria-label={`Delete ${c.title}`} onClick={async () => { if (await action.run('DELETE', `/ai/conversations/${c.id}`, undefined, 'Conversation deleted.') && open === c.id) start(); }}>Delete</button></li>)}</ul>
            <Pages data={paging} set={set} />
          </>
        ))}
      </Async>
    </>
  );
}

const KINDS = [['SUMMARY', 'Summary'], ['MOMENTUM', 'Momentum'], ['BATTING', 'Batting'], ['BOWLING', 'Bowling'], ['COMPARISON', 'Compare teams'], ['PLAYER_FORM', 'Player form'], ['PREDICTION', 'Prediction']];
export function MatchInsights({ matchId, version }) {
  const [shown, setShown] = useState(null);
  const { busy, error, send } = useAi();
  const show = async (kind) => { const result = await send(`/matches/${matchId}/insights`, { kind }); if (result) setShown(result); };
  return (
    <div>
      <div className={styles.filters}>{KINDS.map(([kind, text]) => <button key={kind} type="button" aria-pressed={shown?.kind === kind} disabled={busy} onClick={() => show(kind)}>{text}</button>)}</div>
      <Progress busy={busy} error={error} />
      {shown && !busy && <><Answer result={shown} />{version > shown.matchVersion && <p className={styles.meta}>The score has changed since. Choose again for a new answer.</p>}</>}
    </div>
  );
}

/** Insights and questions about one match, for its page. */
export function MatchAi({ matchId, version }) {
  const signedIn = useAuthStore((s) => s.status === 'authenticated');
  if (!signedIn) return <SignInFirst />;
  return <div className={styles.scope}><h3>Insights</h3><MatchInsights matchId={matchId} version={version} /><h3>Ask about this match</h3><Chat matchId={matchId} /></div>;
}
