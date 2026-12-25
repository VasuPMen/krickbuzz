/**
 * Writes append-only audit records.
 * Pass a transaction client as `db` when the audited change happens inside a transaction, so the
 * change and its audit record commit or roll back together. Without `db`, the record is written
 * on its own. Values written to `before`/`after` must never contain passwords or tokens.
 */
export function createAuditService(prisma) {
  return {
    record(
      { actorId = null, action, targetType, targetId = null, result, requestId = null, before, after },
      db = prisma,
    ) {
      return db.auditLog.create({
        data: {
          actorId,
          action,
          targetType,
          targetId,
          result,
          requestId,
          before: before ?? undefined,
          after: after ?? undefined,
        },
      });
    },
  };
}
