-- Follows the pulled schema and names no schema, so it only applies if that file's empty search
-- path was reset first.
create table drafts (
  id bigint generated always as identity primary key,
  body text not null
);

-- The last file leaves a setting behind too. It may not reach sessions either.
set row_security = off;
