# Self-hosted Supabase

The database runs on the monitor server (see `monitor/`). It is the official Supabase Docker setup
(github.com/supabase/supabase, folder `docker/`), cut down to the parts this project uses:
Postgres, PostgREST (`/rest/v1`), Auth (`/auth/v1`), Edge Functions (`/functions/v1`), the Envoy API gateway
and Caddy for HTTPS. Public URL: `https://185-159-75-155.sslip.io` (sslip.io resolves the name to the IP,
and Caddy gets a Let's Encrypt certificate for it).

## On the server

- Folder: `/root/db`. It holds a copy of the official `docker/` folder plus the two files from this folder:
  `docker-compose.slim.yml` and `volumes/proxy/caddy/Caddyfile`.
- Secrets: `/root/db/.env`. It was made with `utils/generate-keys.sh` and `utils/add-new-auth-keys.sh`.
  `COMPOSE_FILE` in it already lists the three compose files.
- Start or update: `cd /root/db && docker compose up -d db auth rest functions api-gw caddy`.
  Name the services. A plain `docker compose up -d` also starts Studio, Storage, Realtime and the pooler,
  which this server has no memory for.
- Data: `/root/db/volumes/db/data`.
- Swap: a 2 GB swap file (`/swapfile`) lets memory spikes slow things down instead of killing Postgres.

## Migrations

Apply each new file in `supabase/migrations` in one transaction (some files need it):

```sh
docker exec -i supabase-db psql -U postgres -d postgres -v ON_ERROR_STOP=1 -1 < supabase/migrations/<file>.sql
```

Files in `supabase/tests` check a migration without changing anything (they roll back). Run one the same way, without
`-1`; it prints a notice that all checks passed, or stops at the first failed check:

```sh
docker exec -i supabase-db psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/tests/sync_merge_batch.sql
```

## Stats function

After `npm run build`, copy `supabase/functions/stats/index.ts` and `lib.js` to
`/root/db/volumes/functions/stats/`, then run `docker compose restart functions`.

## Keys

- Publishable key (`SUPABASE_PUBLISHABLE_KEY` in `.env`): public. It is in `src/store/cloud-config.js` and
  `monitor/dashboard/config.js`.
- Secret key (`SUPABASE_SECRET_KEY`): only in `monitor/.env` on the server.

## Backups

Nothing backs this up yet. At least run a nightly
`docker exec supabase-db pg_dump -U postgres -d postgres -Fc` and copy the file off the server.
