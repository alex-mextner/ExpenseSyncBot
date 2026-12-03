// Pino logger factory with one redaction boundary for every serialized record.
import { hostname } from 'node:os';
import pino from 'pino';
import { createLogSanitizer } from './log-sanitizer';

const service = 'expense-sync-bot';
const environment = process.env.NODE_ENV ?? 'production';
const sanitizer = createLogSanitizer(JSON.parse, service);

export const logger = pino({
  level:
    process.env['LOG_LEVEL'] ||
    (environment === 'test' ? 'silent' : environment === 'production' ? 'info' : 'debug'),
  base: {
    service,
    environment,
    pid: process.pid,
    hostname: hostname(),
    ...(process.env['BUILD_SHA'] && { version: process.env['BUILD_SHA'] }),
  },
  serializers: { err: pino.stdSerializers.errWithCause, error: pino.stdSerializers.errWithCause },
  hooks: { streamWrite: sanitizer.line },
  ...(environment === 'development' && process.stdout.isTTY
    ? {
        transport: {
          target: 'pino-pretty',
          options: { colorize: true, translateTime: 'SYS:HH:mm:ss' },
        },
      }
    : {}),
});

export function createLogger(module: string): pino.Logger {
  return logger.child({ module });
}
