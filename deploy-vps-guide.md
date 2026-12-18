# VPS Deployment Guide (Docker + Nginx Proxy Manager, Expose-Only)

## 1. Prerequisites on VPS

- Docker & Docker Compose v2 (`docker compose version`)
- Nginx Proxy Manager (NPM) running in Docker on the same VPS
- Domain / subdomain DNS `A` record pointing to your VPS IP (e.g., `mcp.example.com`)

Find the Docker network name that your NPM container is attached to:

```bash
docker network ls
# Or inspect your NPM container:
docker inspect <npm-container-name> --format '{{range $k,$v := .NetworkSettings.Networks}}{{$k}}{{"\n"}}{{end}}'
```

---

## 2. Prepare Project Files on VPS

Clone or upload the project to the VPS (e.g., `/opt/hn-mcp-db`), then `cd` into it:

```bash
cd /opt/hn-mcp-db
```

Create runtime config files from templates:

```bash
cp .env.example .env
cp data/accounts.example.json data/accounts.json
cp data/databases.example.json data/databases.json
```

Generate a strong `OAUTH_TOKEN_SECRET` (minimum 32 characters):

```bash
openssl rand -hex 32
```

### Edit `.env`

```dotenv
HOST=0.0.0.0
PORT=3100
PUBLIC_URL=https://mcp.example.com
OAUTH_TOKEN_SECRET=<paste-generated-hex-32>
ADMIN_UI_ENABLED=true
ADMIN_PASSWORD=<strong-admin-password>

# Set this to your actual NPM Docker network name (default in compose is "proxy"):
NPM_NETWORK=<your-npm-network-name>
```

### Edit `data/accounts.json`

- Set strong `apiKeys[].key` values (minimum 16 characters).
- Configure `oauthClients[]` with per-user `approvalPassword` (minimum 6 characters).
- Optionally restrict accounts using `allowedDatabases` (array of database IDs, `[]` = all) and `allowedIps` (array of IPv4/IPv6 addresses or CIDRs, `[]` = any IP).

### Edit `data/databases.json`

- Configure one or more named connections in `connections[]` (`mssql`, `mongo`, `pg`), or manage them later via `/admin` (existing v1 `data/databases.json` files are automatically backed up to `data/databases.v1.backup.json` and migrated to v2 on startup).
- **Tip:** If SQL Server, MongoDB, or PostgreSQL runs directly on the VPS host (outside Docker), use host `host.docker.internal` instead of `127.0.0.1`.

---

## 3. Fix `data/` Folder Permissions (Important for `/admin` Saves)

The container runs as non-root user `node` (`UID 1000`, `GID 1000`). Ensure `./data` is owned by `1000:1000` so `/admin` can write `accounts.json` and `databases.json`:

```bash
sudo chown -R 1000:1000 ./data
```

---

## 4. Build & Start Container

```bash
docker compose up -d --build
docker compose logs -f hn-mcp-db
```

Verify the container is healthy:

```bash
docker compose ps
# Check /health from inside the container:
docker exec hn-mcp-db node -e "fetch('http://127.0.0.1:3100/health').then(r=>r.json()).then(console.log)"
```

---

## 5. Configure Nginx Proxy Manager (NPM)

In **NPM Admin Web UI → Proxy Hosts → Add Proxy Host**:

### Details Tab
- **Domain Names:** `mcp.example.com`
- **Scheme:** `http`
- **Forward Hostname / IP:** `hn-mcp-db`
- **Forward Port:** `3100`
- **Block Common Exploits:** Enabled *(optional)*
- **Websockets Support:** Optional *(not required for Streamable HTTP)*

### SSL Tab
- **SSL Certificate:** Request a new SSL Certificate (Let's Encrypt)
- **Force SSL:** Enabled
- **HTTP/2 Support:** Enabled

### Advanced Tab → Custom Nginx Configuration
Add this block so Streamable HTTP (`/mcp`) responses are not buffered by Nginx:

```nginx
location /mcp {
    proxy_pass http://hn-mcp-db:3100;
    proxy_http_version 1.1;

    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Connection "";

    proxy_buffering off;
    proxy_cache off;
    chunked_transfer_encoding on;
    proxy_read_timeout 300s;
    proxy_send_timeout 300s;
}
```

---

## 6. Verify Deployment

1. **Health check:**
   ```bash
   curl -sS https://mcp.example.com/health
   ```

2. **OAuth metadata check:**
   ```bash
   curl -sS https://mcp.example.com/.well-known/oauth-protected-resource
   curl -sS https://mcp.example.com/.well-known/oauth-authorization-server
   ```

3. **Admin Management UI:**
   Open `https://mcp.example.com/admin` in your browser and sign in with `ADMIN_PASSWORD`. Use the **Databases** tab → **+ Add Database** / **Edit** → **Test Connection** → **Save & Apply**.

4. **MCP endpoint check (expects `401` + `WWW-Authenticate` without a token):**
   ```bash
   curl -i -X POST https://mcp.example.com/mcp \
     -H "Content-Type: application/json" \
     -H "Accept: application/json, text/event-stream" \
     -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
   ```

---

## 7. Common Troubleshooting

| Issue | Fix |
| :--- | :--- |
| **`502 Bad Gateway` in NPM** | Verify `hn-mcp-db` and NPM are on the exact same Docker network: `docker network inspect <your-npm-network-name>` |
| **`EACCES` when saving in `/admin`** | Run `sudo chown -R 1000:1000 ./data` on the VPS host |
| **Database connection refused from container** | If the DB is on the VPS host, use `host.docker.internal` (not `127.0.0.1`) and ensure the DB listens on the Docker bridge IP / `0.0.0.0` and is allowed by firewall. If the DB is in another container, attach it to the same Docker network and use the container name as host. |
| **Updating after code changes** | Run `git pull && docker compose up -d --build` |

---

## 8. Multi-Container Split Mode (4 Containers + Redis)

If you want separate containers for `mcp-admin`, `mcp-mssql`, `mcp-mongo`, and `mcp-pg` sharing `./data` and synced via Redis:

1. Add Redis & multi-container variables to `.env`:
   ```dotenv
   REDIS_URL=redis://<redis-container-or-host>:6379
   REDIS_PREFIX=hn-mcp-db
   REDIS_CACHE_TTL_SECONDS=60

   NPM_NETWORK=<your-npm-network-name>
   REDIS_NETWORK=<your-redis-network-name>

   ADMIN_PUBLIC_URL=https://mcp-admin.example.com
   MSSQL_PUBLIC_URL=https://mcp-mssql.example.com
   MONGO_PUBLIC_URL=https://mcp-mongo.example.com
   PG_PUBLIC_URL=https://mcp-pg.example.com
   ```
2. Start all 4 containers:
   ```bash
   docker compose -f docker-compose.multi.yml up -d --build
   ```
3. In NPM, add 4 Proxy Hosts pointing to `hn-mcp-admin:3100`, `hn-mcp-mssql:3100`, `hn-mcp-mongo:3100`, and `hn-mcp-pg:3100` (with the `location /mcp` `proxy_buffering off;` block on the 3 MCP hosts).
