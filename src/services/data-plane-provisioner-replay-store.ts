import type { DataPlaneProvisionerReplayStore } from "./data-plane-provisioner-request-auth";
import type { ProvisionerReplayDO } from "../providers/worker-native/provisioner-replay-do";

/**
 * One stable replay namespace per target Worker script.
 *
 * The namespace identity is deliberately constant and is never derived from
 * request headers, body fields, or caller-provided identifiers. The DO's
 * compound primary key supplies Provisioner/Worker/key/nonce isolation.
 */
export const DATA_PLANE_PROVISIONER_REPLAY_OBJECT_NAME =
  "viran-provisioner-replay-v1";

export function createDataPlaneProvisionerReplayStore(
  namespace: DurableObjectNamespace<ProvisionerReplayDO>
): DataPlaneProvisionerReplayStore {
  const id = namespace.idFromName(DATA_PLANE_PROVISIONER_REPLAY_OBJECT_NAME);
  const stub = namespace.get(id);

  return {
    consume(input) {
      return stub.consume(input);
    }
  };
}
