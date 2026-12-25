/**
 * Atomic refresh-token rotation through the PostgreSQL function krikbuzz_rotate_refresh_token
 * (migration 20261225120000_refresh_rotation). One SQL statement claims the old token, inserts
 * exactly one successor, and links them. Returns true only when this call performed the rotation.
 *
 * Dates are sent as ISO-8601 UTC text and cast inside the function, so no driver-specific type
 * conversion is involved.
 */
export function createPgRotate(prisma) {
  return async function rotate({ oldId, successorId, userId, familyId, tokenHash, expiresAt, now }) {
    const rows = await prisma.$queryRaw`
      SELECT krikbuzz_rotate_refresh_token(
        ${oldId}, ${successorId}, ${userId}, ${familyId}, ${tokenHash},
        ${expiresAt.toISOString()}, ${now.toISOString()}
      )::INTEGER AS rotated`;
    return Number(rows[0]?.rotated) === 1;
  };
}
