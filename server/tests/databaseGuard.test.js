import { describe, it, expect } from 'vitest';
import { assertNotProductionDatabase, assertStartupDatabase, endpointIdOf, productionEndpointsFromEnv } from '../src/config/databaseGuard.js';

// Dummy credentials only. The production endpoint identifier is a hostname, not a secret.
const PROD_POOLED = 'postgresql://user:dummy-pass@ep-hidden-bird-br09fiov-pooler.c-6.ap-southeast-1.aws.neon.tech/neondb?sslmode=require';
const PROD_DIRECT = 'postgresql://user:dummy-pass@ep-hidden-bird-br09fiov.c-6.ap-southeast-1.aws.neon.tech/neondb?sslmode=require';
const PROD_COMPUTE = 'postgresql://user:dummy-pass@ep-hidden-bird-br09fiov-xj0.c-6.ap-southeast-1.aws.neon.tech/neondb?sslmode=require';
const TEST_POOLED = 'postgresql://user:dummy-pass@ep-empty-salad-brzzbd5c-pooler.c-6.ap-southeast-1.aws.neon.tech/neondb?sslmode=require';
const LOCAL = 'postgresql://postgres:dummy-pass@localhost:5432/krikbuzz_dev';

describe('production database guard', () => {
  it('reads the endpoint identifier from pooled, direct and compute hosts', () => {
    expect(endpointIdOf(PROD_POOLED)).toBe('ep-hidden-bird-br09fiov');
    expect(endpointIdOf(PROD_DIRECT)).toBe('ep-hidden-bird-br09fiov');
    // A compute host keeps its suffix; the guard matches it by the endpoint prefix (see the refusal test).
    expect(endpointIdOf(PROD_COMPUTE)).toBe('ep-hidden-bird-br09fiov-xj0');
    expect(endpointIdOf(TEST_POOLED)).toBe('ep-empty-salad-brzzbd5c');
  });

  it('refuses the production endpoint in every host form', () => {
    for (const url of [PROD_POOLED, PROD_DIRECT, PROD_COMPUTE]) {
      expect(() => assertNotProductionDatabase(url)).toThrow(/known production database endpoint/);
    }
  });

  it('allows development, test and local targets', () => {
    expect(() => assertNotProductionDatabase(TEST_POOLED)).not.toThrow();
    expect(() => assertNotProductionDatabase(LOCAL)).not.toThrow();
  });

  it('does not treat a different endpoint that merely shares a prefix as production', () => {
    const lookalike = 'postgresql://user:dummy-pass@ep-hidden-bird-br09fiov2-pooler.c-6.ap-southeast-1.aws.neon.tech/neondb';
    expect(() => assertNotProductionDatabase(lookalike)).not.toThrow();
  });

  it('accepts extra production endpoints from configuration', () => {
    const other = 'postgresql://user:dummy-pass@ep-other-prod-br000000-pooler.c-6.ap-southeast-1.aws.neon.tech/neondb';
    expect(() => assertNotProductionDatabase(other)).not.toThrow();
    expect(() => assertNotProductionDatabase(other, { extraProductionEndpoints: ['ep-other-prod-br000000'] })).toThrow();
    expect(productionEndpointsFromEnv({ PRODUCTION_DATABASE_ENDPOINTS: ' ep-a , ep-b ' })).toEqual([' ep-a ', ' ep-b ']);
  });

  it('blocks the production database at startup in development and test, but not in the deployed server', () => {
    for (const NODE_ENV of ['development', 'test']) {
      expect(() => assertStartupDatabase({ NODE_ENV, DATABASE_URL: PROD_POOLED }, {})).toThrow(/known production database endpoint/);
    }
    expect(() => assertStartupDatabase({ NODE_ENV: 'production', DATABASE_URL: PROD_POOLED }, {})).not.toThrow();
  });

  it('error messages never include the URL or credentials', () => {
    try {
      assertNotProductionDatabase(PROD_POOLED, { context: 'DATABASE_URL' });
      throw new Error('expected a refusal');
    } catch (error) {
      expect(error.message).toContain('DATABASE_URL');
      expect(error.message).not.toContain('dummy-pass');
      expect(error.message).not.toContain('ep-hidden-bird');
      expect(error.message).not.toContain('postgresql://');
    }
  });

  it('a blank or unreadable URL is not classified here (the connection itself will fail)', () => {
    expect(() => assertNotProductionDatabase('')).not.toThrow();
    expect(() => assertNotProductionDatabase('not a url')).not.toThrow();
    expect(endpointIdOf(undefined)).toBeNull();
  });
});
