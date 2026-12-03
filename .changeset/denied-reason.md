---
'@itin-labs/supabase-rls-test': minor
---

Changed: `denied` resolves to `'permission'` or `'no-rows'` instead of `true`, so a test can assert which way the statement was stopped. It still resolves to `false` when the statement goes through, so `assert.ok(await denied(...))` works as before; `assert.equal(await denied(...), true)` needs the reason in place of `true`.
