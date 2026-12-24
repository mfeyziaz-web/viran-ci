import { handleDataPlaneUsageEd25519Request } from "../services/data-plane-usage-ed25519-handler";

/**
 * Dedicated Usage-ingress Worker entrypoint.
 *
 * This module is intentionally not imported by the public Control Plane
 * Worker. It is intended to be deployed as a separate Worker and invoked
 * only through a Cloudflare Service Binding. Do not assign a public route
 * or workers.dev hostname to that Worker.
 */
export interface DataPlaneUsageIngressEnv {
  DB?: D1Database;
}

const dataPlaneUsageIngressWorker = {
  async fetch(request: Request, env: DataPlaneUsageIngressEnv): Promise<Response> {
    return handleDataPlaneUsageEd25519Request(request, { DB: env.DB });
  }
};

export default dataPlaneUsageIngressWorker;
