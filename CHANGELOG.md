# @itin-labs/supabase-rls-test

## 0.2.0

### Minor Changes

- d19335e: Added: `createUser` takes `id` and `appMetadata`, so a test can fix a user's id and set the app metadata that role and plan policies read.
- d19335e: Changed: `denied` resolves to `'permission'` or `'no-rows'` instead of `true`, so a test can assert which way the statement was stopped. It still resolves to `false` when the statement goes through, so `assert.ok(await denied(...))` works as before; `assert.equal(await denied(...), true)` needs the reason in place of `true`.
- d19335e: Changed: new tables in `public` no longer get `select`, `insert`, `update` and `delete` for `anon`, `authenticated` and `service_role`, and new sequences get nothing. Supabase made this its default in 2026, for new tables in every project since 30 October. Migrations that create a table without a `grant` now fail their "allowed" tests with a permission error, as they would on Supabase. The README's Grants section says how to test a project whose older tables were granted implicitly.
- d19335e: Fixed: `denied` resolves to `false` for a statement that never reports rows, such as `truncate`, when it goes through. It used to reject with `NO_MATCHING_ROWS` and advice that didn't apply.
- d19335e: Fixed: `denied` no longer passes on an unrelated error in its second run, as the owner. Only a constraint violation, a raised exception or a permission error there counts as reaching rows. Any other error, such as a cast failing on a row the policies had hidden from the user, rejects with the new `FAILS_FOR_OWNER` code.
- d19335e: Fixed: the connection is reset before each migration, as the Supabase CLI does, not only after the last. A migration that follows a pulled schema used to fail with "no schema has been selected to create in".
- d19335e: Added: `db.serviceRole`, a session that runs as `service_role`, and a `claims` option on `db.as(userId, { claims })` that is merged over the user's token, for custom claims and `aal2`.
- d19335e: Fixed: when a trigger on `auth.users` cancels the insert, `createUser` rejects with an `RlsTestError` with the code `USER_NOT_CREATED`. It used to reject with a plain `Error`.
- d19335e: Changed: migrations run in order of the version number that starts each file name, as the Supabase CLI applies them, so `9_a.sql` runs before `10_b.sql`. They used to run in file name order. Timestamped names, which are all the same length, run in the same order as before.

## 0.1.1

### Patch Changes

- 0d9a844: `denied` returns `true` when the check's second run, as the owner, reaches a row and a trigger or constraint refuses it. It used to reject with that error.

## 0.1.0

### Minor Changes

- d5a0f97: Added: first release, with `createTestDb`, sessions for signed-in users and signed-out visitors, and `denied` checks.
