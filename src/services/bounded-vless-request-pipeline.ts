import {
  parseVlessTcpRequest,
  type VlessTcpRequest
} from "../providers/worker-native/vless";
import type {
  AuthenticatedVlessIdentity,
  VlessAuthenticationResult
} from "../providers/worker-native/vless-authentication";

export interface VlessRequestPipelineLimits {
  maxMessages: number;
  maxMessageBytes: number;
  maxBufferedBytes: number;
}

export type VlessRequestPipelineResult =
  | { status: "buffering"; messageCount: number; bufferedBytes: number }
  | {
      status: "ready";
      identity: AuthenticatedVlessIdentity;
      request: VlessTcpRequest;
      messageCount: number;
      bufferedBytes: number;
    }
  | { status: "rejected"; code: string };

export type VlessRequestAuthenticator = (
  input: Uint8Array,
  now: number
) => Promise<VlessAuthenticationResult>;

const DEFAULT_LIMITS: VlessRequestPipelineLimits = {
  maxMessages: 8,
  maxMessageBytes: 8192,
  maxBufferedBytes: 16384
};

function validLimits(limits: VlessRequestPipelineLimits): boolean {
  return Number.isSafeInteger(limits.maxMessages) &&
    limits.maxMessages > 0 && limits.maxMessages <= 32 &&
    Number.isSafeInteger(limits.maxMessageBytes) &&
    limits.maxMessageBytes > 0 && limits.maxMessageBytes <= 65536 &&
    Number.isSafeInteger(limits.maxBufferedBytes) &&
    limits.maxBufferedBytes >= limits.maxMessageBytes &&
    limits.maxBufferedBytes <= 65536;
}

/**
 * Collects a fragmented first VLESS request under strict message and memory
 * bounds. Authentication runs once, only after the parser has a complete
 * header. No WebSocket, socket, Coordinator, quota, or Relay operation occurs.
 *
 * The caller owns the handshake and timeout. It must stop reading once this
 * pipeline returns ready/rejected and must not forward any bytes itself.
 */
export function createBoundedVlessRequestPipeline(
  authenticate: VlessRequestAuthenticator,
  limits: VlessRequestPipelineLimits = DEFAULT_LIMITS
) {
  let buffer = new Uint8Array(0);
  let messageCount = 0;
  let terminal: VlessRequestPipelineResult | null = null;

  const reject = (code: string): VlessRequestPipelineResult => {
    terminal = { status: "rejected", code };
    buffer = new Uint8Array(0);
    return terminal;
  };

  return {
    async pushBinaryMessage(
      message: unknown,
      now: number
    ): Promise<VlessRequestPipelineResult> {
      if (terminal) return terminal;
      if (!validLimits(limits)) return reject("invalid_pipeline_limits");
      if (!(message instanceof Uint8Array)) return reject("binary_message_required");
      if (message.byteLength === 0) return reject("empty_message");
      if (message.byteLength > limits.maxMessageBytes) {
        return reject("message_too_large");
      }
      if (!Number.isSafeInteger(now) || now <= 0) {
        return reject("invalid_request_time");
      }
      if (messageCount >= limits.maxMessages) return reject("too_many_messages");
      if (buffer.byteLength + message.byteLength > limits.maxBufferedBytes) {
        return reject("request_buffer_too_large");
      }

      messageCount += 1;
      const next = new Uint8Array(buffer.byteLength + message.byteLength);
      next.set(buffer, 0);
      next.set(message, buffer.byteLength);
      buffer = next;

      const parsed = parseVlessTcpRequest(buffer);
      if (parsed.status === "incomplete") {
        return {
          status: "buffering",
          messageCount,
          bufferedBytes: buffer.byteLength
        };
      }
      if (parsed.status === "rejected") return reject(parsed.code);

      let authenticated: VlessAuthenticationResult;
      try {
        authenticated = await authenticate(buffer.slice(), now);
      } catch {
        return reject("authentication_unavailable");
      }

      if (authenticated.status === "rejected") return reject(authenticated.code);
      if (authenticated.status !== "ready") {
        return reject("authentication_state_mismatch");
      }

      terminal = {
        status: "ready",
        identity: authenticated.identity,
        request: authenticated.request,
        messageCount,
        bufferedBytes: buffer.byteLength
      };
      buffer = new Uint8Array(0);
      return terminal;
    },

    get bufferedBytes(): number {
      return buffer.byteLength;
    },

    get messageCount(): number {
      return messageCount;
    }
  };
}
