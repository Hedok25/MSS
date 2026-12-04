/**
 * Pino logger, configured once and shared across the service.
 *
 * Every log line is structured JSON with: time, level, pid, requestId
 * (set by the Fastify request hook), and a stable `module` field.
 */
import pino from 'pino';
import { config, isDev } from '../../config/index.js';

const transport = isDev || config.LOG_PRETTY
  ? pino.transport({
      target: 'pino-pretty',
      options: { colorize: true, translateTime: 'SYS:standard', ignore: 'pid,hostname' },
    })
  : undefined;

export const logger = pino(
  {
    level: config.LOG_LEVEL,
    base: { pid: process.pid },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: [
        'password',
        'password_hash',
        'token',
        'token_hash',
        'refresh_token',
        'access_token',
        'jwt',
        'req.headers.authorization',
        '*.password',
        '*.token',
      ],
      censor: '[REDACTED]',
    },
  },
  transport,
);

export type Logger = typeof logger;

/** A child logger that tags every line with a module name. */
export function moduleLogger(name: string): Logger {
  return logger.child({ module: name });
}
