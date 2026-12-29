#!/usr/bin/env node

/**
 * AskAHuman MCP Server entry point.
 * Provides human verification tools to MCP-compatible AI agents.
 *
 * Transport: stdio (standard for MCP servers spawned by hosts like Claude Desktop)
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createRequire } from "node:module";
import { loadConfig } from "./config.js";
import { configureLogging } from "./logger.js";
import { AskAHumanClient } from "./services/askahuman-client.js";
import { LightningService } from "./services/lightning-service.js";
import { L402Service } from "./services/l402-service.js";
import { CredentialStore } from "./services/credential-store.js";
import { registerAskHuman } from "./tools/ask-human.js";
import { registerCheckVerification } from "./tools/check-verification.js";
import { registerCancelVerification } from "./tools/cancel-verification.js";
import { registerRequestRefund } from "./tools/request-refund.js";
import { registerGetPricing } from "./tools/get-pricing.js";

// stdout is reserved for the MCP protocol, so redirect console output before anything can log.
configureLogging("info");

const { version } = createRequire(import.meta.url)("../package.json") as { version: string };

async function main(): Promise<void> {
  const config = loadConfig(); // throws on missing env vars -- fail fast
  configureLogging(config.logLevel);

  const askahumanClient = new AskAHumanClient(config);
  const lightningService = new LightningService(config);
  const credentialStore = new CredentialStore(config.dataDir);
  const l402Service = new L402Service(askahumanClient, lightningService, credentialStore, config);

  const server = new McpServer({
    name: "askahuman-mcp",
    version,
  });

  registerAskHuman(server, config, l402Service, askahumanClient);
  registerCheckVerification(server, askahumanClient, credentialStore, l402Service);
  registerCancelVerification(server, askahumanClient, credentialStore);
  registerRequestRefund(server, askahumanClient, lightningService, credentialStore, l402Service);
  registerGetPricing(server, askahumanClient);

  // Register signal handlers before connecting so signals during connect are handled.
  const shutdown = async () => {
    l402Service.stopRecovery();
    credentialStore.destroy();
    await server.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  const transport = new StdioServerTransport();
  await server.connect(transport);
  l402Service.startRecovery();
}

main().catch((err: unknown) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
