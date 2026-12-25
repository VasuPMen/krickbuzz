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
    const actual = row[key];
    if (expected && typeof expected === 'object' && !(expected instanceof Date)) {
      if ('gt' in expected) return actual > expected.gt;
      if ('not' in expected) return expected.not === null ? actual !== null && actual !== undefined : actual !== expected.not;
      return false;
    }
    if (expected === null) return actual === null || actual === undefined;
    return actual === expected;
  });
}

function table(name, uniqueFields, failures) {
  const rows = [];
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
    for (const field of uniqueFields) {
      if (data[field] !== undefined && rows.some((r) => r[field] === data[field])) {
        throw Object.assign(new Error(`Unique constraint failed on ${field}`), { code: 'P2002' });
      }
    }
    const row = { id: crypto.randomUUID(), createdAt: new Date(), revokedAt: null, replacedById: null, status: 'ACTIVE', ...data };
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
  const users = table('user', ['email'], failures);
  const refreshTokens = table('refreshToken', ['tokenHash'], failures);
  const auditLogs = table('auditLog', [], failures);
  const tournaments = table('tournament', [], failures);
  const teams = table('team', ['name'], failures);
  const players = table('player', [], failures);
  const matches = table('match', [], failures);
  const matchAssignments = table('matchAssignment', [], failures);
  const platformConfiguration = table('platformConfiguration', [], failures);
  const all = [users, refreshTokens, auditLogs, tournaments, teams, players, matches, matchAssignments, platformConfiguration];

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
    user: users,
    refreshToken: refreshTokens,
    auditLog: auditLogs,
    tournament: tournaments,
    team: teams,
    player: players,
    match: matches,
    matchAssignment: matchAssignments,
    platformConfiguration,

    /** Makes the next call to `model.op` (for example 'refreshToken.update') throw. */
    injectFailure(key) {
      failures.add(key);
    },

    async $queryRaw(strings, ...values) {
      const sql = strings.join('?');
      if (sql.includes('krikbuzz_rotate_refresh_token')) {
        const [oldId, successorId, userId, familyId, tokenHash, expiresAt, now] = values;
        return [{ rotated: emulateRotate({ oldId, successorId, userId, familyId, tokenHash, expiresAt, now }) }];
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
