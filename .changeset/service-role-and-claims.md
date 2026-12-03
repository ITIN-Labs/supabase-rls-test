---
'@itin-labs/supabase-rls-test': minor
---

Added: `db.serviceRole`, a session that runs as `service_role`, and a `claims` option on `db.as(userId, { claims })` that is merged over the user's token, for custom claims and `aal2`.
