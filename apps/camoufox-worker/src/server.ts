import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  ANSWER_STATUS,
  APP_INSTANCE_HEADER,
  AWAKE_ENDPOINT_PATH,
  type AwakeAnswer,
  awakeRequestSchema,
  FLIGHT_LIST_ENDPOINT_PATH,
  type FlightsRequest,
  flightsRequestSchema,
  GOOGLE_CONTACTED_HEADER,
  type Logger,
  type PageRequest,
  pageRequestSchema,
  type Secret,
  WORKER_KEY_HEADER,
  type WorkerAnswer,
  type WorkerStatus,
} from '@gmt/core';
import type { PageResult } from './session.js';

/**
 * The worker's HTTP API (brief §6; spec §2; decision 69; SEC-012, TS-15): `POST /v1/page` (a list or grid page),
 * `POST /v1/flights` (spec revision 55 §2: a flights page, mode `flights` only), `POST /v1/awake` (spec §2 "The
 * keep-awake lease": `{ seconds }`, 0 releasing; it loads no page) and `GET /v1/status`. It binds
 * 127.0.0.1 only (Docker Desktop forwards host.docker.internal to it). Every request carries `x-gmt-worker-key`, compared in constant time over
 * equal-length buffers; a missing, mismatched or wrong-length key is 401 with no body. Every answer states
 * `x-gmt-google-contacted`. One JSON log line per request: route, status, answer kind, duration (a browser error adds
 * its stage and URL-free detail, a not-ready page its elapsed time); never the key or a cookie.
 */
export const BIND_HOST = '127.0.0.1';
/** The most of a browser error's detail one log line keeps. */
export const DETAIL_LOG_CHARS = 200;
// why: a request names the search's other chosen airports too (spec §2 "Airport names"), up to eight a side, each name
// up to 120 characters of up to 3 UTF-8 bytes
export const MAX_BODY_BYTES = 16_384;

export interface ServerDeps {
  key: Secret;
  log: Logger;
  page(req: PageRequest | FlightsRequest): Promise<PageResult>;
  status(): Promise<WorkerStatus>;
  /** Spec §2 "The keep-awake lease": starts or renews the lease for `seconds` (0 releases it); what is held now. */
  awake(seconds: number): AwakeAnswer;
  /** Called after an answer whose result was fatal (the cool-down store failed): main exits 70. */
  onFatal(): void;
  /** Decision 82: each authorised request's APP_INSTANCE_HEADER, for the calendar month's count of calling apps. */
  seen?(appInstance: string): void;
  now(): number;
}

function keyOk(given: string | string[] | undefined, key: Secret): boolean {
  if (typeof given !== 'string') return false;
  const a = Buffer.from(given);
  const b = Buffer.from(key.reveal());
  // why: timingSafeEqual needs equal lengths; a length mismatch is refused without comparing contents.
  return a.length === b.length && timingSafeEqual(a, b);
}

function send(
  res: ServerResponse,
  status: number,
  body: unknown,
  contacted: boolean,
  extra: Record<string, string> = {},
): void {
  const text = body === undefined ? '' : JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    [GOOGLE_CONTACTED_HEADER]: contacted ? '1' : '0',
    ...extra,
  });
  res.end(text);
}

/** Reads at most MAX_BODY_BYTES; null when the body is larger. */
function readBody(req: IncomingMessage): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) over = true;
      else chunks.push(c);
    });
    req.on('end', () => resolve(over ? null : Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** A JSON request body, or undefined when it is over the cap, not JSON, or not sent as application/json. */
async function jsonBody(req: IncomingMessage): Promise<unknown> {
  const type = req.headers['content-type'] ?? '';
  const body = await readBody(req);
  try {
    return body === null || !/^application\/json\b/.test(type) ? undefined : JSON.parse(body);
  } catch {
    return undefined;
  }
}

export function createWorkerServer(d: ServerDeps): Server {
  return createServer((req, res) => {
    const started = d.now();
    const route = `${req.method ?? '?'} ${(req.url ?? '').split('?')[0]}`;
    const done = (status: number, kind: string): void =>
      d.log.info({ route, status, kind, durationMs: d.now() - started }, 'worker request');
    // why: run 2a90d50b (2026-11-28) lost 165 cells to `browser-error:read` with nothing in this log to say why: a
    // failed page's line is a warning naming its stage and its detail (URL-free, session.ts; cut to DETAIL_LOG_CHARS
    // here, since a cool-down store's detail is prefixed after session.ts's own cut), a not-ready page's its elapsed time
    const answered = (status: number, a: WorkerAnswer): void => {
      const line = { route, status, kind: a.kind, durationMs: d.now() - started };
      if (a.kind === 'browser-error')
        d.log.warn(
          { ...line, stage: a.stage, detail: a.detail.slice(0, DETAIL_LOG_CHARS) },
          'worker request',
        );
      else if (a.kind === 'not-ready') d.log.warn({ ...line, elapsedMs: a.elapsedMs }, 'worker request');
      else d.log.info(line, 'worker request');
    };
    // why: fix round 1 (arch M8): once the page handler ran, a 500 cannot say Google was not contacted
    let pageCalled = false;
    void (async () => {
      if (!keyOk(req.headers[WORKER_KEY_HEADER], d.key)) {
        send(res, 401, undefined, false);
        return done(401, 'unauthorised');
      }
      const instance = req.headers[APP_INSTANCE_HEADER];
      if (typeof instance === 'string') d.seen?.(instance);
      if (route === 'GET /v1/status') {
        send(res, 200, await d.status(), false);
        return done(200, 'status');
      }
      const badRequest = (): void => {
        send(res, 400, { kind: 'bad-request' }, false);
        done(400, 'bad-request');
      };
      // why: spec §2 "The keep-awake lease": the lease route loads no page, under the same key and body cap
      if (route === `POST ${AWAKE_ENDPOINT_PATH}`) {
        const a = awakeRequestSchema.safeParse(await jsonBody(req));
        if (!a.success) return badRequest();
        send(res, 200, d.awake(a.data.seconds), false);
        return done(200, 'awake');
      }
      // why: spec rev 55 §2: each page route admits only its own requests, so /v1/page never reads a flights page
      // and /v1/flights reads nothing else, both under the one body cap
      const schema =
        route === 'POST /v1/page'
          ? pageRequestSchema
          : route === `POST ${FLIGHT_LIST_ENDPOINT_PATH}`
            ? flightsRequestSchema
            : null;
      if (schema === null) {
        send(res, 404, undefined, false);
        return done(404, 'not-found');
      }
      const r = schema.safeParse(await jsonBody(req));
      if (!r.success) return badRequest();
      pageCalled = true;
      const result = await d.page(r.data);
      // why: spec §2 rev 34: a grid page asking for more scrolls than this worker allows is refused, nothing loaded
      if (result.rejected === true) {
        send(res, 400, { kind: 'bad-request' }, false);
        return done(400, 'bad-request');
      }
      const status = ANSWER_STATUS[result.answer.kind];
      const extra: Record<string, string> =
        result.answer.kind === 'spacing' ? { 'retry-after': String(result.answer.retryAfterSeconds) } : {};
      send(res, status, result.answer, result.googleContacted, extra);
      answered(status, result.answer);
      if (result.fatal === true) d.onFatal();
    })().catch((e: unknown) => {
      d.log.error({ route, error: e instanceof Error ? e.name : 'unknown' }, 'worker request failed');
      if (!res.headersSent) send(res, 500, undefined, pageCalled);
      else res.end();
    });
  });
}

/** The listening port of a TCP server, narrowed with a guard (never a cast). */
export function portOf(server: Server): number {
  const a = server.address();
  if (a === null || typeof a === 'string') throw new Error('server not listening on TCP');
  return a.port;
}
