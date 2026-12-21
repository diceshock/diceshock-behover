# Post-baseline acceptance migrations (0078+)

This directory is exclusively for **new acceptance databases initialized from
`deploy/acceptance-baseline.sql`**. The baseline represents schema state through
migration 0077 and intentionally does not register historical `d1_migrations`
entries (the historical 0000–0077 chain is not replayable on an empty D1).

Acceptance deployment must point `migrations_dir` at this directory instead of
`drizzle/`:

```toml
migrations_dir = "../../drizzle-post-baseline"
```

- Put only new migrations numbered **0078 and later** here, in order.
- Do not copy historical 0000–0077 migrations into this directory.
- Production/preview continue using `drizzle/` and the existing 0063–0077
  upgrade path; existing 0062 databases must apply 0063–0077 normally.
- Future migrations after 0077 belong in the normal `drizzle/` chain; mirror
  the new 0078+ migration here for acceptance snapshots only.
