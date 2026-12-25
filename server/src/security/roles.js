/** The four platform roles. No other role may be introduced. */
export const ROLES = Object.freeze({
  SUPER_ADMIN: 'SUPER_ADMIN',
  ADMIN: 'ADMIN',
  SCORING_OPERATOR: 'SCORING_OPERATOR',
  USER: 'USER',
});

export const ROLE_VALUES = Object.freeze(Object.values(ROLES));
