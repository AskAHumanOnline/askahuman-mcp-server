/**
 * Routes console output to stderr and applies LOG_LEVEL.
 * stdout is reserved for the MCP stdio JSON protocol: any other bytes written there
 * corrupt the message stream.
 */

import { LOG_LEVELS, type LogLevel } from './config.js';

export function configureLogging(level: LogLevel): void {
  const threshold = LOG_LEVELS.indexOf(level);
  const writer = (messageLevel: LogLevel) =>
    LOG_LEVELS.indexOf(messageLevel) < threshold
      ? () => {}
      : (...args: unknown[]) => {
          process.stderr.write(`[${messageLevel}] ${args.map(String).join(' ')}\n`);
        };
  console.debug = writer('debug');
  console.log = writer('info');
  console.info = writer('info');
  console.warn = writer('warn');
  console.error = writer('error');
}
