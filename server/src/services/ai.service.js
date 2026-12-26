import { AppError } from '../utils/AppError.js';
import { withReadRetry } from '../repositories/connectionRetry.js';

/** Fixed tasks for one match. The words come from here, never from the person asking. */
export const INSIGHTS = Object.freeze({
  SUMMARY: 'Summarize this match so far in three or four sentences.',
  MOMENTUM: 'Explain which side has the momentum, comparing the most recent overs with the innings as a whole.',
  BATTING: 'Explain which batters stood out and how.',
  BOWLING: 'Explain which bowlers stood out and how.',
  COMPARISON: 'Compare how the two teams have done in this match.',
  PLAYER_FORM: 'Explain which players are in form in this match.',
  PREDICTION: 'State the current position, then give a prediction of how this match may end and why.',
});
const HISTORY = 4;
const KEEP_INSIGHTS = 200;
const TOTAL_MS = 35_000;

/**
 * Ask Match AI and match insights. It reads public cricket data and writes only to this person's own AI conversations. It is
 * never given the scoring service or the audit log. `runGraph` is the question workflow.
 */
export function createAiService({ prisma, data, runGraph, logger, now = () => new Date(), dailyLimit = 60 }) {
  const db = withReadRetry(prisma);
  const insights = new Map(); // match, version and kind -> result, oldest first
  const run = (input) => runGraph({ ...input, signal: AbortSignal.timeout(TOTAL_MS) });
  const visible = ({ answer, prediction, facts, fallback, sources }) => ({ answer, prediction, facts, fallback, sources });

  async function ownConversation(actor, id) {
    const row = await db.aIConversation.findFirst({ where: { id, userId: actor.id } });
    if (!row) throw new AppError(404, 'CONVERSATION_NOT_FOUND', 'Conversation not found');
    return row;
  }

  return {
    async ask({ actor, input: { question, matchId = null, conversationId } }) {
      const since = new Date(now().getTime() - 86_400_000);
      const asked = await db.aIMessage.count({ where: { role: 'USER', createdAt: { gt: since }, conversation: { userId: actor.id } } });
      if (asked >= dailyLimit) throw new AppError(429, 'AI_DAILY_LIMIT', 'You have reached today\'s limit for questions. Please try again tomorrow.');
      if (conversationId) await ownConversation(actor, conversationId);
      if (matchId) await data.getMatch({ id: matchId }); // An unknown match is a 404 before any model is asked.
      const earlier = conversationId ? await db.aIMessage.findMany({ where: { conversationId, role: 'USER' }, orderBy: { createdAt: 'desc' }, take: HISTORY }) : [];

      const state = await run({ question, matchId, actor: { id: actor.id, role: actor.role }, history: earlier.reverse().map((m) => m.content.slice(0, 300)) });
      const result = visible({ ...state.result, sources: state.sources });
      const messages = { create: [
        { role: 'USER', content: question, createdAt: now() },
        { role: 'ASSISTANT', content: JSON.stringify(result), provider: state.result.provider ?? null, createdAt: new Date(now().getTime() + 1) },
      ] };
      const conversation = conversationId
        ? await prisma.aIConversation.update({ where: { id: conversationId }, data: { messages } })
        : await prisma.aIConversation.create({ data: { userId: actor.id, title: question.slice(0, 80), messages } });
      return { conversationId: conversation.id, ...result };
    },

    async insight({ actor, matchId, kind }) {
      const match = await data.getMatch({ id: matchId });
      if (match.innings.length === 0) throw new AppError(409, 'MATCH_NOT_STARTED', 'Insights are available once play has started');
      const key = `${matchId}:${match.version}:${kind}`;
      if (insights.has(key)) return insights.get(key);
      const state = await run({ question: INSIGHTS[kind], task: INSIGHTS[kind], matchId, actor: { id: actor.id, role: actor.role }, history: [] });
      const result = { kind, matchVersion: match.version, ...visible({ ...state.result, sources: state.sources }) };
      // An answer is kept for this exact score, so many viewers cost one question. Failures are not kept.
      if (!result.fallback) insights.set(key, result);
      if (insights.size > KEEP_INSIGHTS) insights.delete(insights.keys().next().value);
      return result;
    },

    async conversations({ actor, query: { page, pageSize } }) {
      const where = { userId: actor.id };
      const [items, total] = await Promise.all([
        db.aIConversation.findMany({ where, orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }], skip: (page - 1) * pageSize, take: pageSize, select: { id: true, title: true, updatedAt: true } }),
        db.aIConversation.count({ where }),
      ]);
      return { items, page, pageSize, total, totalPages: Math.ceil(total / pageSize) };
    },
    async conversation({ actor, id }) {
      const { title } = await ownConversation(actor, id);
      const rows = await db.aIMessage.findMany({ where: { conversationId: id }, orderBy: { createdAt: 'asc' }, take: 200 });
      return { id, title, messages: rows.map((m) => ({ id: m.id, role: m.role, ...(m.role === 'USER' ? { question: m.content } : JSON.parse(m.content)) })) };
    },
    async removeConversation({ actor, id }) {
      const { count } = await prisma.aIConversation.deleteMany({ where: { id, userId: actor.id } });
      if (count === 0) throw new AppError(404, 'CONVERSATION_NOT_FOUND', 'Conversation not found');
      logger?.info({ scope: 'ai' }, 'conversation deleted by its owner');
      return { removed: count };
    },
  };
}
