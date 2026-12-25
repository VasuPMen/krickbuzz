import bcrypt from 'bcrypt';

// Cost 12 is the production default. Tests may lower it through the factory argument.
export function createPasswordService({ rounds = 12 } = {}) {
  // Used when the email is unknown, so login takes the same time either way.
  const dummyHash = bcrypt.hashSync('krikbuzz-timing-equaliser', rounds);

  return {
    hash(password) {
      return bcrypt.hash(password, rounds);
    },
    verify(password, hash) {
      return bcrypt.compare(password, hash);
    },
    async verifyUnknownUser(password) {
      await bcrypt.compare(password, dummyHash);
      return false;
    },
  };
}
