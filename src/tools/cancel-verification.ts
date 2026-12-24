/**
 * cancel_verification tool: advisory only, no state change.
 * Checks the current status and provides guidance on next steps.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AskAHumanClient } from "../services/askahuman-client.js";
import type { CredentialStore } from "../services/credential-store.js";
import { PAID_BUT_EXPIRED_MESSAGE } from "./check-verification.js";
import { VerificationStatus } from "../types.js";

export function registerCancelVerification(
  server: McpServer,
  client: AskAHumanClient,
  credentialStore: CredentialStore,
): void {
  server.tool(
    "cancel_verification",
    "Stop waiting for a verification and check refund eligibility. Does not cancel the payment or change any state. Returns guidance on whether to wait or request a refund.",
    {
      verificationId: z.string().uuid().describe("The verification request ID"),
    },
    async (args) => {
      credentialStore.markReported(args.verificationId);
      let v;
      try {
        v = await client.getVerification(args.verificationId);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text" as const, text: JSON.stringify({
            error: "LOOKUP_FAILED",
            message: `Could not retrieve verification status: ${message}`,
          }) }],
        };
      }

      let nextStep: string;
      let message: string;

      switch (v.status) {
        case VerificationStatus.IN_QUEUE:
          nextStep = "wait_for_expiry";
          message = v.queueExpiresAt
            ? `Task is in the queue awaiting a verifier. Wait until ${v.queueExpiresAt} then call request_refund to reclaim your sats.`
            : "Task is in the queue awaiting a verifier. It will expire after the maxWaitMinutes window elapses, then call request_refund.";
          break;
        case VerificationStatus.ASSIGNED:
          nextStep = "wait_for_expiry";
          message = "A verifier has claimed this task and is actively working on it. Call check_verification to catch the result, or wait until the queue expiry for a refund if it is abandoned.";
          break;
        case VerificationStatus.EXPIRED_UNCLAIMED:
          nextStep = "call_request_refund";
          message = "Task has expired unclaimed. Call request_refund to reclaim your sats.";
          break;
        case VerificationStatus.COMPLETED:
          nextStep = "already_completed";
          message = "Task was completed and a result is available. No refund is applicable.";
          break;
        case VerificationStatus.REFUND_PENDING:
          nextStep = "refund_in_progress";
          message = "A refund payment is in flight. Do not start another one; call check_verification until the status is REFUNDED or EXPIRED_UNCLAIMED.";
          break;
        case VerificationStatus.REFUNDED:
          nextStep = "already_refunded";
          message = "Task was already refunded.";
          break;
        case VerificationStatus.EXPIRED:
          [nextStep, message] = expiredGuidance(credentialStore, args.verificationId);
          break;
        default:
          nextStep = "wait_for_expiry";
          message = `Task is in status ${v.status}. Continue polling with check_verification.`;
      }

      const result: Record<string, unknown> = {
        status: v.status,
        message,
        nextStep,
        refundEligible: v.refundEligible ?? false,
      };
      if (v.queueExpiresAt) result.queueExpiresAt = v.queueExpiresAt;
      if (v.refundDeadline) result.refundDeadline = v.refundDeadline;

      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    },
  );
}

/** The server reports EXPIRED for every payment it never heard of, so ask our own records. */
function expiredGuidance(store: CredentialStore, verificationId: string): [nextStep: string, message: string] {
  let state;
  try {
    state = store.find(verificationId)?.state;
  } catch {
    state = "PENDING"; // Unreadable, so nothing is certain.
  }
  if (state === "PAID") return ["contact_support", PAID_BUT_EXPIRED_MESSAGE];
  if (state === "PENDING") {
    return ["check_verification", "The server received no payment in time, but the outcome of the payment is not known here. Call check_verification to find out."];
  }
  return ["no_refund_needed", "The server received no payment for this request, and no completed payment is stored here. No refund is needed."];
}
