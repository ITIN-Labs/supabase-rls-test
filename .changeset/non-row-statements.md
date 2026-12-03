---
'@itin-labs/supabase-rls-test': minor
---

Fixed: `denied` resolves to `false` for a statement that never reports rows, such as `truncate`, when it goes through. It used to reject with `NO_MATCHING_ROWS` and advice that didn't apply.
