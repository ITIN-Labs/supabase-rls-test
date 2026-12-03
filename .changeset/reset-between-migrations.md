---
'@itin-labs/supabase-rls-test': minor
---

Fixed: the connection is reset before each migration, as the Supabase CLI does, not only after the last. A migration that follows a pulled schema used to fail with "no schema has been selected to create in".
