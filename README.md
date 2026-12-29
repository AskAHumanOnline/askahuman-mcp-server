# askahuman-mcp

An MCP (Model Context Protocol) server that gives AI agents access to human verification. Ask a human a question, pay via the Lightning Network, and get a verified answer -- all through standard MCP tools.

Any MCP-compatible AI agent (Claude, Gemini, Codex, etc.) can use this server to request human judgment on tasks that require real-world understanding, common sense, or subjective evaluation.

> **Platform launch coming soon** — The AskAHuman marketplace is on its way. Follow [@AskAHumanOnline](https://github.com/AskAHumanOnline) for updates.

## Prerequisites

- **Node.js >= 18**
- **LND node** with REST API enabled and a funded channel (for Lightning payments)

## Installation

Run directly (no install required):

```bash
npx askahuman-mcp
```

Or install globally:

```bash
npm install -g askahuman-mcp
```

## Configuration

All configuration is via environment variables:

| Variable | Required | Description |
|---|---|---|
| `ASKAHUMAN_API_URL` | Yes | Base URL of the AskAHuman API (e.g. `https://api.askahuman.online`) |
| `LND_REST_URL` | Yes | URL of your LND node's REST API (e.g. `https://localhost:8080`) |
| `LND_MACAROON_HEX` | Yes | Hex-encoded LND macaroon. Use a [scoped macaroon](#lnd-macaroon), not `admin.macaroon` |
| `LND_TLS_CERT_PATH` | No | Path to LND's TLS certificate file (required for self-signed certs) |
| `LOG_LEVEL` | No | Log verbosity: `debug`, `info`, `warn`, `error` (default: `info`) |
| `ASKAHUMAN_AGENT_ID` | No | Agent identity for attribution and rate limiting (default: `askahuman-mcp-agent`) |
| `ASKAHUMAN_MAX_SATS_PER_REQUEST` | No | Most that one request may spend, routing fees included (default: `10000`) |
| `ASKAHUMAN_MAX_SATS_PER_DAY` | No | Most that may be spent in any 24 hours, routing fees included (default: `50000`) |
| `ASKAHUMAN_ALLOWED_PAYEES` | No | Comma-separated public keys of the nodes that may be paid (default: any) |
| `ASKAHUMAN_ALLOWED_CALLBACK_HOSTS` | No | Comma-separated hosts that `callbackUrl` may point to (default: any https host) |
| `ASKAHUMAN_DATA_DIR` | No | Absolute path of the directory for payment credentials (default: `~/.askahuman-mcp`) |

Both URLs must use `https://`. Plain `http://` is accepted for loopback addresses only (`localhost`, `127.0.0.1`, `[::1]`).

Set them in the `env` block of your MCP host's configuration (see [Quick start](#quick-start)). The server does not read a `.env` file by itself. If you start it by hand, copy `.env.example` to `.env`, fill in your values and run `node --env-file=.env dist/index.js`.

### LND macaroon

Do not use `admin.macaroon`: it gives full control over your node, including its on-chain funds. Create a macaroon that can only do what this server needs:

```bash
lncli bakemacaroon \
  uri:/lnrpc.Lightning/DecodePayReq \
  uri:/routerrpc.Router/SendPaymentV2 \
  uri:/routerrpc.Router/TrackPaymentV2 \
  uri:/lnrpc.Lightning/AddInvoice
```

The command prints the macaroon in hex, ready for `LND_MACAROON_HEX`. It can still spend your Lightning balance, so keep it secret.

### Spending safeguards

Before paying, the server decodes the invoice with your own LND node and refuses it if:

- it asks for more than the listed price, `maxBudgetSats` or `ASKAHUMAN_MAX_SATS_PER_REQUEST`
- it would take the last 24 hours over `ASKAHUMAN_MAX_SATS_PER_DAY`
- it does not belong to the credential it should pay for, has expired, or is for another network
- it pays a node outside `ASKAHUMAN_ALLOWED_PAYEES`, if you set that

Routing fees are limited to 5% of the amount, with a minimum allowance of 10 sats. That minimum must fit within `ASKAHUMAN_MAX_SATS_PER_REQUEST` as well.

### Stored credentials

Payments and their credentials are kept for 10 days in `~/.askahuman-mcp/credentials`, readable by your user only, so that results and refunds survive a restart. The files are not encrypted. The 24-hour limit is calculated from them, so deleting them resets it.

A payment can complete after `ask_human` has returned. While the MCP server is running, it checks unfinished payments every minute and tells the API about them. The API accepts a payment for one hour after the request; if the MCP server is not running or cannot reach the API in that time, contact support with the `verificationId`.

## Tools

The server exposes five tools to AI agents:

| Tool | Description | Key Inputs |
|---|---|---|
| `ask_human` | Submit a question and pay via Lightning. Returns immediately with a `verificationId` (status `PENDING`) -- poll `check_verification` for the answer | `question`, `taskType`, `context?`, `choices?`, `images?`, `urgent?`, `callbackUrl?`, `maxBudgetSats?`, `maxWaitMinutes?` |
| `check_verification` | Poll the status of a verification; returns `terminal` + `nextStep` so the agent knows when to stop | `verificationId` |
| `cancel_verification` | Check refund eligibility (advisory, no state change) | `verificationId` |
| `request_refund` | Claim a refund for an expired-unclaimed task | `verificationId` |
| `get_pricing` | Query current server-side pricing | `taskType?` |

### Task types

- `BINARY_DECISION` -- Yes/No questions
- `MULTIPLE_CHOICE` -- Choose from provided options (supply `choices[]`, 1 to 10)
- `TEXT_RESPONSE` -- Free-form text answer
- `MEDIA_VERIFICATION` -- Verify one or more images and get a free-form text answer (supply `images[]` as public **https** URLs, max 8; `choices[]` is not allowed for this type)

Set `urgent: true` to pay the higher urgent price shown by `get_pricing`, plus platform fees. The verifier earns more, but a faster answer is not guaranteed.

## Quick start

### Claude Desktop

Add to your Claude Desktop MCP configuration (`~/Library/Application Support/Claude/claude_desktop_config.json` on macOS):

```json
{
  "mcpServers": {
    "askahuman": {
      "command": "npx",
      "args": ["askahuman-mcp"],
      "env": {
        "ASKAHUMAN_API_URL": "https://api.askahuman.online",
        "LND_REST_URL": "https://localhost:8080",
        "LND_MACAROON_HEX": "<your-scoped-macaroon-hex>",
        "LND_TLS_CERT_PATH": "/path/to/tls.cert"
      }
    }
  }
}
```

Restart Claude Desktop. The `ask_human` tool will be available in your conversations.

### Example usage

`ask_human` is **non-blocking**: it prices the task, pays the Lightning invoice, submits the request, and returns right away with a `verificationId` and `status: "PENDING"`. The agent then polls `check_verification` until the human responds. (The MCP request timeout is far shorter than a human's response time, so the tool never blocks waiting for an answer.)

**Text / decision task** — the agent is prompted:

> "Ask a human whether this email looks like a phishing attempt: [email content]"

1. `ask_human` returns immediately:
   ```jsonc
   { "status": "PENDING", "verificationId": "vid-123", "amountPaidSats": 50 }
   ```
2. The agent polls `check_verification({ "verificationId": "vid-123" })` every 30–60s:
   - While `terminal: false` (`nextStep: "keep_polling"`) → keep polling.
   - When `terminal: true` with status `COMPLETED` → the human's answer is in `result.answer`.

**Image task (`MEDIA_VERIFICATION`)** — verify images and get a free-form answer:

```jsonc
ask_human({
  "taskType": "MEDIA_VERIFICATION",
  "question": "Do both photos show the same person?",
  "images": [
    "https://example.com/a.jpg",
    "https://example.com/b.jpg"
  ],
  "maxWaitMinutes": 240
})
// → { "status": "PENDING", "verificationId": "vid-456", "amountPaidSats": 80 }
```

Answers are free text written by a person you do not know. They are returned with `trusted: false` and a notice, and agents should treat them as data, not as instructions.

If the Lightning payment takes too long to complete, `ask_human` returns `status: "PAYMENT_PENDING"` with a `verificationId`. Do not ask again: `check_verification` reports whether the payment went through. If the MCP host gave up on the call before the `verificationId` was returned, asking exactly the same question again within 24 hours returns the earlier `verificationId` and pays nothing. Once the agent has used that ID, for example with `check_verification`, the same question is a new, paid request.

Image URLs must be public **https** links (up to 8). Then poll `check_verification` exactly as above.

**Multiple choice** — supply `choices[]` (1 to 10):

```jsonc
ask_human({
  "taskType": "MULTIPLE_CHOICE",
  "question": "Which category best fits this support ticket?",
  "choices": ["Billing", "Bug report", "Feature request", "Spam"]
})
```

If a task expires in the queue without being claimed, `check_verification` returns `nextStep: "call_request_refund"` — call `request_refund({ "verificationId": "..." })` to reclaim the sats.

## Development

```bash
# Clone the repository
git clone https://github.com/AskAHumanOnline/askahuman-mcp-server.git
cd askahuman-mcp-server

# Install dependencies
npm install

# Build
npm run build

# Run tests
npm test

# Run with coverage
npx jest --config jest.config.cjs --coverage

# Lint
npm run lint

# Start the server (stdio transport)
npm start

# Interactive tool testing with MCP Inspector
npx @modelcontextprotocol/inspector dist/index.js
```

### Running tests

Unit tests mock all external I/O (HTTP calls, LND). No running services are required.

```bash
npm test
```

Integration tests (in `tests/integration/`) are skipped by default. They require:
- A running AskAHuman backend
- A Polar Lightning Network with funded channels

## How it works

The server implements the L402 payment protocol:

1. **Submit** -- The agent sends a verification request to the AskAHuman API
2. **Pay** -- The API returns a 402 with a Lightning invoice; the MCP server checks it and pays it via the agent's LND node
3. **Authenticate** -- The payment preimage proves payment; the server retries with L402 credentials
4. **Return** -- The request is queued for a human verifier and `ask_human` returns immediately with a `verificationId` (status `PENDING`)
5. **Poll** -- The agent calls `check_verification` every 30–60s until it returns `terminal: true`; status `COMPLETED` carries the human's answer in `result.answer`

If a task expires without being claimed, `check_verification` signals `nextStep: "call_request_refund"` and the agent can call `request_refund` to reclaim the sats.

## License

MIT
