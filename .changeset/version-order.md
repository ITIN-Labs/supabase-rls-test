---
'@itin-labs/supabase-rls-test': minor
---

Changed: migrations run in order of the version number that starts each file name, as the Supabase CLI applies them, so `9_a.sql` runs before `10_b.sql`. They used to run in file name order. Timestamped names, which are all the same length, run in the same order as before.
