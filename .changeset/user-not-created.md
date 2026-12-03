---
'@itin-labs/supabase-rls-test': minor
---

Fixed: when a trigger on `auth.users` cancels the insert, `createUser` rejects with an `RlsTestError` with the code `USER_NOT_CREATED`. It used to reject with a plain `Error`.
