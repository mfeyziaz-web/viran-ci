export { QuotaLedgerDO } from "./providers/worker-native/quota-ledger-do";
export { ProvisionerReplayDO } from "./providers/worker-native/provisioner-replay-do";
export { ConnectionCoordinatorDO } from "./providers/worker-native/connection-coordinator-do";
import { dispatchWorkerFailoverNotificationBatch } from "./services/worker-failover-notification-dispatcher";
import { handleTelegramWebhook } from "./telegram/webhook";
import { dispatchDueWorkerInfrastructureReconciliations } from "./services/worker-infrastructure-reconciliation-scheduler";
import { dispatchQuotaOutboxScheduler } from "./services/quota-outbox-scheduler";
import type { QuotaLedgerDO } from "./providers/worker-native/quota-ledger-do";
import { parseCloudflareAccountTokenKeyringJson } from "./services/cloudflare-account-token-crypto";
import type { VlessCredentialRuntimeBindings } from "./services/vless-credential-runtime";
import {
  resolveDataPlaneProvisionerChallengeRuntime,
  type DataPlaneProvisionerChallengeRuntimeEnv
} from "./services/data-plane-provisioner-challenge-runtime";
import { handleDataPlaneProvisionerChallengeRequest } from "./services/data-plane-provisioner-challenge-handler";

const SERVICE_NAME = "viran";
const SERVICE_VERSION = "0.1.0";

interface ScheduledRuntimeBindings
  extends DataPlaneProvisionerChallengeRuntimeEnv, VlessCredentialRuntimeBindings {
  VIRAN_DP_PROVISIONER_CHALLENGE_ENABLED?: string;
  DB?: D1Database;
  QUOTA_LEDGER?: DurableObjectNamespace<QuotaLedgerDO>;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  VIRAN_BOOTSTRAP_ADMIN_TELEGRAM_ID?: string;
  DATA_PLANE_REPORT_HMAC_SECRET?: string;
  CLOUDFLARE_ACCOUNT_TOKEN_KEYRING?: string;
}

function jsonResponse(
  body: Record<string, string>,
  status: number = 200
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer"
    }
  });
}

export default {
  async fetch(request: Request, bindings: ScheduledRuntimeBindings): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/telegram/webhook") {
      return handleTelegramWebhook(request, bindings);
    }

    if (url.pathname === "/internal/data-plane/key-challenge") {
      if (bindings.VIRAN_DP_PROVISIONER_CHALLENGE_ENABLED !== "true") {
        return jsonResponse({ error: "not_found" }, 404);
      }

      try {
        const runtime = await resolveDataPlaneProvisionerChallengeRuntime(bindings);
        if (!runtime.ok) {
          return jsonResponse({ error: "service_unavailable" }, 503);
        }
        return await handleDataPlaneProvisionerChallengeRequest(request, runtime.bindings);
      } catch {
        return jsonResponse({ error: "service_unavailable" }, 503);
      }
    }

    if (url.pathname === "/health") {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return jsonResponse({ error: "method_not_allowed" }, 405);
      }

      const response = jsonResponse({
        status: "ok",
        service: SERVICE_NAME,
        version: SERVICE_VERSION
      });

      if (request.method === "HEAD") {
        return new Response(null, {
          status: response.status,
          headers: response.headers
        });
      }

      return response;
    }

    return jsonResponse({ error: "not_found" }, 404);
  },

  async scheduled(
    _controller: ScheduledController,
    bindings: ScheduledRuntimeBindings,
    context: ExecutionContext
  ): Promise<void> {
    if (!bindings.DB) return;

    const now = Date.now();

    if (bindings.QUOTA_LEDGER) {
      context.waitUntil(
        dispatchQuotaOutboxScheduler(
          { DB: bindings.DB, QUOTA_LEDGER: bindings.QUOTA_LEDGER },
          { nowMs: now, maxLedgers: 8, batchSize: 100 }
        ).catch(() => {
          console.error("VIRAN scheduled quota Outbox dispatch failed");
        })
      );
    }

    if (bindings.TELEGRAM_BOT_TOKEN?.trim()) {
      context.waitUntil(
        dispatchWorkerFailoverNotificationBatch(
          bindings.DB,
          bindings.TELEGRAM_BOT_TOKEN,
          { now, maxEvents: 10 }
        ).catch(() => {
          // Do not leak credentials, recipient identifiers, or payloads to logs.
          console.error("VIRAN scheduled failover notification dispatch failed");
        })
      );
    }

    const tokenKeys = bindings.CLOUDFLARE_ACCOUNT_TOKEN_KEYRING
      ? parseCloudflareAccountTokenKeyringJson(bindings.CLOUDFLARE_ACCOUNT_TOKEN_KEYRING)
      : null;

    // Missing or malformed key material disables reconciliation without
    // claiming operations or contacting Cloudflare.
    if (tokenKeys) {
      context.waitUntil(
        dispatchDueWorkerInfrastructureReconciliations(
          { DB: bindings.DB, tokenKeys },
          { now, maxOperations: 5 }
        ).catch(() => {
          console.error("VIRAN scheduled Worker reconciliation failed");
        })
      );
    }
  }
};
