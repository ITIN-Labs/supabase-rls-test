# @itin-labs/supabase-rls-test

Test your Supabase row level security policies in plain Node tests, with no Docker. It runs your migrations on an in-memory Postgres ([PGlite](https://pglite.dev)) with Supabase's roles, `auth` and `storage` stubbed in, then lets you query as any user and check what they can read or change.

```sh
npm install --save-dev @itin-labs/supabase-rls-test
```

```ts
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createTestDb, type TestDb } from '@itin-labs/supabase-rls-test';

let db: TestDb;
before(async () => {
  db = await createTestDb({ migrations: 'supabase/migrations' });
});
after(() => db.close());

test('people only see their own notes', async () => {
  const alice = await db.createUser({ email: 'alice@example.com' });
  const bob = await db.createUser({ email: 'bob@example.com' });

  const insert = `insert into notes (body) values ('hi') returning id`;
  const [note] = (await db.as(alice).query<{ id: number }>(insert)).rows;
  assert.ok(note);

  assert.equal((await db.as(bob).query('select * from notes')).rows.length, 0);
  assert.equal(await db.as(bob).denied(`update notes set body = 'mine now' where id = $1`, [note.id]), 'no-rows');
  assert.ok(await db.anon.denied('select * from notes'));
});
```

It's for anyone with a Supabase project whose data is protected by RLS policies and who wants those policies checked on every pull request, the same way the rest of the code is. It works with any test runner that can load ES modules, since it only returns values and throws errors. The package itself is small; its one dependency, PGlite, is about 27 MB installed.

## API

### `createTestDb(options): Promise<TestDb>`

Starts an in-memory database, adds the Supabase stubs (listed under [What's stubbed](#whats-stubbed)), then runs every `.sql` file in `options.migrations`. Supabase names migrations `<timestamp>_<name>.sql`, and they run in order of that number, as the Supabase CLI applies them, so `9_a.sql` runs before `10_b.sql`. A `.sql` file whose name doesn't start that way runs before the others, in name order; the Supabase CLI would skip it. Other files in the directory are ignored.

| Option       | Type     | Default  | Meaning                                                                           |
| ------------ | -------- | -------- | --------------------------------------------------------------------------------- |
| `migrations` | `string` | required | Directory of migrations. A relative path starts at the current working directory. |

Unknown options throw. Each call gives a fresh, separate database. Starting one takes between one and three seconds, mostly PGlite loading, so most suites create one per file in a `before` hook rather than one per test. Close it in an `after` hook, as the example does: a database left open, for instance because an assertion failed before `close()` was reached, keeps the process alive for about ten more seconds.

### `TestDb`

`db.query(sql, params?)` runs as the database owner, past every policy. Use it to set up data the way a migration or a `security definer` function would.

`db.as(userId, { claims? })` returns a session for a signed-in user. `userId` must be a UUID, usually one from `createUser`. Inside the session's queries the role is `authenticated`, and `auth.jwt()` holds the claims Supabase's auth server would put in that user's token, read from their `auth.users` row: `sub`, `role`, `aud`, `aal` (`aal1`), `email`, `phone`, `is_anonymous`, `app_metadata` and `user_metadata`. So `auth.uid()`, `auth.email()` and policies on `auth.jwt() -> 'app_metadata'` see what they would in production. A user id with no `auth.users` row gets just `sub` and `role`.

| Option   | Type     | Default | Meaning                                                                                                                                                     |
| -------- | -------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `claims` | `object` | `{}`    | Claims merged over the token's, key by key. For what a custom access token hook adds, or a second sign-in factor: `db.as(id, { claims: { aal: 'aal2' } })`. |

A key in `claims` replaces the whole claim of that name, so `{ app_metadata: { plan: 'pro' } }` drops the user's other app metadata. `claims` can't set `role`: the session always runs as `authenticated`. Unknown options throw.

`db.anon` is a session for a signed-out visitor: role `anon`, `auth.uid()` is null.

`db.serviceRole` is a session for a server using the service role key: role `service_role`, `auth.uid()` is null. It skips row level security but still needs grants, so on a table a migration never granted to `service_role` it gets a permission error, as it does in Supabase.

`db.createUser(options?)` inserts a row into `auth.users` and returns the new user's id.

| Option        | Type     | Default       | Meaning                                                                                                   |
| ------------- | -------- | ------------- | --------------------------------------------------------------------------------------------------------- |
| `id`          | `string` | a random UUID | The user's id, for tests that need a fixed one.                                                           |
| `email`       | `string` | none          | The user's email.                                                                                         |
| `appMetadata` | `object` | `{}`          | Stored as `raw_app_meta_data` and issued as the `app_metadata` claim, where roles and plans usually live. |
| `metadata`    | `object` | `{}`          | Stored as `raw_user_meta_data`, which sign-up triggers usually read, and issued as `user_metadata`.       |

Unknown options throw. The insert runs as `supabase_auth_admin`, the role Supabase's auth server uses, so sign-up triggers run with the same privileges they have in production: a trigger that writes to `public` without being `security definer` fails here with a permission error, as it does when a real user signs up.

`db.close()` frees the database. Calling it again does nothing.

### `Session`

`session.query(sql, params?)` runs one statement as that visitor and commits it. It resolves to `{ rows, affectedRows }`. Errors from Postgres reject unchanged, so you can check their `code`.

`session.denied(sql, params?)` resolves to `false` when the statement goes through, and otherwise to the way it was stopped, because Postgres reports policies in two ways:

- `'permission'`: Postgres refuses with a permission error (SQLSTATE `42501`). That's what an `insert` failing a `with check` does, and what a missing grant does.
- `'no-rows'`: the statement reads or changes no rows, though past the policies it would reach some. That's what an `update`, `delete` or `select` does when the policy's `using` clause filters every row out.

Both are truthy, so `assert.ok(await session.denied(sql))` checks that the statement was stopped either way. Assert the reason when you know which one the policy under test gives. `'permission'` means a `42501` from anything the statement touches, not only from the table you had in mind:

```ts
// Stopped because signed-in users can't read auth.users. The policies on notes never ran.
await db.as(alice).denied('delete from notes where body in (select email from auth.users)'); // 'permission'
// Allowed by the insert policy, then refused because no select policy lets the user read the row back.
await db.as(alice).denied(`insert into inbox (body) values ('hi') returning id`); // 'permission'
```

Keep a checked statement down to the table under test, and leave `returning` off unless reading the row back is what you're checking. A write that should be stopped by a `using` clause gives `'no-rows'`, so asserting that reason catches a statement that was refused somewhere else.

To tell `'no-rows'` apart from a check that points at nothing, `denied` runs an empty statement a second time, past the policies. If the statement matches nothing even past the policies, because the table is empty or the id is wrong, `denied` rejects with `NO_MATCHING_ROWS` instead. That second run happens as the database owner but keeps the user's token, so `auth.uid()` in the statement still means that user. If the second run reaches a row and a constraint or a trigger refuses it (SQLSTATE class `23`, `P0001` or `42501`), that counts as rows being there and `denied` resolves to `'no-rows'`. If it fails any other way, such as a cast that breaks on a row the policies had hidden from the user, `denied` rejects with `FAILS_FOR_OWNER`, since that error says nothing about the policies. Any error in the first run other than a permission error rejects unchanged, so a typo in a test's SQL fails the test too. `denied` always rolls the statement back, so checking a write leaves the data as it was.

`denied` is made for `select`, `insert`, `update` and `delete`. A statement that never reports rows, such as `truncate`, a `call` or DDL, gives `'permission'` when Postgres refuses it and `false` when it runs, whatever it did.

It's still worth checking the opposite case, that someone who should be allowed is, so a policy that stops everyone shows up as a failure.

If a function of yours checks permissions itself, raise with `errcode = '42501'` so `denied` sees it as a refusal and resolves to `'permission'`:

```sql
raise exception 'only owners can archive' using errcode = '42501';
```

### Errors

Problems with the arguments, the migrations or a `denied` check throw an `RlsTestError` with a `code`:

| `code`             | When                                                                                                                                                                                           |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `INVALID_OPTIONS`  | An option is missing, unknown or the wrong type, the directory can't be read or has no `.sql` files, or a user id isn't a UUID.                                                                |
| `MIGRATION_FAILED` | A migration raised an error. The message names the file, and `cause` is the Postgres error.                                                                                                    |
| `NO_MATCHING_ROWS` | `denied` was given a statement that matches no rows even past the policies, so there was nothing for them to stop.                                                                             |
| `FAILS_FOR_OWNER`  | `denied` was given a statement that does nothing for the user and fails for the database owner with an error that isn't a constraint or trigger refusing a row. `cause` is the Postgres error. |
| `USER_NOT_CREATED` | `createUser` inserted no row, because a before-insert trigger on `auth.users` cancelled it.                                                                                                    |

```ts
import { createTestDb, RlsTestError } from '@itin-labs/supabase-rls-test';

try {
  await createTestDb({ migrations: 'supabase/migrations' });
} catch (error) {
  if (error instanceof RlsTestError && error.code === 'MIGRATION_FAILED') {
    console.error(error.message); // Migration 20260102000000_notes.sql failed: syntax error at or near "tabel"
  }
  throw error;
}
```

## What's stubbed

Enough of Supabase for migrations and policies to run as they do there:

- the `anon`, `authenticated`, `service_role` and `supabase_auth_admin` roles, with the default privileges of a current Supabase project on the `public` schema (see [Grants](#grants))
- `auth.users` with its commonly used columns, and `auth.uid()`, `auth.role()`, `auth.email()` and `auth.jwt()` with Supabase's own definitions
- `storage.buckets` and `storage.objects` with RLS on, Supabase's grants on them, and `storage.foldername()`, `storage.filename()` and `storage.extension()`
- the `extensions` schema with `pgcrypto` and `uuid-ossp` available to `create extension`, and Supabase's search path (`"$user", public, extensions`)
- the `supabase_realtime` publication, so migrations that add tables to it still run

Each migration and each session starts from a clean connection, as it does with the Supabase CLI and in a request to Supabase. Settings a migration leaves behind, such as the `set row_security = off` and empty search path at the top of a pulled schema, don't carry into the next file or into a session.

### Grants

Supabase [stopped granting](https://supabase.com/changelog/45329-breaking-change-tables-not-exposed-to-data-and-graphql-api-automatically) `select`, `insert`, `update` and `delete` on new `public` tables to `anon`, `authenticated` and `service_role`: for new projects from 30 May 2026, and for new tables in every project from 30 October 2026. The stubs do the same, so a migration has to grant what each role needs, or the table can't be reached:

```sql
grant select, insert, update, delete on public.notes to authenticated;
```

A missing grant shows up as a `42501` permission error for every statement, whatever the policies say. As on a new Supabase project, new tables still give those roles `truncate`, `references`, `trigger` and `maintain`, new sequences give them nothing (a `serial` column needs `grant usage on sequence`; an identity column doesn't), and new functions can be called by everyone until you revoke `execute` from `public`.

Tables your project created before the change kept their grants in Supabase, but the migrations that created them probably don't say so, and here they start without. Supabase's advice is a migration that grants them explicitly, which then also holds for `supabase db reset` and new environments. To test without one, grant them after the migrations have run:

```ts
for (const kind of ['tables', 'sequences', 'functions']) {
  await db.query(`grant all on all ${kind} in schema public to anon, authenticated, service_role`);
}
```

## How it compares

`supabase test db` runs pgTAP tests against the real local Supabase stack. It's the most faithful option, since it runs the real `auth` and `storage` schemas on the Postgres version Supabase uses, but it needs Docker and the stack running, which is slow to start in CI and heavy on a laptop. [supabase-test-helpers](https://github.com/usebasejump/supabase-test-helpers) adds pgTAP helpers for creating users and switching roles, with the same requirements. Testing against a hosted Supabase branch is real end to end, but slower still, and each run touches a live project.

This package trades fidelity for having nothing to install or start, with tests in TypeScript next to the rest of yours. Where it loses is anything outside the stubs: the real `auth` schema's other tables and functions, most extensions, PostgREST, storage's HTTP API and realtime. If a policy depends on those, use `supabase test db`.

## Known limitations

- PGlite is Postgres 19, and Supabase projects run an earlier major version. Policies rarely notice, but a migration using syntax newer than your project's Postgres will pass here and fail there.
- Only `pgcrypto` and `uuid-ossp` can be created. A pulled schema usually also creates `pg_graphql`, `supabase_vault` or `pgjwt`; remove those lines from the copy of the migrations you test, or the migration fails.
- `db.query` and migrations run as a Postgres superuser. Supabase's `postgres` role isn't one, so a migration that needs superuser rights passes here and fails there.
- Storage's HTTP API fills in `owner` and `owner_id` from the token; a test inserting into `storage.objects` has to set them itself, or owner-based storage policies will deny it.
- It tests SQL, not the HTTP API. PostgREST applies the same roles and policies, so a policy that holds here holds there, but column choices and request headers your app sends aren't covered.
- Only the stubs listed above exist. `auth.identities`, `auth.sessions` and the `vault` schema aren't there. A custom access token hook doesn't run; pass what it would add as `claims`.
- `query` takes one statement at a time.
- A session's token is built from the `auth.users` row, not issued by Supabase's auth server, and differs from a real one. `email` and `phone` are null for a user without them, where the auth server issues empty strings. `app_metadata` holds only what you passed as `appMetadata`, without the `provider` and `providers` the auth server adds at sign-up. There is no `iss`, `iat`, `exp`, `session_id` or `amr`. A policy that reads one of those sees null unless you pass it in `claims`.
- Inside a session `current_user` is the right role but `session_user` is `postgres`, a superuser, where Supabase's is `authenticator`. A session's statement can also `reset role` and become the owner. Only SQL that reads `session_user` or switches role itself will notice.
- `denied` counts a constraint violation, a raised exception or a permission error in its second run, as the owner, as reaching rows. A trigger or function that raises one of those without having reached a row, for instance only for the owner role or in a statement-level trigger, can make a check that matches nothing resolve to `'no-rows'`. The statement also has to run for the owner: one that fails there in another way rejects with `FAILS_FOR_OWNER`, even if the policies did stop the user.

## Privacy

Everything stays in memory in the test process. Nothing is sent over the network.

## Status and versioning

The tests cover every exported function, including bad input and the ways a statement can be denied. One of them is property-based: for random sets of notes owned by two users, it checks that `denied` on a single-row update and delete agrees with who owns the row, and leaves the data unchanged. They run on Node 22, 24 and 26.

Versions are 0.x until the API has settled. A minor release (0.1 to 0.2) can change the API and says how in the changelog; a patch release won't. 1.0 will come when:

- it has run in the CI of at least two projects for three months without an API change
- the stubs have been checked against the current Supabase `auth` and `storage` schemas
- every example in this README is run by the test suite

## License

MIT
