# Krikbuzz Live - Match AI (Phase 11)

| File | Job |
|---|---|
| `src/ai/provider.js` | Groq and Gemini through LangChain: time limit, retries, fallback, usage log |
| `src/ai/evidence.js` | Official data as short facts, and the check that answers use only those figures |
| `src/ai/graph.js` | The LangGraph workflow and its read-only tools |
| `src/services/ai.service.js` | Saved conversations, daily limit, match insights |

Workflow: check access, sort the question, find the match or people, read match, tournament and statistics, answer, check every
figure, then respond. A rejected answer gets one more try. After that, or when no provider answers, the official figures are shown.

- **It cannot change cricket data.** Its tools only read what any visitor can open. It has no scoring, account or audit tools.
- **Every figure is checked.** An answer must name the facts it used, and each number must appear in them. The check covers digits, not
  words: it cannot catch a wrong name, a number written as a word, or a right figure described wrongly. The facts are shown with every answer.
- **Predictions are kept apart** and labelled as AI opinion.
- **Private:** questions are sent to the chosen AI provider with public cricket facts and up to four of the person's earlier questions. Names, emails and ids of
  accounts are never sent. Conversations are visible only to their owner, who can delete them.
- **Limits:** sign-in needed, 10 questions a minute and 60 a day for each person. An insight is reused until the score changes.
- **Settings:** `AI_PROVIDER`, `GROQ_API_KEY`, `GROQ_MODEL`, `GEMINI_API_KEY`, `GEMINI_MODEL`, `AI_TIMEOUT_MS`. Without a key, scoring and
  everything else work as normal and Match AI shows official figures.
