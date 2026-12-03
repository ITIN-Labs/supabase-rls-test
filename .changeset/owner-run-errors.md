---
'@itin-labs/supabase-rls-test': minor
---

Fixed: `denied` no longer passes on an unrelated error in its second run, as the owner. Only a constraint violation, a raised exception or a permission error there counts as reaching rows. Any other error, such as a cast failing on a row the policies had hidden from the user, rejects with the new `FAILS_FOR_OWNER` code.
