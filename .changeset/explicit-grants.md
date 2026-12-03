---
'@itin-labs/supabase-rls-test': minor
---

Changed: new tables in `public` no longer get `select`, `insert`, `update` and `delete` for `anon`, `authenticated` and `service_role`, and new sequences get nothing. Supabase made this its default in 2026, for new tables in every project since 30 October. Migrations that create a table without a `grant` now fail their "allowed" tests with a permission error, as they would on Supabase. The README's Grants section says how to test a project whose older tables were granted implicitly.
