# Sarjan ERP — PostgreSQL 17 (Docker)

Runs PostgreSQL 17 Alpine on `127.0.0.1:5433` side-by-side with any existing server PostgreSQL (such as Plesk's PG 10 on `6557`), with `btree_gist` pre-enabled and built-in `gen_random_uuid()`.

## 1. Configure on the Server

From `Sarjan-Construction-Backend/docker/postgres`:

```bash
cp .env.example .env
nano .env   # set a strong POSTGRES_PASSWORD
```

## 2. Build & Start the Container

```bash
docker compose up -d --build
docker compose ps
```

Wait until status shows `healthy` (usually 5–10 seconds). Check logs if needed:

```bash
docker compose logs -f postgres
```

Verify PostgreSQL 17, `gen_random_uuid()`, and `btree_gist`:

```bash
docker exec -it sarjan-postgres psql -U sarjan -d erp_dev -c "SELECT version(); SELECT gen_random_uuid(); SELECT extname FROM pg_extension;"
```

## 3. Connect Your Backend

Update `DATABASE_URL` in `Sarjan-Construction-Backend/.env` (URL-encode special characters in the password if any):

```env
DATABASE_URL="postgresql://sarjan:YOUR_PASSWORD@127.0.0.1:5433/erp_dev?schema=public"
```

## 4. Run Prisma Migrations & Bootstrap

From `Sarjan-Construction-Backend`:

```bash
npm run db:migrate:deploy
npx prisma migrate status
npm run db:bootstrap
```

Expected: `Database schema is up to date!`

## 5. Useful Operations

- **Open `psql` inside container:**
  ```bash
  docker exec -it sarjan-postgres psql -U sarjan -d erp_dev
  ```
- **Backup database:**
  ```bash
  docker exec sarjan-postgres pg_dump -U sarjan erp_dev > backup_$(date +%F).sql
  ```
- **Restore backup:**
  ```bash
  cat backup_YYYY-MM-DD.sql | docker exec -i sarjan-postgres psql -U sarjan -d erp_dev
  ```
- **Stop (keeps data volume safe):**
  ```bash
  docker compose down
  ```
  > Never run `docker compose down -v` unless you want to permanently delete the database volume.

## Remote Access (Optional — SSH Tunnel)

Port `5433` is bound to `127.0.0.1` so it is never exposed to the public internet. To connect from DBeaver / TablePlus / pgAdmin on your laptop, use an **SSH tunnel**:

```bash
ssh -L 5433:127.0.0.1:5433 user@your-server-ip
```

Then connect your local DB client to `127.0.0.1:5433` with user `sarjan` and DB `erp_dev`.
