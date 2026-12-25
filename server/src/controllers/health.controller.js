/** Thin HTTP adapter over the health service. Contains no business logic. */
export function createHealthController(healthService) {
  return {
    live(req, res) {
      res.status(200).json(healthService.liveness());
    },

    async ready(req, res) {
      const { healthy, body } = await healthService.readiness();
      res.status(healthy ? 200 : 503).json(body);
    },
  };
}
