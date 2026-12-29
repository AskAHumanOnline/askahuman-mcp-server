/**
 * Unit tests for the ask_human tool.
 *
 * ask_human is fire-and-return: it prices, pays via L402, submits the request,
 * then returns immediately with status PENDING and a verificationId. Polling for
 * the human's answer is the job of the separate check_verification tool, so the
 * status-mapping / refund cases live in check-verification.test.ts, not here.
 */

import { registerAskHuman } from '../../src/tools/ask-human.js';
import { L402Credentials, type L402Service, PaymentRefusedError } from '../../src/services/l402-service.js';
import type { AskAHumanClient } from '../../src/services/askahuman-client.js';
import type { Config } from '../../src/config.js';
import { paymentRecord, testConfig, VERIFICATION_ID } from '../helpers.js';
import { createMockServer, parseToolResult, type ToolHandler } from './test-helpers.js';

function createMocks() {
  const l402Service = {
    authenticate: jest.fn(),
    findUnreported: jest.fn(),
  } as unknown as jest.Mocked<L402Service>;

  const client = {
    submitVerificationWithL402: jest.fn(),
    getVerification: jest.fn(),
    getPricing: jest.fn(),
  } as unknown as jest.Mocked<AskAHumanClient>;

  return { l402Service, client };
}

function setupTool(mocks: ReturnType<typeof createMocks>, config: Partial<Config> = {}): ToolHandler {
  const { server, getHandler } = createMockServer();
  registerAskHuman(
    server,
    testConfig(config),
    mocks.l402Service,
    mocks.client,
  );
  return getHandler();
}

const BASE_ARGS = {
  question: 'Is this spam?',
  taskType: 'BINARY_DECISION',
  urgent: false,
  maxWaitMinutes: 240,
};

/** Wire up authenticate + submit so the handler reaches its PENDING return. */
function mockPaidSubmission(mocks: ReturnType<typeof createMocks>, amountSats = 50, verificationId = 'vid-123') {
  mocks.l402Service.authenticate.mockResolvedValue({
    status: 'PAID',
    credentials: new L402Credentials('mac', 'preimage-hex', verificationId),
    amountSats,
  });
  mocks.client.submitVerificationWithL402.mockResolvedValue(undefined);
}

describe('ask_human tool', () => {
  let mocks: ReturnType<typeof createMocks>;
  let handler: ToolHandler;

  beforeEach(() => {
    mocks = createMocks();
    (mocks.client.getPricing as jest.Mock).mockResolvedValue({
      taskTypes: [
        {
          id: 'BINARY_DECISION',
          basePriceSats: 50,
          urgentPriceSats: 100,
          tierPricing: {},
        },
      ],
      urgentMultiplier: 2.0,
    });
    handler = setupTool(mocks);
  });

  it('happy path: prices -> pays -> submits -> returns PENDING', async () => {
    mockPaidSubmission(mocks);

    const result = await handler(BASE_ARGS);
    const parsed = parseToolResult(result) as Record<string, unknown>;

    expect(parsed.status).toBe('PENDING');
    expect(parsed.verificationId).toBe('vid-123');
    expect(parsed.taskType).toBe('BINARY_DECISION');
    expect(parsed.amountPaidSats).toBe(50);

    expect(mocks.client.submitVerificationWithL402).toHaveBeenCalledWith(
      expect.anything(), 'mac', 'preimage-hex', expect.any(Number),
    );
    expect(JSON.stringify(parsed)).not.toContain('preimage-hex');
  });

  it.each([
    ['PAID', 'PENDING'],
    ['PENDING', 'PAYMENT_PENDING'],
  ] as const)('returns an earlier %s payment that was never reported instead of paying again', async (state, status) => {
    mocks.l402Service.findUnreported.mockReturnValue(paymentRecord({ state }));
    const parsed = parseToolResult(await handler(BASE_ARGS));
    expect(parsed).toMatchObject({ status, resumed: true, verificationId: VERIFICATION_ID });
    expect(mocks.l402Service.authenticate).not.toHaveBeenCalled();
  });

  it('pays nothing when the stored payments cannot be read', async () => {
    mocks.l402Service.findUnreported.mockImplementation(() => { throw new Error('damaged'); });
    expect(parseToolResult(await handler(BASE_ARGS))).toMatchObject({ error: 'CREDENTIAL_STORE_UNAVAILABLE' });
    expect(mocks.l402Service.authenticate).not.toHaveBeenCalled();
  });

  it('returns UNKNOWN_TASK_TYPE when the server does not price the task type', async () => {
    (mocks.client.getPricing as jest.Mock).mockResolvedValue({
      taskTypes: [],
      urgentMultiplier: 2.0,
    });

    const result = await handler(BASE_ARGS);
    const parsed = parseToolResult(result) as Record<string, unknown>;

    expect(parsed.error).toBe('UNKNOWN_TASK_TYPE');
    expect(mocks.l402Service.authenticate).not.toHaveBeenCalled();
  });

  it('returns BUDGET_EXCEEDED when maxBudgetSats is below the server price', async () => {
    const result = await handler({ ...BASE_ARGS, maxBudgetSats: 10 });
    const parsed = parseToolResult(result) as Record<string, unknown>;

    expect(parsed.error).toBe('BUDGET_EXCEEDED');
    expect(parsed.message).toContain('50');
    expect(mocks.l402Service.authenticate).not.toHaveBeenCalled();
  });

  it('uses maxBudgetSats as the offer when above the server price', async () => {
    mockPaidSubmission(mocks, 120);

    const result = await handler({ ...BASE_ARGS, maxBudgetSats: 120 });
    const parsed = parseToolResult(result) as Record<string, unknown>;

    expect(parsed.amountPaidSats).toBe(120);
    const authCall = (mocks.l402Service.authenticate as jest.Mock).mock.calls[0][0] as Record<string, unknown>;
    expect(authCall.amountSats).toBe(120);
    expect(authCall.maxBudgetSats).toBe(120);
  });

  it('accepts an invoice up to the urgent price and reports what was really paid', async () => {
    mockPaidSubmission(mocks, 90);

    const result = await handler({ ...BASE_ARGS, urgent: true });
    const parsed = parseToolResult(result) as Record<string, unknown>;

    expect(parsed.amountPaidSats).toBe(90);
    expect(mocks.l402Service.authenticate.mock.calls[0][1]).toBe(100);
  });

  it.each([
    ['urgent without a budget', { urgent: true }, 100],
    ['urgent with a higher budget', { urgent: true, maxBudgetSats: 150 }, 150],
    ['a budget only', { maxBudgetSats: 60 }, 60],
    ['neither', {}, undefined],
  ])('tells the server to charge more than the base price only when asked to: %s', async (_name, args, expected) => {
    mockPaidSubmission(mocks);
    await handler({ ...BASE_ARGS, ...args });
    expect(mocks.l402Service.authenticate.mock.calls[0][0].maxBudgetSats).toBe(expected);
  });

  it('rejects an urgent question when the budget does not cover the urgent price', async () => {
    const result = await handler({ ...BASE_ARGS, urgent: true, maxBudgetSats: 99 });
    expect(parseToolResult(result)).toMatchObject({ error: 'BUDGET_EXCEEDED' });
    expect(mocks.l402Service.authenticate).not.toHaveBeenCalled();
  });

  it('sends up to 10 choices of a MULTIPLE_CHOICE question as options', async () => {
    mocks.client.getPricing.mockResolvedValue({
      taskTypes: [{ id: 'MULTIPLE_CHOICE', basePriceSats: 80, urgentPriceSats: 160, tierPricing: {} }],
      urgentMultiplier: 2.0,
    });
    mockPaidSubmission(mocks, 80);
    const choices = Array.from({ length: 10 }, (_, i) => `c${i}`);

    const result = await handler({ ...BASE_ARGS, taskType: 'MULTIPLE_CHOICE', choices });

    expect(parseToolResult(result)).toMatchObject({ status: 'PENDING', taskType: 'MULTIPLE_CHOICE' });
    expect(mocks.l402Service.authenticate.mock.calls[0][0].taskData).toEqual({ question: BASE_ARGS.question, options: choices });
  });

  it.each([
    ['no choices', undefined],
    ['an empty list', []],
    ['more than 10 choices', Array.from({ length: 11 }, (_, i) => `c${i}`)],
    ['a blank choice', ['a', '  ']],
  ])('rejects MULTIPLE_CHOICE with %s before asking for a price', async (_name, choices) => {
    const result = await handler({ ...BASE_ARGS, taskType: 'MULTIPLE_CHOICE', choices });
    expect(parseToolResult(result)).toMatchObject({ error: 'VALIDATION_ERROR' });
    expect(mocks.client.getPricing).not.toHaveBeenCalled();
  });

  it('gives the payment a deadline within the tool call timeout of MCP hosts', async () => {
    mockPaidSubmission(mocks);
    await handler(BASE_ARGS);
    expect(mocks.l402Service.authenticate.mock.calls[0][2]).toBeLessThanOrEqual(Date.now() + 45_000);
  });

  it('returns SPEND_LIMIT_EXCEEDED without contacting the server when the budget is above the operator limit', async () => {
    const result = await setupTool(mocks, { maxSatsPerRequest: 100 })({ ...BASE_ARGS, maxBudgetSats: 101 });
    expect(parseToolResult(result)).toMatchObject({ error: 'SPEND_LIMIT_EXCEEDED' });
    expect(mocks.l402Service.authenticate).not.toHaveBeenCalled();
  });

  it('tells the agent not to ask again while the payment is pending', async () => {
    mocks.l402Service.authenticate.mockResolvedValue({ status: 'PENDING', verificationId: 'vid-123' });

    const parsed = parseToolResult(await handler(BASE_ARGS)) as Record<string, unknown>;

    expect(parsed).toMatchObject({ status: 'PAYMENT_PENDING', verificationId: 'vid-123' });
    expect(parsed.message).toContain('Do NOT call ask_human again');
    expect(mocks.client.submitVerificationWithL402).not.toHaveBeenCalled();
  });

  it('passes on why a payment was refused', async () => {
    mocks.l402Service.authenticate.mockRejectedValue(new PaymentRefusedError('INVOICE_REJECTED', 'wrong invoice'));

    const parsed = parseToolResult(await handler(BASE_ARGS)) as Record<string, unknown>;

    expect(parsed.error).toBe('INVOICE_REJECTED');
    expect(parsed.message).toContain('nothing was paid: wrong invoice');
  });

  it('rejects an http:// callbackUrl', async () => {
    const result = await handler({ ...BASE_ARGS, callbackUrl: 'http://example.com/cb' });
    expect(parseToolResult(result)).toMatchObject({ error: 'VALIDATION_ERROR' });
  });

  it('restricts callbackUrl to the allowed hosts', async () => {
    mockPaidSubmission(mocks);
    const restricted = setupTool(mocks, { allowedCallbackHosts: ['hooks.example.com'] });

    const refused = await restricted({ ...BASE_ARGS, callbackUrl: 'https://hooks.example.com.evil.test/cb' });
    expect(parseToolResult(refused)).toMatchObject({ error: 'VALIDATION_ERROR' });
    expect(mocks.l402Service.authenticate).not.toHaveBeenCalled();

    const accepted = await restricted({ ...BASE_ARGS, callbackUrl: 'https://HOOKS.example.com/cb' });
    expect(parseToolResult(accepted)).toMatchObject({ status: 'PENDING' });
  });

  it('returns PRICING_FAILED when pricing lookup throws', async () => {
    (mocks.client.getPricing as jest.Mock).mockRejectedValue(new Error('pricing down'));

    const result = await handler(BASE_ARGS);
    const parsed = parseToolResult(result) as Record<string, unknown>;

    expect(parsed.error).toBe('PRICING_FAILED');
    expect(parsed.message).toContain('pricing down');
    expect(mocks.l402Service.authenticate).not.toHaveBeenCalled();
  });

  it('returns PAYMENT_FAILED when authentication fails', async () => {
    (mocks.l402Service.authenticate as jest.Mock).mockRejectedValue(
      new Error('no route found'),
    );

    const result = await handler(BASE_ARGS);
    const parsed = parseToolResult(result) as Record<string, unknown>;

    expect(parsed.error).toBe('PAYMENT_FAILED');
    expect(parsed.message).toContain('no route found');
  });

  it('returns SUBMISSION_FAILED when L402 submission fails after payment', async () => {
    mockPaidSubmission(mocks);
    (mocks.client.submitVerificationWithL402 as jest.Mock).mockRejectedValue(
      new Error('server error'),
    );

    const result = await handler(BASE_ARGS);
    const parsed = parseToolResult(result) as Record<string, unknown>;

    expect(parsed.error).toBe('SUBMISSION_FAILED');
    expect(parsed.verificationId).toBe('vid-123');
    expect(parsed.message).toContain('server error');
  });

  it('includes optional fields in the request when provided', async () => {
    mockPaidSubmission(mocks);

    const result = await handler({
      ...BASE_ARGS, // BINARY_DECISION (priced in beforeEach)
      context: 'some context',
      choices: ['a', 'b'],
      callbackUrl: 'https://example.com/cb',
      maxBudgetSats: 100,
    });
    const parsed = parseToolResult(result) as Record<string, unknown>;
    expect(parsed.status).toBe('PENDING');

    // The request was built with the optional fields wired through
    const authCall = (mocks.l402Service.authenticate as jest.Mock).mock.calls[0][0] as Record<string, unknown>;
    expect(authCall.maxBudgetSats).toBe(100);
    expect(authCall.callbackUrl).toBe('https://example.com/cb');
    expect((authCall.taskData as Record<string, unknown>).context).toBe('some context');
    expect(authCall.taskData).toMatchObject({ options: ['a', 'b'] });
    expect(authCall.taskData).not.toHaveProperty('choices');
  });

  it('accepts MEDIA_VERIFICATION with images[] and wires them into the request body', async () => {
    (mocks.client.getPricing as jest.Mock).mockResolvedValue({
      taskTypes: [
        {
          id: 'MEDIA_VERIFICATION',
          displayName: 'Media Verification',
          description: 'Verify images, free-form answer',
          basePriceSats: 80,
          urgentPriceSats: 160,
          tierPricing: {},
        },
      ],
      urgentMultiplier: 2.0,
    });

    mockPaidSubmission(mocks, 80, 'vid-media');

    const images = ['https://example.com/a.jpg', 'https://example.com/b.png'];
    const result = await handler({
      question: 'What is in these images?',
      taskType: 'MEDIA_VERIFICATION',
      urgent: false,
      maxWaitMinutes: 240,
      images,
    });
    const parsed = parseToolResult(result) as Record<string, unknown>;

    expect(parsed.status).toBe('PENDING');
    expect(parsed.verificationId).toBe('vid-media');
    expect(parsed.taskType).toBe('MEDIA_VERIFICATION');

    // Images flow into taskData, mirroring how choices are wired
    const authCall = (mocks.l402Service.authenticate as jest.Mock).mock.calls[0][0] as Record<string, unknown>;
    expect(authCall.taskType).toBe('MEDIA_VERIFICATION');
    expect((authCall.taskData as Record<string, unknown>).images).toEqual(images);
  });

  it('rejects MEDIA_VERIFICATION without images', async () => {
    const result = await handler({
      question: 'What is in the image?',
      taskType: 'MEDIA_VERIFICATION',
      urgent: false,
      maxWaitMinutes: 240,
    });
    const parsed = parseToolResult(result) as Record<string, unknown>;

    expect(parsed.error).toBe('VALIDATION_ERROR');
    // Validation runs before any pricing/payment work
    expect(mocks.client.getPricing).not.toHaveBeenCalled();
    expect(mocks.l402Service.authenticate).not.toHaveBeenCalled();
  });

  it('rejects http:// image URLs (https only)', async () => {
    const result = await handler({
      question: 'What is in the image?',
      taskType: 'MEDIA_VERIFICATION',
      urgent: false,
      maxWaitMinutes: 240,
      images: ['http://example.com/insecure.jpg'],
    });
    const parsed = parseToolResult(result) as Record<string, unknown>;

    expect(parsed.error).toBe('VALIDATION_ERROR');
    expect(mocks.l402Service.authenticate).not.toHaveBeenCalled();
  });

  it('rejects images[] supplied for a non-MEDIA task type', async () => {
    const result = await handler({
      ...BASE_ARGS, // BINARY_DECISION
      images: ['https://example.com/a.jpg'],
    });
    const parsed = parseToolResult(result) as Record<string, unknown>;

    expect(parsed.error).toBe('VALIDATION_ERROR');
    expect(mocks.l402Service.authenticate).not.toHaveBeenCalled();
  });

  it('rejects choices[] supplied together with MEDIA_VERIFICATION', async () => {
    const result = await handler({
      question: 'What is in the image?',
      taskType: 'MEDIA_VERIFICATION',
      urgent: false,
      maxWaitMinutes: 240,
      images: ['https://example.com/a.jpg'],
      choices: ['cat', 'dog'],
    });
    const parsed = parseToolResult(result) as Record<string, unknown>;

    expect(parsed.error).toBe('VALIDATION_ERROR');
    expect(mocks.l402Service.authenticate).not.toHaveBeenCalled();
  });
});
