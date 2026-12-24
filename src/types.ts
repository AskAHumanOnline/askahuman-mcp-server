/**
 * Shared TypeScript types for the MCP server.
 */

export enum VerificationStatus {
  PENDING_PAYMENT = 'PENDING_PAYMENT',
  PAYMENT_RECEIVED = 'PAYMENT_RECEIVED',
  IN_QUEUE = 'IN_QUEUE',
  ASSIGNED = 'ASSIGNED',
  ESCALATED = 'ESCALATED',
  COMPLETED = 'COMPLETED',
  EXPIRED = 'EXPIRED',
  CANCELLED = 'CANCELLED',
  EXPIRED_UNCLAIMED = 'EXPIRED_UNCLAIMED',
  REFUND_PENDING = 'REFUND_PENDING',
  REFUNDED = 'REFUNDED',
}

export enum TaskType {
  BINARY_DECISION = 'BINARY_DECISION',
  MULTIPLE_CHOICE = 'MULTIPLE_CHOICE',
  TEXT_RESPONSE = 'TEXT_RESPONSE',
  MEDIA_VERIFICATION = 'MEDIA_VERIFICATION',
}

export interface CreateVerificationRequest {
  agentId: string;
  taskType: TaskType;
  taskData: {
    question: string;
    context?: string;
    choices?: string[];
    images?: string[];
  };
  amountSats?: number;
  callbackUrl?: string;
  maxWaitMinutes?: number;
  maxBudgetSats?: number;
}

export interface PaymentChallenge {
  verificationId: string;
  macaroon: string;
  invoice: string;
}
