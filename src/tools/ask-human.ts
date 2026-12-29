/**
 * ask_human tool: submit a verification request, pay via Lightning, and return immediately.
 * The caller must poll check_verification to retrieve the human's answer.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Config } from "../config.js";
import { type AuthenticationResult, type L402Service, MIN_ROUTING_FEE_SATS, PaymentRefusedError } from "../services/l402-service.js";
import type { PaymentRecord } from "../services/credential-store.js";
import { computeOffer, minimumTotalSats, type Offer } from "../services/pricing.js";
import type { AskAHumanClient } from "../services/askahuman-client.js";
import { type CreateVerificationRequest, type TaskType } from "../types.js";

/** MCP hosts commonly give up on a tool call after 60 seconds; both limits count from its start. */
const PAYMENT_DEADLINE_MS = 45_000;
const SUBMISSION_DEADLINE_MS = 55_000;

/**
 * Raw Zod shape registered with the MCP SDK (drives the tool's JSON schema).
 * Cross-field rules that depend on taskType are enforced by `askHumanSchema` below.
 */
const askHumanShape = {
  question: z.string().min(1).max(2000).describe("The question or task for the human verifier"),
  taskType: z.enum(["BINARY_DECISION", "MULTIPLE_CHOICE", "TEXT_RESPONSE", "MEDIA_VERIFICATION"]).describe("Type of verification task. MEDIA_VERIFICATION verifies the supplied images[] and returns a free-form text answer."),
  context: z.string().max(4000).optional().describe("Additional context to help the verifier"),
  choices: z.array(z.string().max(500).refine((c) => c.trim() !== "", { message: "choices must not be blank" })).min(1).max(10).optional().describe("Answer options for MULTIPLE_CHOICE tasks (required there, 1 to 10)"),
  images: z.array(z.string().url().refine((u) => u.startsWith("https://"), { message: "Image URLs must use https" })).min(1).max(8).optional().describe("HTTPS image URLs to verify (required for MEDIA_VERIFICATION). Each must be a public https URL."),
  callbackUrl: z.string().url().max(2048).refine((u) => u.startsWith("https://"), { message: "callbackUrl must use https" }).optional().describe("HTTPS webhook URL for async result delivery"),
  urgent: z.boolean().optional().default(false).describe("Pay the higher urgent price listed by get_pricing, plus platform fees. The verifier earns more, but a faster answer is not guaranteed, so only set it when the user asked for it."),
  maxBudgetSats: z.number().int().positive().optional().describe("Leave this out to pay the listed price. If set, the whole amount is offered and spent (platform fees included, Lightning routing fees excluded), so only set it when the user asked to pay more than the listed price. The call is rejected if it is below the listed price or above the operator's spending limit."),
  maxWaitMinutes: z.number().int().min(30).max(1440).optional().default(240).describe("Max minutes before task expires in queue"),
};

/**
 * Full schema including cross-field rules. Re-validated inside the handler so the
 * constraints hold even when args bypass the SDK's schema-level parsing.
 */
const askHumanSchema = z.object(askHumanShape)
  .refine(
    (a) => a.taskType !== "MEDIA_VERIFICATION" || (a.images !== undefined && a.images.length > 0),
    { message: "MEDIA_VERIFICATION requires at least one image URL in images[]", path: ["images"] },
  )
  .refine(
    (a) => a.taskType !== "MULTIPLE_CHOICE" || a.choices !== undefined,
    { message: "MULTIPLE_CHOICE requires choices[]", path: ["choices"] },
  )
  .refine(
    (a) => a.taskType !== "MEDIA_VERIFICATION" || a.choices === undefined,
    { message: "choices must not be set for MEDIA_VERIFICATION", path: ["choices"] },
  )
  .refine(
    (a) => a.taskType === "MEDIA_VERIFICATION" || a.images === undefined,
    { message: "images may only be set for MEDIA_VERIFICATION tasks", path: ["images"] },
  );

export function registerAskHuman(
  server: McpServer,
  config: Config,
  l402Service: L402Service,
  client: AskAHumanClient,
): void {
  server.tool(
    "ask_human",
    "Submit a question for human verification and pay via Lightning Network. Returns immediately with a verificationId after payment succeeds. You must then poll check_verification with the returned verificationId to retrieve the human's answer. For MEDIA_VERIFICATION, supply one or more https image URLs in images[]; the human returns a free-form text answer about the images.",
    askHumanShape,
    async (rawArgs, extra) => {
      const startedAt = Date.now();
      // Re-validate including cross-field rules (taskType <-> images/choices, https-only URLs).
      const validation = askHumanSchema.safeParse(rawArgs);
      if (!validation.success) {
        return {
          content: [{ type: "text" as const, text: JSON.stringify({
            error: "VALIDATION_ERROR",
            message: validation.error.issues[0]?.message ?? "Invalid arguments",
          }) }],
        };
      }
      const args = validation.data;

      if (args.callbackUrl && config.allowedCallbackHosts.length > 0
        && !config.allowedCallbackHosts.includes(new URL(args.callbackUrl).hostname)) {
        return {
          content: [{ type: "text" as const, text: JSON.stringify({
            error: "VALIDATION_ERROR",
            message: "The operator does not allow callbackUrl to point to this host.",
          }) }],
        };
      }

      const taskType = args.taskType as TaskType;
      const taskData = {
        question: args.question,
        ...(args.context && { context: args.context }),
        ...(args.choices && { options: args.choices }),
        ...(args.images && { images: args.images }),
      };

      let earlier: PaymentRecord | undefined;
      try {
        earlier = l402Service.findUnreported({ agentId: config.agentId, taskType, taskData });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text" as const, text: JSON.stringify({
            error: "CREDENTIAL_STORE_UNAVAILABLE",
            message: `Nothing was paid, because the stored payments cannot be read: ${message}. Do not retry; report this to the operator.`,
          }) }],
        };
      }
      if (earlier) {
        return {
          content: [{ type: "text" as const, text: JSON.stringify({
            verificationId: earlier.verificationId,
            status: earlier.state === "PAID" ? "PENDING" : "PAYMENT_PENDING",
            taskType: args.taskType,
            resumed: true,
            message: "This question was already submitted by an earlier call whose verificationId was never used, so nothing was paid now. Call check_verification with this verificationId every 30-60 seconds until terminal is true. Only if you want a second, separately paid answer: call ask_human again after that first check.",
          }) }],
        };
      }

      // Pre-fetch server pricing to work out the offer and the highest acceptable invoice
      let offer: Offer | undefined;
      try {
        const pricing = await client.getPricing();
        const taskPricing = pricing.taskTypes.find((p) => p.id === args.taskType);
        if (!taskPricing) {
          return {
            content: [{ type: "text" as const, text: JSON.stringify({
              error: "UNKNOWN_TASK_TYPE",
              message: `Server does not support task type: ${args.taskType}`,
            }) }],
          };
        }
        offer = computeOffer(taskPricing, args.urgent, args.maxBudgetSats);
        if (!offer) {
          return {
            content: [{ type: "text" as const, text: JSON.stringify({
              error: "BUDGET_EXCEEDED",
              message: `Server requires ${minimumTotalSats(taskPricing, args.urgent)} sats for ${args.taskType} but maxBudgetSats is ${args.maxBudgetSats}. Increase your budget or omit maxBudgetSats to pay the server price.`,
            }) }],
          };
        }
        if (offer.maxInvoiceSats + MIN_ROUTING_FEE_SATS > config.maxSatsPerRequest) {
          return {
            content: [{ type: "text" as const, text: JSON.stringify({
              error: "SPEND_LIMIT_EXCEEDED",
              message: `This request could cost ${offer.maxInvoiceSats} sats plus up to ${MIN_ROUTING_FEE_SATS} sats routing fee, but the operator allows ${config.maxSatsPerRequest} sats per request. Nothing was paid. Only the operator can change this limit.`,
            }) }],
          };
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text" as const, text: JSON.stringify({
            error: "PRICING_FAILED",
            message: `Failed to fetch server pricing: ${message}`,
          }) }],
        };
      }

      // Build the verification request
      const req: CreateVerificationRequest = {
        agentId: config.agentId,
        taskType,
        taskData,
        amountSats: offer.offerSats,
        // The server charges its base price unless maxBudgetSats asks for more.
        ...((args.urgent || args.maxBudgetSats !== undefined) && { maxBudgetSats: offer.offerSats }),
        ...(args.maxWaitMinutes !== undefined && { maxWaitMinutes: args.maxWaitMinutes }),
        ...(args.callbackUrl !== undefined && { callbackUrl: args.callbackUrl }),
      };

      // Authenticate via L402 (get 402 challenge, pay invoice, get credentials)
      let payment: AuthenticationResult;
      try {
        payment = await l402Service.authenticate(req, offer.maxInvoiceSats, startedAt + PAYMENT_DEADLINE_MS, extra.signal);
      } catch (error) {
        const refused = error instanceof PaymentRefusedError;
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text" as const, text: JSON.stringify({
            error: refused ? error.code : "PAYMENT_FAILED",
            message: refused
              ? `Payment refused, nothing was paid: ${message}. Do not retry; report this to the operator.`
              : `Failed to complete L402 payment: ${message}`,
          }) }],
        };
      }

      if (payment.status === "PENDING") {
        return {
          content: [{ type: "text" as const, text: JSON.stringify({
            verificationId: payment.verificationId,
            status: "PAYMENT_PENDING",
            taskType: args.taskType,
            message: "The Lightning payment was sent but has not completed yet. Do NOT call ask_human again for this question: that would pay a second time. Call check_verification with this verificationId every 30-60 seconds; it reports whether the payment went through and then the result. Start now: the server only accepts the payment within an hour of this request.",
          }) }],
        };
      }

      const { credentials, amountSats } = payment;
      const verificationId = credentials.verificationId;

      // Submit the authenticated request
      try {
        await client.submitVerificationWithL402(
          req,
          credentials.macaroon,
          credentials.getPreimage(),
          Math.max(5_000, startedAt + SUBMISSION_DEADLINE_MS - Date.now()),
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text" as const, text: JSON.stringify({
            verificationId,
            error: "SUBMISSION_FAILED",
            message: `Payment succeeded but submission failed: ${message}. Do not call ask_human again; call check_verification with this verificationId, which also submits the paid task. Do so now: the server only accepts the payment within an hour of this request.`,
          }) }],
        };
      }

      // Return immediately -- the task is queued for human verification
      return {
        content: [{ type: "text" as const, text: JSON.stringify({
          verificationId,
          status: "PENDING",
          taskType: args.taskType,
          amountPaidSats: amountSats,
          message: "Task queued for human verification. Call check_verification with verificationId to poll for the result.",
          instructions: "Poll check_verification every 30-60 seconds until status is COMPLETED. The result will contain the human's answer.",
        }) }],
      };
    },
  );
}
