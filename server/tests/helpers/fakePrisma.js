import crypto from 'node:crypto';

// In-memory stand-in for the Prisma calls the auth code uses. It is NOT a database:
// - Unique constraints are enforced on the fields listed per table.
// - $transaction rolls back every table on error (snapshot and restore). It does not isolate
//   concurrent transactions. Real isolation is verified only by the database tests.
// - injectFailure('model.op') makes the next matching call throw, for failure-injection tests.
// - $queryRaw emulates krikbuzz_rotate_refresh_token. The emulation is fully synchronous, so no
//   other request can observe a half-finished rotation, which matches the atomic SQL function.

function matches(row, where = {}) {
  return Object.entries(where).every(([key, expected]) => {
    if (key === 'OR') return expected.some((clause) => matches(row, clause));
    const actual = row[key];
    if (expected && typeof expected === 'object' && !(expected instanceof Date)) {
      if ('in' in expected) return expected.in.includes(actual);
      if ('gt' in expected) return actual > expected.gt;
      if ('not' in expected) return expected.not === null ? actual !== null && actual !== undefined : actual !== expected.not;
      return false;
    }
    if (expected === null) return actual === null || actual === undefined;
    return actual === expected;
  });
}

// Defaults mirror prisma/schema.prisma for each table; other tables get no implicit status.
const SCHEMA_DEFAULTS = {
  user: { status: 'ACTIVE' },
  refreshToken: { revokedAt: null, replacedById: null },
  tournament: { status: 'UPCOMING' },
  match: { status: 'SCHEDULED', version: 0 },
  matchAssignment: { active: true, unassignedAt: null },
};

/**
 * `partial` mirrors a partial unique index, such as match_assignment_one_active (unique matchId WHERE active).
 * Errors carry the shape Prisma uses for P2002: code, meta.modelName and meta.target.
 */
function table(name, uniqueFields, failures, hooks = { beforeCreate: {} }, partial = null) {
  const rows = [];
  const modelName = name.charAt(0).toUpperCase() + name.slice(1);
  const check = (op) => {
    const key = `${name}.${op}`;
    if (failures.has(key)) {
      failures.delete(key);
      throw new Error(`injected failure: ${key}`);
    }
  };

  // Synchronous core: every write completes in one JavaScript turn.
  const createSync = (data) => {
    check('create');
    const hook = hooks.beforeCreate[name];
    if (hook) {
      delete hooks.beforeCreate[name]; // one-shot
      hook();
    }
    const row = { id: crypto.randomUUID(), createdAt: new Date(), ...(SCHEMA_DEFAULTS[name] ?? {}), ...data };
    for (const field of uniqueFields) {
      if (row[field] !== undefined && rows.some((r) => r[field] === row[field])) {
        throw Object.assign(new Error(`Unique constraint failed on ${field}`), {
          code: 'P2002', meta: { modelName, target: [field] },
        });
      }
    }
    if (partial) {
      const clash = rows.some((r) => partial.when(r) && r[partial.field] === row[partial.field]);
      if (partial.when(row) && clash) {
        throw Object.assign(new Error(`Unique constraint failed on ${partial.field}`), {
          code: 'P2002', meta: { modelName, target: [partial.field] },
        });
      }
    }
    rows.push(row);
    return { ...row };
  };
  const updateSync = (where, data) => {
    check('update');
    const row = rows.find((r) => matches(r, where));
    if (!row) throw Object.assign(new Error('Record not found'), { code: 'P2025' });
    Object.assign(row, data);
    return { ...row };
  };

  const api = {
    name,
    rows,
    createSync,
    updateSync,
    async findUnique({ where, include }) {
      const row = rows.find((r) => matches(r, where));
      if (!row) return null;
      const copy = { ...row };
      if (include?.user) copy.user = api.owner?.(row) ?? null;
      return copy;
    },
    async findFirst({ where }) {
      const row = rows.find((r) => matches(r, where));
      return row ? { ...row } : null;
    },
    async create({ data }) {
      return createSync(data);
    },
    async update({ where, data }) {
      return updateSync(where, data);
    },
    async updateMany({ where, data }) {
      check('updateMany');
      const hits = rows.filter((r) => matches(r, where));
      hits.forEach((r) => Object.assign(r, data));
      return { count: hits.length };
    },
    async deleteMany({ where = {} } = {}) {
      check('deleteMany');
      const keep = rows.filter((r) => !matches(r, where));
      const removed = rows.length - keep.length;
      rows.splice(0, rows.length, ...keep);
      return { count: removed };
    },
    async count({ where } = {}) {
      return rows.filter((r) => matches(r, where)).length;
    },
    async findMany({ where = {}, orderBy, skip = 0, take } = {}) {
      let hits = rows.filter((r) => matches(r, where));
      if (orderBy) {
        const [field, direction] = Object.entries(orderBy)[0];
        const sign = direction === 'desc' ? -1 : 1;
        hits = [...hits].sort((a, b) => (a[field] > b[field] ? 1 : a[field] < b[field] ? -1 : 0) * sign);
      }
      return hits.slice(skip, take === undefined ? undefined : skip + take).map((r) => ({ ...r }));
    },
  };
  return api;
}

export function createFakePrisma() {
  const failures = new Set();
  // One-shot hooks. beforeCreate[table] runs inside a write; lock runs when a row lock is taken.
  const hooks = { beforeCreate: {}, lock: null };
  const locks = [];
  // Statements in the order they were issued, including SET LOCAL and lock statements (for ordering tests).
  const statements = [];
  const users = table('user', ['email'], failures, hooks);
  const refreshTokens = table('refreshToken', ['tokenHash'], failures);
  const auditLogs = table('auditLog', [], failures, hooks);
  const tournaments = table('tournament', [], failures);
  const teams = table('team', ['name'], failures);
  const players = table('player', [], failures);
  const matches = table('match', [], failures);
  const matchAssignments = table('matchAssignment', [], failures, hooks, { field: 'matchId', when: (r) => r.active === true });
  const platformConfiguration = table('platformConfiguration', [], failures);
  const venues = table('venue', [], failures);
  const tournamentTeams = table('tournamentTeam', [], failures);
  const squads = table('squad', [], failures);
  const squadPlayers = table('squadPlayer', [], failures);
  const playingXI = table('playingXIEntry', [], failures);
  const tosses = table('toss', [], failures);
  const statusHistory = table('matchStatusHistory', [], failures);
  const notifications = table('notification', [], failures, hooks);
  const officials = table('matchOfficial', [], failures);
  const all = [notifications, officials, users, refreshTokens, auditLogs, tournaments, teams, players, matches, matchAssignments, platformConfiguration,
    venues, tournamentTeams, squads, squadPlayers, playingXI, tosses, statusHistory];

  // Relation include: refreshToken.user
  refreshTokens.owner = (row) => users.rows.find((u) => u.id === row.userId);

  const snapshot = () => all.map((t) => t.rows.map((r) => ({ ...r })));
  const restore = (saved) => all.forEach((t, i) => t.rows.splice(0, t.rows.length, ...saved[i].map((r) => ({ ...r }))));

  /** Mirrors krikbuzz_rotate_refresh_token: claim, insert successor, link. All or nothing. */
  function emulateRotate({ oldId, successorId, userId, familyId, tokenHash, expiresAt, now }) {
    const saved = snapshot();
    try {
      const old = refreshTokens.rows.find((r) => r.id === oldId);
      if (!old || old.revokedAt) return 0; // UPDATE ... WHERE revokedAt IS NULL matched no rows
      old.revokedAt = new Date(now);
      refreshTokens.createSync({
        id: successorId, userId, familyId, tokenHash, expiresAt: new Date(expiresAt), createdAt: new Date(now),
      });
      refreshTokens.updateSync({ id: oldId }, { replacedById: successorId });
      return 1;
    } catch (error) {
      restore(saved);
      throw error;
    }
  }

  const prisma = {
    __hooks: hooks,
    __locks: locks,
    __statements: statements,
    user: users,
    refreshToken: refreshTokens,
    auditLog: auditLogs,
    tournament: tournaments,
    team: teams,
    player: players,
    match: matches,
    matchAssignment: matchAssignments,
    platformConfiguration,
    venue: venues,
    tournamentTeam: tournamentTeams,
    squad: squads,
    squadPlayer: squadPlayers,
    playingXIEntry: playingXI,
    toss: tosses,
    matchStatusHistory: statusHistory,
    notification: notifications,
    matchOfficial: officials,

    /** Makes the next call to `model.op` (for example 'refreshToken.update') throw. */
    injectFailure(key) {
      failures.add(key);
    },

    async $executeRawUnsafe(sql) {
      statements.push(sql.trim());
      return 0;
    },

    async $queryRaw(strings, ...values) {
      const sql = strings.join('?');
      if (sql.includes('krikbuzz_rotate_refresh_token')) {
        const [oldId, successorId, userId, familyId, tokenHash, expiresAt, now] = values;
        return [{ rotated: emulateRotate({ oldId, successorId, userId, familyId, tokenHash, expiresAt, now }) }];
      }
      if (/FOR (SHARE|UPDATE)/.test(sql)) {
        const table = /FROM "(\w+)"/.exec(sql)?.[1];
        const id = values[0];
        locks.push({ table, id });
        statements.push(`lock:${table}`);
        if (hooks.lock && (!hooks.lockTable || hooks.lockTable === table)) {
          const hook = hooks.lock; hooks.lock = null; hooks.lockTable = null; hook({ table, id });
        }
        const lockable = { Match: matches, User: users, Squad: squads, Player: players };
        // TournamentTeam is keyed by (tournamentId, teamId); the service re-reads it after locking.
        const exists = table in lockable && lockable[table].rows.some((r) => r.id === id);
        return exists ? [{ id }] : [];
      }
      return [{ ok: 1 }];
    },

    async $transaction(fn) {
      const saved = snapshot();
      try {
        return await fn(prisma);
      } catch (error) {
        restore(saved);
        throw error;
      }
    },
  };
  return prisma;
}
