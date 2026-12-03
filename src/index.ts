import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PGlite, type Transaction } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { uuid_ossp } from '@electric-sql/pglite/contrib/uuid_ossp';
import { STUBS } from './stubs.ts';

export type RlsTestErrorCode =
  'INVALID_OPTIONS' | 'MIGRATION_FAILED' | 'NO_MATCHING_ROWS' | 'FAILS_FOR_OWNER' | 'USER_NOT_CREATED';

export class RlsTestError extends Error {
  readonly code: RlsTestErrorCode;

  constructor(code: RlsTestErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'RlsTestError';
    this.code = code;
  }
}

export interface CreateTestDbOptions {
  /** Directory of `.sql` migrations, run in order of the version that starts each name. Relative paths start at the working directory. */
  migrations: string;
}

export interface CreateUserOptions {
  /** The new user's id, a UUID. Default: a random one. */
  id?: string;
  email?: string;
  /** Stored as `raw_app_meta_data`, which users can't change and policies read for roles and plans. */
  appMetadata?: Record<string, unknown>;
  /** Stored as `raw_user_meta_data`, which sign-up triggers usually read. */
  metadata?: Record<string, unknown>;
}

export interface AsOptions {
  /**
   * Claims merged over the ones read from the user's row, key by key, as a custom access token
   * hook or a second sign-in factor would change the token: `{ aal: 'aal2' }`, `{ org_id: 7 }`.
   */
  claims?: Record<string, unknown>;
}

export interface QueryResult<T> {
  rows: T[];
  /** Rows inserted, updated or deleted. 0 for a select. */
  affectedRows: number;
}

/** Queries run as one kind of caller: a signed-in user, a signed-out visitor, or the service role. */
export interface Session {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;
  /**
   * Whether the access rules stop the statement, and how. `'permission'`: Postgres refuses it with
   * a permission error (42501), raised by anything the statement touches, not only the table under
   * test. `'no-rows'`: it reads or changes no rows that it would have reached past the rules.
   * `false`: it goes through. Rejects with `NO_MATCHING_ROWS` when there were no such rows, with
   * `FAILS_FOR_OWNER` when the statement fails past the rules for another reason, and with any
   * other error unchanged. The statement is always rolled back, so checking a write leaves the
   * database as it was.
   */
  denied(sql: string, params?: unknown[]): Promise<false | 'permission' | 'no-rows'>;
}

export interface TestDb {
  /** Runs as the database owner, past every access rule. For setting up test data. */
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;
  /** Queries as the signed-in user with this id. */
  as(userId: string, options?: AsOptions): Session;
  /** Queries as a signed-out visitor. */
  readonly anon: Session;
  /** Queries as a server holding the service role key: past row level security, but not past grants. */
  readonly serviceRole: Session;
  /** Adds a row to auth.users, which runs any sign-up triggers, and returns the new user's id. */
  createUser(options?: CreateUserOptions): Promise<string>;
  close(): Promise<void>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INSUFFICIENT_PRIVILEGE = '42501';
// Supabase's default for its roles, so extensions created `with schema extensions` resolve unqualified.
const SEARCH_PATH = `set search_path = "$user", public, extensions`;
// What Supabase's auth server puts in a signed-in user's access token, read from their auth.users row.
// A user id with no row still gets sub and role, so as() works without createUser().
const CLAIMS = `select set_config('request.jwt.claims', (coalesce(
  (select jsonb_build_object(
     'sub', id, 'role', 'authenticated', 'aud', 'authenticated', 'aal', 'aal1',
     'email', email, 'phone', phone, 'is_anonymous', is_anonymous,
     'app_metadata', raw_app_meta_data, 'user_metadata', raw_user_meta_data)
   from auth.users where id = $1::text::uuid),
  jsonb_build_object('sub', $1::text, 'role', 'authenticated')) || $2::jsonb)::text, true)`;

/** An in-memory Postgres with Supabase's roles, auth and storage stubbed, and your migrations applied. */
export async function createTestDb(options: CreateTestDbOptions): Promise<TestDb> {
  checkKeys(options, ['migrations'], 'createTestDb');
  const dir = options.migrations;
  if (typeof dir !== 'string' || dir === '') {
    throw new RlsTestError('INVALID_OPTIONS', 'createTestDb: `migrations` must be a directory path.');
  }
  const files = sqlFiles(dir);

  const pg = new PGlite({ extensions: { pgcrypto, uuid_ossp } });
  try {
    await pg.exec(STUBS);
    // A migration can leave settings behind (pg_dump output starts with `set row_security = off`
    // and an empty search path). The Supabase CLI resets the connection before each file, and every
    // request to Supabase starts on a clean one, so reset before each file and after the last.
    const reset = () => pg.exec(`reset session authorization; reset all; ${SEARCH_PATH}`);
    for (const file of files) {
      await reset();
      try {
        await pg.exec(readFileSync(join(dir, file), 'utf8'));
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new RlsTestError('MIGRATION_FAILED', `Migration ${file} failed: ${reason}`, { cause: error });
      }
    }
    await reset();
  } catch (error) {
    await pg.close();
    throw error;
  }

  // A user id means a signed-in user. The other two carry the token of an API key, which has a role and no user.
  const session = (who: 'anon' | 'service_role' | { userId: string; claims: string }): Session => {
    // Everything here is transaction-local, so the next query starts as the owner again.
    const enter = async (tx: Transaction) => {
      if (typeof who === 'string') {
        await tx.exec(
          `select set_config('request.jwt.claims', '{"role":"${who}"}', true); set local role ${who}; set local row_security = on`,
        );
      } else {
        // Claims first: once the role is authenticated, auth.users can't be read.
        await tx.query(CLAIMS, [who.userId, who.claims]);
        await tx.exec('set local role authenticated; set local row_security = on');
      }
    };
    return {
      query: (sql, params) =>
        pg.transaction(async (tx) => {
          await enter(tx);
          return result(await tx.query(sql, params));
        }),
      denied: (sql, params) =>
        pg.transaction(async (tx) => {
          try {
            await enter(tx);
            await tx.exec('savepoint statement');
            try {
              if (!isEmpty(result(await tx.query(sql, params)))) return false;
            } catch (error) {
              if (sqlState(error) === INSUFFICIENT_PRIVILEGE) return 'permission';
              throw error;
            }
            // An empty result only means the rules stopped it if there were rows to stop, so run it
            // again as the owner, keeping the claims so auth.uid() in the statement still matches.
            await tx.exec('rollback to savepoint statement; set local role none');
            try {
              if (!isEmpty(result(await tx.query(sql, params)))) return 'no-rows';
            } catch (error) {
              // Only a refusal of a row counts as reaching one: a constraint (class 23), or a
              // trigger raising an exception or its own permission error. Anything else, such as a
              // cast failing on a row the rules had hidden, says nothing about the rules.
              const code = sqlState(error);
              if (code.startsWith('23') || code === 'P0001' || code === INSUFFICIENT_PRIVILEGE) return 'no-rows';
              const reason = error instanceof Error ? error.message : String(error);
              throw new RlsTestError(
                'FAILS_FOR_OWNER',
                `denied(): the statement did nothing in this session, and past the access rules it fails with "${reason}", so the check can't tell whether the rules stopped it. Change the statement so it runs for the database owner.`,
                { cause: error },
              );
            }
            try {
              await tx.query(`explain ${sql}`, params);
            } catch {
              // Postgres can explain any statement that reads or changes rows. It can't explain this
              // one, so it's a kind that never reports rows, like truncate, and it went through.
              return false;
            }
            throw new RlsTestError(
              'NO_MATCHING_ROWS',
              'denied(): the statement matched no rows even past the access rules, so there was nothing for them to stop. Point the check at a row that exists, for example with `where id = $1`.',
            );
          } finally {
            if (!tx.closed) await tx.rollback();
          }
        }),
    };
  };

  return {
    query: async (sql, params) => result(await pg.query(sql, params)),
    as(userId, options = {}) {
      if (typeof userId !== 'string' || !UUID.test(userId)) {
        throw new RlsTestError(
          'INVALID_OPTIONS',
          'as(): the user id must be a UUID, such as one createUser() returned.',
        );
      }
      checkKeys(options, ['claims'], 'as()');
      const { claims = {} } = options;
      if (!isPlainObject(claims)) {
        throw new RlsTestError('INVALID_OPTIONS', 'as(): `claims` must be a plain object.');
      }
      if ('role' in claims) {
        throw new RlsTestError(
          'INVALID_OPTIONS',
          "as(): `claims` can't set `role`. The session always runs as the authenticated role; use `anon` or `serviceRole` for the others.",
        );
      }
      return session({ userId, claims: JSON.stringify(claims) });
    },
    anon: session('anon'),
    serviceRole: session('service_role'),
    async createUser(user = {}) {
      checkKeys(user, ['id', 'email', 'appMetadata', 'metadata'], 'createUser');
      if (user.id !== undefined && (typeof user.id !== 'string' || !UUID.test(user.id))) {
        throw new RlsTestError('INVALID_OPTIONS', 'createUser: `id` must be a UUID.');
      }
      if (user.email !== undefined && typeof user.email !== 'string') {
        throw new RlsTestError('INVALID_OPTIONS', 'createUser: `email` must be a string.');
      }
      for (const key of ['appMetadata', 'metadata'] as const) {
        if (user[key] !== undefined && !isPlainObject(user[key])) {
          throw new RlsTestError('INVALID_OPTIONS', `createUser: \`${key}\` must be a plain object.`);
        }
      }
      const r = await pg.transaction(async (tx) => {
        // Supabase's auth server signs people up as supabase_auth_admin, which can't write to public
        // tables, so a sign-up trigger that isn't security definer fails here as it does there.
        await tx.exec('set local role supabase_auth_admin; set local search_path = auth');
        return tx.query<{ id: string }>(
          `insert into auth.users (id, email, raw_app_meta_data, raw_user_meta_data)
           values (coalesce($1, gen_random_uuid()), $2, $3, $4) returning id`,
          [
            user.id ?? null,
            user.email ?? null,
            JSON.stringify(user.appMetadata ?? {}),
            JSON.stringify(user.metadata ?? {}),
          ],
        );
      });
      const [row] = r.rows;
      // Only a before-insert trigger on auth.users that returns null can get here.
      if (!row) {
        throw new RlsTestError(
          'USER_NOT_CREATED',
          'createUser: a trigger on auth.users cancelled the insert, so no user was created. Look for a before-insert trigger that returns null.',
        );
      }
      return row.id;
    },
    close: async () => {
      if (!pg.closed) await pg.close();
    },
  };
}

function sqlFiles(dir: string): string[] {
  let names: string[];
  try {
    if (!statSync(dir).isDirectory()) throw new Error('not a directory');
    names = readdirSync(dir);
  } catch (error) {
    throw new RlsTestError('INVALID_OPTIONS', `createTestDb: can't read the migrations directory ${resolve(dir)}.`, {
      cause: error,
    });
  }
  // The Supabase CLI applies <version>_<name>.sql files in order of the version as a number, so
  // 9_a.sql runs before 10_b.sql. Files with no version come first, in name order.
  const version = (name: string) => BigInt(/^(\d+)_/.exec(name)?.[1] ?? -1);
  const files = names
    .filter((name) => name.endsWith('.sql'))
    .sort()
    .sort((a, b) => Number(version(a) - version(b)));
  if (files.length === 0) {
    throw new RlsTestError('INVALID_OPTIONS', `createTestDb: no .sql files in ${resolve(dir)}.`);
  }
  return files;
}

function result<T>(r: { rows: T[]; affectedRows?: number }): QueryResult<T> {
  return { rows: r.rows, affectedRows: r.affectedRows ?? 0 };
}

function sqlState(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : '';
}

function isEmpty(r: QueryResult<unknown>): boolean {
  return r.affectedRows === 0 && r.rows.length === 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function checkKeys(value: unknown, allowed: string[], where: string): void {
  if (!isPlainObject(value)) {
    throw new RlsTestError('INVALID_OPTIONS', `${where}: options must be a plain object.`);
  }
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    throw new RlsTestError(
      'INVALID_OPTIONS',
      `${where}: unknown option ${unknown.map((k) => `\`${k}\``).join(', ')}. Allowed: ${allowed.join(', ')}.`,
    );
  }
}
