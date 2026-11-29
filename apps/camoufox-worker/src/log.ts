import { type Logger, systemClock } from '@gmt/core';

/**
 * A Logger for the command line: one JSON line on stderr per call (host names only, never a URL), each led by its
 * `time` (an ISO instant from `now`) and `level`. Info lines (the server's one line per request) print always; debug
 * lines (a refused path without its query, never a URL) only when `debug` is on: CAMOUFOX_LOG_DEBUG=true in
 * worker.env. A logged field named `time`, `level` or `msg` never replaces the line's own.
 */
export function stderrLog(
  err: (line: string) => void,
  debug = false,
  now: () => string = () => systemClock.now(),
): Logger {
  const line = (level: 'debug' | 'info' | 'warn' | 'error', o: object, msg: string | undefined): void => {
    const stamp = { time: now(), level, msg };
    // why: the first object fixes the key order (time, level, msg first); the last makes the stamp win over `o`
    err(JSON.stringify(Object.assign({ ...stamp }, o, stamp)));
  };
  const log: Logger = {
    debug: (o, msg) => {
      if (debug) line('debug', o, msg);
    },
    info: (o, msg) => line('info', o, msg),
    warn: (o, msg) => line('warn', o, msg),
    error: (o, msg) => line('error', o, msg),
    child: () => log,
  };
  return log;
}

/** True when worker.env asks for debug lines (CAMOUFOX_LOG_DEBUG=true); off by default. */
export function debugLogging(env: Readonly<Record<string, string | undefined>>): boolean {
  return env.CAMOUFOX_LOG_DEBUG === 'true';
}
