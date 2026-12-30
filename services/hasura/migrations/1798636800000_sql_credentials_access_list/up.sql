-- An access policy on the SQL login itself: it limits that login only, not the
-- person who owns it. NULL = no extra limit (every existing login).
alter table "public"."sql_credentials" add column "access_list_id" uuid null;

-- No delete action, as on member_roles: a policy (or its team) can't be deleted
-- while a login uses it, so a login never loses its limit that way. Revoke the
-- login first.
alter table "public"."sql_credentials"
  add constraint "sql_credentials_access_list_id_fkey"
  foreign key ("access_list_id")
  references "public"."access_lists"
  ("id") on update cascade;
