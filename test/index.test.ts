import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import fc from 'fast-check';
import { createTestDb, RlsTestError, type TestDb } from '../src/index.ts';

const MIGRATIONS = 'test/migrations';

const rejectsWith = (code: string) => (error: unknown) => {
  assert.ok(error instanceof RlsTestError, `expected RlsTestError, got ${String(error)}`);
  assert.equal(error.code, code);
  return true;
};

describe('createTestDb', () => {
  it('rejects options that are missing, unknown or the wrong type', async () => {
    await assert.rejects(createTestDb(undefined as never), rejectsWith('INVALID_OPTIONS'));
    await assert.rejects(createTestDb({} as never), rejectsWith('INVALID_OPTIONS'));
    await assert.rejects(createTestDb({ migrations: 42 } as never), rejectsWith('INVALID_OPTIONS'));
    await assert.rejects(createTestDb({ migrations: '' }), rejectsWith('INVALID_OPTIONS'));
    await assert.rejects(
      createTestDb({ migrations: MIGRATIONS, seed: 'x' } as never),
      (error: unknown) => rejectsWith('INVALID_OPTIONS')(error) && /`seed`/.test((error as Error).message),
    );
  });

  it('rejects a directory that is missing, a file, or holds no .sql files', async () => {
    await assert.rejects(createTestDb({ migrations: 'test/nope' }), rejectsWith('INVALID_OPTIONS'));
    await assert.rejects(createTestDb({ migrations: 'package.json' }), rejectsWith('INVALID_OPTIONS'));
    await assert.rejects(createTestDb({ migrations: 'test/empty-migrations' }), rejectsWith('INVALID_OPTIONS'));
  });

  it('names the migration that failed and keeps the Postgres error as the cause', async () => {
    await assert.rejects(createTestDb({ migrations: 'test/broken-migrations' }), (error: unknown) => {
      rejectsWith('MIGRATION_FAILED')(error);
      const { message, cause } = error as RlsTestError;
      assert.match(message, /20260102000000_typo\.sql/);
      assert.match(message, /syntax error/);
      assert.equal((cause as { code?: string }).code, '42601');
      return true;
    });
  });
});

describe('migration order', () => {
  it('follows the version number in the file name, as the Supabase CLI does, not the name', async () => {
    const db = await createTestDb({ migrations: 'test/numbered-migrations' });
    try {
      const r = await db.query(`select count(label) = 0 ok from app.steps`);
      assert.deepEqual(r.rows, [{ ok: true }]);
    } finally {
      await db.close();
    }
  });
});

describe('a test database', () => {
  let db: TestDb;
  let alice: string;
  let bob: string;
  let aliceNote: number;

  before(async () => {
    db = await createTestDb({ migrations: MIGRATIONS });
    alice = await db.createUser({
      email: 'alice@example.test',
      appMetadata: { plan: 'pro' },
      metadata: { name: 'Alice' },
    });
    bob = await db.createUser({ email: 'bob@example.test' });
    const r = await db.as(alice).query<{ id: number }>(`insert into notes (body) values ('hi') returning id`);
    aliceNote = r.rows[0]!.id;
  });
  after(async () => {
    await db.close();
    await db.close(); // a second close is harmless
  });

  it('runs every migration and skips files that are not .sql', async () => {
    const r = await db.query<{ n: number }>(`select count(*)::int n from storage.buckets where id = 'avatars'`);
    assert.equal(r.rows[0]!.n, 1);
  });

  describe('createUser', () => {
    it('returns the new id and runs sign-up triggers', async () => {
      const r = await db.query<{ id: string; name: string }>('select id, name from profiles order by name');
      assert.deepEqual(
        r.rows.map((p) => p.name),
        ['Alice', 'bob'],
      );
      assert.ok(r.rows.some((p) => p.id === alice));
    });

    it('works with no options and keeps unicode metadata intact', async () => {
      const anyone = await db.createUser();
      const named = await db.createUser({ metadata: { name: 'Zoë 山田 🧭' } });
      const r = await db.query<{ id: string; name: string }>('select id, name from profiles where id = any($1)', [
        [anyone, named],
      ]);
      assert.deepEqual(new Set(r.rows.map((p) => p.name)), new Set(['someone', 'Zoë 山田 🧭']));
    });

    it('takes an id and app metadata, which reach the token', async () => {
      const id = '11111111-1111-4111-8111-111111111111';
      assert.equal(await db.createUser({ id, appMetadata: { plan: 'pro' } }), id);
      const r = await db.as(id).query(`select auth.uid() uid, auth.jwt() -> 'app_metadata' ->> 'plan' plan`);
      assert.deepEqual(r.rows, [{ uid: id, plan: 'pro' }]);
      await assert.rejects(db.createUser({ id }), { code: '23505' });
    });

    it('rejects bad options', async () => {
      await assert.rejects(db.createUser({ id: 'carol' }), rejectsWith('INVALID_OPTIONS'));
      await assert.rejects(db.createUser({ id: 7 } as never), rejectsWith('INVALID_OPTIONS'));
      await assert.rejects(db.createUser({ appMetadata: 'admin' } as never), rejectsWith('INVALID_OPTIONS'));
      await assert.rejects(db.createUser({ email: 5 } as never), rejectsWith('INVALID_OPTIONS'));
      await assert.rejects(db.createUser({ metadata: [] } as never), rejectsWith('INVALID_OPTIONS'));
      await assert.rejects(db.createUser({ metadata: new Date() } as never), rejectsWith('INVALID_OPTIONS'));
      await assert.rejects(db.createUser({ password: 'x' } as never), rejectsWith('INVALID_OPTIONS'));
      await assert.rejects(db.createUser(null as never), rejectsWith('INVALID_OPTIONS'));
    });

    it('runs sign-up triggers as supabase_auth_admin, so one without security definer fails', async () => {
      await db.query('create table public.signups (id uuid)');
      await db.query(
        'create function public.log_signup() returns trigger language plpgsql as $$ begin insert into public.signups values (new.id); return new; end $$',
      );
      await db.query(
        'create trigger log_signup after insert on auth.users for each row execute function public.log_signup()',
      );
      try {
        await assert.rejects(db.createUser(), { code: '42501' });
      } finally {
        await db.query('drop trigger log_signup on auth.users');
      }
    });

    it('throws when a trigger cancels the insert', async () => {
      await db.query(
        'create function public.cancel_signup() returns trigger language plpgsql as $$ begin return null; end $$',
      );
      await db.query(
        'create trigger cancel_signup before insert on auth.users for each row execute function public.cancel_signup()',
      );
      try {
        await assert.rejects(db.createUser(), rejectsWith('USER_NOT_CREATED'));
      } finally {
        await db.query('drop trigger cancel_signup on auth.users');
      }
    });

    it('lets Postgres refuse a duplicate email', async () => {
      await assert.rejects(db.createUser({ email: 'alice@example.test' }), { code: '23505' });
    });
  });

  describe('sessions', () => {
    it('only accepts a UUID as a user id', () => {
      assert.throws(() => db.as('alice'), rejectsWith('INVALID_OPTIONS'));
      assert.throws(() => db.as(42 as never), rejectsWith('INVALID_OPTIONS'));
      assert.throws(() => db.as(`${alice} `), rejectsWith('INVALID_OPTIONS'));
    });

    it('sets auth.uid(), auth.role() and auth.jwt() for each kind of visitor', async () => {
      const sql = `select auth.uid() uid, auth.role() role, auth.jwt() ->> 'sub' sub`;
      assert.deepEqual((await db.as(alice).query(sql)).rows, [{ uid: alice, role: 'authenticated', sub: alice }]);
      assert.deepEqual((await db.anon.query(sql)).rows, [{ uid: null, role: 'anon', sub: null }]);
      assert.deepEqual((await db.query(sql)).rows, [{ uid: null, role: null, sub: null }]);
    });

    it("puts the user's auth.users row in the token, as Supabase does", async () => {
      const r = await db.as(alice).query(
        `select auth.email() email, auth.jwt() -> 'app_metadata' ->> 'plan' plan,
                auth.jwt() -> 'user_metadata' ->> 'name' name, auth.jwt() ->> 'aal' aal`,
      );
      assert.deepEqual(r.rows, [{ email: 'alice@example.test', plan: 'pro', name: 'Alice', aal: 'aal1' }]);
    });

    it('merges a claims override over the token, for custom claims and a second factor', async () => {
      const sql = `select auth.jwt() ->> 'aal' aal, auth.jwt() ->> 'org_id' org, auth.uid() uid, auth.email() email`;
      const r = await db.as(alice, { claims: { aal: 'aal2', org_id: 7 } }).query(sql);
      assert.deepEqual(r.rows, [{ aal: 'aal2', org: '7', uid: alice, email: 'alice@example.test' }]);
      assert.equal((await db.as(alice, {}).query<{ aal: string }>(sql)).rows[0]!.aal, 'aal1');

      await db.query(
        `create policy "second factor reads drafts" on drafts for select to authenticated using (auth.jwt() ->> 'aal' = 'aal2')`,
      );
      await db.query('alter table drafts enable row level security');
      await db.query('grant select on drafts to authenticated');
      await db.query(`insert into drafts (body) values ('secret')`);
      try {
        assert.equal(await db.as(alice).denied('select * from drafts'), 'no-rows');
        assert.equal(await db.as(alice, { claims: { aal: 'aal2' } }).denied('select * from drafts'), false);
      } finally {
        await db.query('drop policy "second factor reads drafts" on drafts');
        await db.query('alter table drafts disable row level security');
        await db.query('revoke select on drafts from authenticated');
        await db.query('delete from drafts');
      }
    });

    it('rejects bad session options', () => {
      assert.throws(() => db.as(alice, { claim: {} } as never), rejectsWith('INVALID_OPTIONS'));
      assert.throws(() => db.as(alice, { claims: [] } as never), rejectsWith('INVALID_OPTIONS'));
      assert.throws(() => db.as(alice, null as never), rejectsWith('INVALID_OPTIONS'));
      assert.throws(() => db.as(alice, { claims: { role: 'service_role' } }), rejectsWith('INVALID_OPTIONS'));
    });

    it('runs the service role past row level security, but not past grants', async () => {
      const who = await db.serviceRole.query(`select auth.role() role, auth.uid() uid, current_user "user"`);
      assert.deepEqual(who.rows, [{ role: 'service_role', uid: null, user: 'service_role' }]);
      // No grant on notes for the service role in the fixtures, as on a current Supabase project.
      assert.equal(await db.serviceRole.denied('select * from notes'), 'permission');
      await db.query('grant select on notes to service_role');
      try {
        assert.equal(await db.serviceRole.denied('select * from notes'), false);
        assert.equal((await db.serviceRole.query('select * from notes')).rows.length, 1);
      } finally {
        await db.query('revoke select on notes from service_role');
      }
    });

    it('still works for a user id with no auth.users row', async () => {
      const stranger = '00000000-0000-4000-8000-000000000000';
      const r = await db.as(stranger).query(`select auth.uid() uid, auth.email() email`);
      assert.deepEqual(r.rows, [{ uid: stranger, email: null }]);
    });

    it('ignores settings a migration left behind', async () => {
      // test/migrations/20260104000000_pulled_schema.sql turns row security off, empties the search
      // path and sets an old-style claim, as a pulled schema does. The file after it, the last one,
      // turns row security off again.
      assert.equal((await db.as(bob).query<{ uid: string }>('select auth.uid() uid')).rows[0]!.uid, bob);
      assert.equal((await db.as(bob).query('select * from notes')).rows.length, 0);
      assert.deepEqual((await db.query(`select current_setting('row_security') r`)).rows, [{ r: 'on' }]);
    });

    it('resets the connection between migrations, so a file after a pulled schema still applies', async () => {
      assert.deepEqual((await db.query(`select 'public.drafts'::regclass::text t`)).rows, [{ t: 'drafts' }]);
    });

    it('gives a new public table no Data API privileges until a migration grants them', async () => {
      await db.query('create table public.ungranted (id serial primary key)');
      await db.query('insert into public.ungranted default values');
      try {
        for (const session of [db.anon, db.as(alice)]) {
          await assert.rejects(session.query('select * from ungranted'), { code: '42501' });
        }
        const kept = await db.query(
          `select (select bool_and(has_table_privilege('anon', 'ungranted', p))
                     from unnest(array['truncate', 'references', 'trigger', 'maintain']) p) tables,
                  has_sequence_privilege('anon', 'ungranted_id_seq', 'usage, select, update') sequences`,
        );
        // Supabase leaves those four table privileges in place, and nothing on sequences.
        assert.deepEqual(kept.rows, [{ tables: true, sequences: false }]);
        await db.query('grant select on public.ungranted to authenticated');
        assert.equal((await db.as(alice).query('select * from ungranted')).rows.length, 1);
      } finally {
        await db.query('drop table public.ungranted');
      }
    });

    it('has pgcrypto and uuid-ossp available, on the extensions search path', async () => {
      await db.query('insert into tokens default values');
      const r = await db.query<{ ok: boolean }>(
        `select length(digest) = 64 and id is not null and gen_random_bytes(4) is not null ok from tokens`,
      );
      assert.deepEqual(r.rows, [{ ok: true }]);
    });

    it('keeps sessions apart when queries run at the same time', async () => {
      const sql = 'select auth.uid() uid';
      const [a, b, owner] = await Promise.all([
        db.as(alice).query(sql),
        db.as(bob).denied('select * from notes'),
        db.query(sql),
      ]);
      assert.deepEqual(a.rows, [{ uid: alice }]);
      assert.equal(b, 'no-rows');
      assert.deepEqual(owner.rows, [{ uid: null }]);
    });

    it('applies the access rules and passes parameters through', async () => {
      const mine = await db.as(alice).query('select body from notes where id = $1', [aliceNote]);
      assert.deepEqual(mine.rows, [{ body: 'hi' }]);
      assert.equal((await db.as(bob).query('select * from notes')).rows.length, 0);
      assert.equal((await db.query('select * from notes')).rows.length, 1);
    });

    it('commits what a query changes and reports affected rows', async () => {
      const r = await db.as(alice).query(`update notes set body = 'hello' where id = $1`, [aliceNote]);
      assert.equal(r.affectedRows, 1);
      assert.equal((await db.query<{ body: string }>('select body from notes')).rows[0]!.body, 'hello');
    });

    it('leaves the owner connection as the owner afterwards, even after an error', async () => {
      await assert.rejects(db.as(bob).query('selec 1'));
      await db.anon.query('select 1');
      assert.deepEqual((await db.query('select current_user u')).rows, [{ u: 'postgres' }]);
      assert.deepEqual((await db.query(`select current_setting('request.jwt.claims', true) c`)).rows, [{ c: '' }]);
    });

    it('lets a policy that reads another table through a function see the right user', async () => {
      await db.as(alice).query('insert into note_readers (note_id, user_id) values ($1, $2)', [aliceNote, bob]);
      assert.equal((await db.as(bob).query('select * from notes')).rows.length, 1);
      await db.as(alice).query('delete from note_readers');
      assert.equal((await db.as(bob).query('select * from notes')).rows.length, 0);
    });

    it('applies storage policies that use storage.foldername()', async () => {
      const insert = `insert into storage.objects (bucket_id, name) values ('avatars', $1)`;
      assert.equal(await db.as(alice).denied(insert, [`${alice}/me.png`]), false);
      assert.equal(await db.as(alice).denied(insert, [`${bob}/me.png`]), 'permission');
      assert.equal(await db.anon.denied(insert, [`${alice}/me.png`]), 'permission');
    });

    it('has the storage path helpers', async () => {
      const r = await db.query(
        `select storage.foldername('a/b/c.tar.gz') folders, storage.filename('a/b/c.tar.gz') file, storage.extension('a/b/c.tar.gz') ext`,
      );
      assert.deepEqual(r.rows, [{ folders: ['a', 'b'], file: 'c.tar.gz', ext: 'gz' }]);
    });

    it('does not let users truncate storage tables', async () => {
      await assert.rejects(db.as(alice).query('truncate storage.objects'), { code: '42501' });
    });
  });

  describe('denied', () => {
    const count = async () => (await db.query<{ n: number }>('select count(*)::int n from notes')).rows[0]!.n;

    it("is 'permission' when Postgres refuses with a permission error", async () => {
      assert.equal(
        await db.as(bob).denied(`insert into notes (owner_id, body) values ($1, 'x')`, [alice]),
        'permission',
      );
      assert.equal(await db.anon.denied(`insert into notes (body) values ('x')`), 'permission');
      assert.equal(await db.anon.denied('select clear_notes()'), 'permission');
    });

    it("is 'no-rows' when the rules filter every row out", async () => {
      assert.equal(await db.as(bob).denied(`update notes set body = 'x'`), 'no-rows');
      assert.equal(await db.as(bob).denied('delete from notes'), 'no-rows');
      assert.equal(await db.as(bob).denied('select * from notes'), 'no-rows');
      assert.equal(await db.anon.denied('select * from notes'), 'no-rows');
    });

    it('is false when the statement goes through, and rolls the change back', async () => {
      const before = await count();
      assert.equal(await db.as(alice).denied('delete from notes'), false);
      assert.equal(await db.as(alice).denied(`insert into notes (body) values ('x')`), false);
      assert.equal(await db.as(alice).denied('select * from notes'), false);
      assert.equal(await count(), before);
    });

    it("is 'permission' for a refusal from any object the statement touches, not only the table's rules", async () => {
      // Alice may delete her note, but nobody signed in may read auth.users.
      const sql = 'delete from notes where body in (select email from auth.users)';
      assert.equal(await db.as(alice).denied(sql), 'permission');
    });

    it("is 'permission' for an allowed insert whose returning clause the select rules refuse", async () => {
      await db.query('create table public.inbox (body text)');
      await db.query('grant select, insert on public.inbox to authenticated');
      await db.query('alter table public.inbox enable row level security');
      await db.query(
        'create policy "anyone signed in sends" on public.inbox for insert to authenticated with check (true)',
      );
      try {
        assert.equal(await db.as(bob).denied(`insert into inbox values ('x')`), false);
        assert.equal(await db.as(bob).denied(`insert into inbox values ('x') returning body`), 'permission');
      } finally {
        await db.query('drop table public.inbox');
      }
    });

    it('rejects when nothing matched even past the rules, so a wrong id or empty table cannot pass', async () => {
      await assert.rejects(db.as(bob).denied('delete from notes where id = -1'), rejectsWith('NO_MATCHING_ROWS'));
      await assert.rejects(db.anon.denied('select * from notes where false'), rejectsWith('NO_MATCHING_ROWS'));
      await db.query('create table empty_things (id int)');
      await db.query('alter table empty_things enable row level security');
      await db.query('grant select on empty_things to authenticated');
      await assert.rejects(db.as(alice).denied('select * from empty_things'), rejectsWith('NO_MATCHING_ROWS'));
      await db.query('drop table empty_things');
    });

    it('keeps the claims for the owner check, so auth.uid() in the statement still means the user', async () => {
      // Bob owns no notes: past the rules his own notes are still none, so this is a wrong check.
      await assert.rejects(
        db.as(bob).denied('select * from notes where owner_id = auth.uid()'),
        rejectsWith('NO_MATCHING_ROWS'),
      );
    });

    it("is 'no-rows' when the owner run reaches a row that a trigger or constraint then refuses", async () => {
      // A not-null constraint refuses the row the owner run reaches.
      assert.equal(await db.as(bob).denied('update notes set body = null'), 'no-rows');
      for (const raise of [
        `raise exception 'notes are frozen'`,
        `raise exception 'not yours' using errcode = '42501'`,
      ]) {
        await db.query(
          `create function public.freeze_notes() returns trigger language plpgsql as $$ begin ${raise}; end $$`,
        );
        await db.query(
          'create trigger freeze_notes before update on notes for each row execute function public.freeze_notes()',
        );
        try {
          assert.equal(await db.as(bob).denied(`update notes set body = 'x'`), 'no-rows');
          await assert.rejects(
            db.as(bob).denied(`update notes set body = 'x' where id = -1`),
            rejectsWith('NO_MATCHING_ROWS'),
          );
        } finally {
          await db.query('drop trigger freeze_notes on notes');
          await db.query('drop function public.freeze_notes()');
        }
      }
    });

    it('rejects when the statement fails for the owner in any other way, so an unrelated error cannot pass', async () => {
      // No row has body 5. The rules hide Alice's note from Bob, so only the owner run meets the
      // body that isn't a number.
      await assert.rejects(db.as(bob).denied('delete from notes where body::int = 5'), (error: unknown) => {
        rejectsWith('FAILS_FOR_OWNER')(error);
        assert.equal(((error as RlsTestError).cause as { code?: string }).code, '22P02');
        return true;
      });
    });

    it('is false for a statement that never reports rows when it goes through, and rolls it back', async () => {
      await db.query(`insert into drafts (body) values ('keep me')`);
      assert.equal(await db.as(bob).denied('truncate drafts'), false);
      assert.equal(await db.as(bob).denied('create temp table scratch (id int)'), false);
      assert.equal((await db.query('select * from drafts')).rows.length, 1);
      assert.equal(await db.as(bob).denied('truncate storage.objects'), 'permission');
    });

    it('rejects any other error, so a broken test cannot pass', async () => {
      await assert.rejects(db.as(bob).denied('delete from notez'), { code: '42P01' });
      await assert.rejects(db.as(bob).denied('selec 1'), { code: '42601' });
      await assert.rejects(db.as(bob).denied('select always_fails()'), { code: 'P0001' });
    });

    it('matches the access rules and never changes data, for any mix of owners', async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.array(fc.boolean(), { minLength: 1, maxLength: 6 }),
          fc.boolean(),
          async (owners, asAlice) => {
            await db.query('delete from notes');
            const ids: number[] = [];
            for (const ownedByAlice of owners) {
              const r = await db.query<{ id: number }>(
                `insert into notes (owner_id, body) values ($1, 'n') returning id`,
                [ownedByAlice ? alice : bob],
              );
              ids.push(r.rows[0]!.id);
            }
            const user = asAlice ? alice : bob;
            const snapshot = (await db.query('select * from notes order by id')).rows;
            for (const [i, id] of ids.entries()) {
              const mine = owners[i] === asAlice;
              const expected = mine ? false : 'no-rows';
              assert.equal(await db.as(user).denied(`update notes set body = 'changed' where id = $1`, [id]), expected);
              assert.equal(await db.as(user).denied('delete from notes where id = $1', [id]), expected);
            }
            assert.deepEqual((await db.query('select * from notes order by id')).rows, snapshot);
          },
        ),
        { numRuns: 25 },
      );
    });
  });
});
