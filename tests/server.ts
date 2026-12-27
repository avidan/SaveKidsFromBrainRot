// The real Worker on an in-memory SQLite, with the outside world faked.
import { DatabaseSync } from 'node:sqlite';
import schemaSql from '../backend/schema.sql';
import app from '../backend/src/index';

class Statement {
  private args: unknown[] = [];
  constructor(
    private db: DatabaseSync,
    private sql: string,
  ) {}
  bind(...args: unknown[]) {
    const s = new Statement(this.db, this.sql);
    s.args = args;
    return s;
  }
  private get params() {
    return this.args as Array<string | number | null>;
  }
  async first<T>() {
    return (this.db.prepare(this.sql).get(...this.params) ?? null) as T | null;
  }
  async all<T>() {
    return { results: this.db.prepare(this.sql).all(...this.params) as T[] };
  }
  async run() {
    return { meta: { changes: Number(this.db.prepare(this.sql).run(...this.params).changes) } };
  }
}

export interface ClaudeCall {
  system: string;
  prompt: string;
  body: Record<string, any>;
}

/**
 * `prepare` sets up the database; default is the full schema. The Worker only
 * bootstraps or upgrades a database once per process, so tests of that live in
 * files of their own.
 */
export function startServer(prepare: (db: DatabaseSync) => void = (db) => db.exec(schemaSql)) {
  const db = new DatabaseSync(':memory:');
  prepare(db);
  const env = {
    DB: {
      prepare: (sql: string) => new Statement(db, sql),
      // All or nothing, like D1.
      async batch(list: Statement[]) {
        db.exec('BEGIN');
        try {
          for (const s of list) await s.run();
          db.exec('COMMIT');
        } catch (e) {
          db.exec('ROLLBACK');
          throw e;
        }
      },
    },
    ANTHROPIC_API_KEY: 'test-key',
  };
  const background: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void background.push(p), passThroughOnException() {} };

  const state = {
    db,
    online: true,
    /** What the fake Claude answers; throw or return a number for an HTTP error. */
    claude: ((_call: ClaudeCall) => ({ decision: 'allow', category: 'other', confidence: 0.9, reason: 'Fine' })) as (
      call: ClaudeCall,
    ) => unknown,
    claudeCalls: [] as ClaudeCall[],
    /** Front pages by hostname; missing = unreachable. */
    pages: {} as Record<string, string>,
    pushes: [] as string[],
    requests: [] as Array<{ path: string; body: any }>,
    async call<T = any>(path: string, init: { method?: string; token?: string; body?: unknown } = {}) {
      const res = await app.request(
        path,
        {
          method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
          headers: {
            'content-type': 'application/json',
            ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
          },
          body: init.body === undefined ? undefined : JSON.stringify(init.body),
        },
        env as any,
        ctx as any,
      );
      await Promise.all(background.splice(0));
      return { status: res.status, body: (await res.json()) as T };
    },
  };

  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = new URL(String(input?.url ?? input));
    if (url.hostname === 'family.example') {
      if (!state.online) throw new Error('offline');
      state.requests.push({ path: url.pathname, body: init.body ? JSON.parse(init.body) : null });
      return app.request(url.pathname + url.search, init, env as any, ctx as any);
    }
    if (url.hostname === 'api.anthropic.com') {
      const body = JSON.parse(init.body);
      const call = {
        body,
        system: body.system.map((s: any) => s.text).join('\n'),
        prompt: String(body.messages[0].content),
      };
      state.claudeCalls.push(call);
      const answer = state.claude(call);
      if (typeof answer === 'number') return new Response('error', { status: answer });
      return Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(answer) }] });
    }
    if (url.hostname === 'ntfy.sh') {
      state.pushes.push(init.headers.Title);
      return new Response('ok');
    }
    const html = state.pages[url.hostname];
    if (html === undefined) throw new Error('unreachable');
    return new Response(html, { headers: { 'content-type': 'text/html' } });
  }) as typeof fetch;

  return state;
}

export type Server = ReturnType<typeof startServer>;

/** A signed-in parent and one paired device. */
export async function setUpFamily(server: Server) {
  const { body: signup } = await server.call('/auth/signup', { body: { email: 'p@example.com', password: 'password1' } });
  const parent = signup.sessionToken as string;
  const { body: code } = await server.call('/dashboard/devices/pair-code', { token: parent, body: { deviceName: 'Laptop' } });
  const { body: pair } = await server.call('/pair', { body: { code: code.code, deviceName: 'Laptop' } });
  return { parent, device: pair.deviceToken as string, deviceId: pair.deviceId as string };
}
