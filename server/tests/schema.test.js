import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Static regression checks on the Prisma schema and migration SQL.
// These run without a database. Behavioural constraint tests need a real database (see Phase 2 report).

const here = path.dirname(fileURLToPath(import.meta.url));
const schema = fs.readFileSync(path.resolve(here, '../prisma/schema.prisma'), 'utf8');
const migrationDir = path.resolve(here, '../prisma/migrations');
const migrations = fs.readdirSync(migrationDir).filter((name) => name !== 'migration_lock.toml');
const sql = migrations.map((name) => fs.readFileSync(path.join(migrationDir, name, 'migration.sql'), 'utf8')).join('\n');

function enumValues(name) {
  const match = schema.match(new RegExp(`enum ${name} \\{([\\s\\S]*?)\\}`));
  if (!match) throw new Error(`enum ${name} not found`);
  return match[1].split('\n').map((line) => line.trim()).filter(Boolean);
}

function modelNames() {
  return [...schema.matchAll(/^model (\w+) \{/gm)].map((m) => m[1]);
}

describe('role architecture', () => {
  it('defines exactly the four approved roles', () => {
    expect(enumValues('Role')).toEqual(['SUPER_ADMIN', 'ADMIN', 'SCORING_OPERATOR', 'USER']);
  });

  it('defines no analyst or other extra role anywhere in the schema', () => {
    expect(schema).not.toMatch(/ANALYST/i);
  });
});

describe('domain coverage', () => {
  const required = [
    'User', 'RefreshToken', 'Permission', 'RolePermission',
    'Tournament', 'Team', 'Player', 'Venue', 'TournamentTeam', 'Squad', 'SquadPlayer',
    'Match', 'MatchAssignment', 'MatchOfficial', 'Toss', 'PlayingXIEntry', 'MatchStatusHistory',
    'Innings', 'Delivery', 'Scorecard', 'BatterInningsStats', 'BowlerInningsStats', 'FallOfWicket',
    'Partnership', 'Commentary', 'MatchEvent', 'ScoringCorrection',
    'OutboxEvent', 'EventConsumerCheckpoint',
    'Favorite', 'Notification', 'NotificationPreference',
    'AIConversation', 'AIMessage',
    'AuditLog', 'PlatformConfiguration',
  ];

  it('contains every model required by the Phase 2 specification', () => {
    const models = modelNames();
    expect(required.filter((name) => !models.includes(name))).toEqual([]);
  });

  it('keeps AI content separate from official cricket records', () => {
    // AI models must not reference official scoring or match models.
    const aiBlock = schema.slice(schema.indexOf('model AIConversation'), schema.indexOf('model AuditLog'));
    expect(aiBlock).not.toMatch(/Match|Delivery|Innings/);
  });
});

describe('integrity rules in migration SQL', () => {
  const requiredConstraints = [
    'match_teams_distinct',
    'match_winner_is_participant',
    'delivery_sequence_positive',
    'delivery_extra_legality',
    'delivery_dismissal_consistency',
    'favorite_single_target',
    'team_country_code_format',
    'delivery_correction_type',
    'delivery_non_ball',
    'delivery_penalty_non_ball',
    'delivery_no_ball_runs_type',
  ];

  it.each(requiredConstraints)('defines %s', (name) => {
    expect(sql).toContain(`"${name}"`);
  });

  it('enforces one active operator assignment per match with a partial unique index', () => {
    expect(sql).toMatch(/CREATE UNIQUE INDEX "match_assignment_one_active" ON "MatchAssignment"\("matchId"\) WHERE "active"/);
  });

  it('makes official scoring, match events and audit records append-only', () => {
    expect(sql).toMatch(/BEFORE UPDATE OR DELETE ON "Delivery"/);
    expect(sql).toMatch(/BEFORE UPDATE OR DELETE ON "ScoringCorrection"/);
    expect(sql).toMatch(/BEFORE UPDATE OR DELETE ON "MatchEvent"/);
    expect(sql).toMatch(/BEFORE UPDATE OR DELETE ON "AuditLog"/);
  });

  it('keeps migration history with a PostgreSQL lock file', () => {
    expect(fs.readFileSync(path.join(migrationDir, 'migration_lock.toml'), 'utf8')).toContain('provider = "postgresql"');
  });
});

describe('JavaScript-only policy', () => {
  it('contains no TypeScript source or config in the server tree', () => {
    const root = path.resolve(here, '..');
    const found = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(ts|tsx)$|^tsconfig/.test(entry.name)) found.push(full);
      }
    };
    walk(root);
    expect(found).toEqual([]);
  });
});
