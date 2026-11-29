# On-Prem fraiOS Semantic Layer MCP (`/mcp/v1/manage`)

On customer sites where `semantic-layer` runs in a self-hosted or on-device lane, `cxs2` never relays Semantic Layer traffic through the SaaS cloud. Instead, `synmetrix` (`services/cubejs`) mounts a stateless Streamable HTTP MCP 2.x endpoint directly at `/mcp/v1/manage`, with `cxs2` remaining the sole OAuth 2.1 Authorization Server and ES256 JWT mint.

## Endpoints

| Path | Method | Purpose |
| --- | --- | --- |
| `/.well-known/oauth-protected-resource/mcp/v1/manage` | `GET` | RFC 9728 Protected Resource Metadata pointing to `cxs2` (`authorization_servers`) |
| `/mcp/v1/manage` | `POST` | Stateless Streamable HTTP MCP 2.x JSON-RPC (supports `?mode=read` and `?groups=identity,dashboards`) |
| `/mcp/v1/manage` | `DELETE`, `OPTIONS` | Stateless session teardown / CORS preflight (`204`) |
| `/mcp/v1/manage` | `GET` | Returns `405 Method Not Allowed` |

`services/client/nginx/default.conf.template` proxies both paths to `$upstream_cubejs` so deployments fronted by Nginx or direct CubeJS ingress work identically.

## Authentication & Offline Verification

1. `verifyFraiOSToken` (`services/cubejs/src/utils/workosAuth.js`) verifies **ES256** site-bound JWTs offline against `cxs2`'s `/api/v1/auth/jwks` (`FRAIOS_JWKS_URL` or `${FRAIOS_OAUTH_ISSUER || CXS2_URL}/api/v1/auth/jwks`) with zero shared `TOKEN_SECRET` on site.
2. Enforces `provider === "mcp-oauth"`, required `exp`, `accountId`, `userId`, exact `aud` matching `<publicUrl>/mcp/v1/manage`, `siteId` matching `FRAIOS_SITE_ID` (when configured), and OAuth scopes (`mcp:manage`, `mcp:manage:dashboards`, or `mcp:manage:read`).
3. Forwards the verified acting JWT verbatim (`Authorization: Bearer <token>`) to local `/api/v1/*` and `/v1/graphql` routes without re-minting, stamping `x-cxs-surface: mcp` and base64url `x-cxs-why`.

## Environment Variables

| Variable | Description |
| --- | --- |
| `FRAIOS_OAUTH_ISSUER` / `CXS2_URL` | Canonical `cxs2` origin (e.g. `https://app.fraios.dev`); derives `/api/v1/auth/jwks` when `FRAIOS_JWKS_URL` is unset |
| `FRAIOS_JWKS_URL` | Optional explicit ES256 JWKS URL override |
| `FRAIOS_SITE_ID` / `SITE_ID` | Expected `siteId` claim on site-bound ES256 tokens |
| `FRAIOS_REQUIRE_ES256` | Set `true` on customer sites to reject HS256 tokens fail-closed |
| `SITE_MCP_PUBLIC_URL` / `SYNMETRIX_PUBLIC_URL` | Canonical public HTTPS origin advertised in RFC 9728 metadata and checked against JWT `aud` |

## Hosted Tools, Resources & Prompts

- **Tools** (every tool requires plain-language `why`, 1–500 chars; read-only mode prunes write actions and rejects mutations with `403 FORBIDDEN`):
  - `site.whoami` (`action="get"`)
  - `manage.semantic_layer` (`overview`, `list_datasources`, `list_tables`, `probe_table`, `list_branches`, `list_files`, `read_file` [line-windowed + `hiddenCharactersWarning`], `validate`, `save_file`, `delete_file`, `create_branch`, `delete_branch`, `generate_models`, `smart_generate`, `query` [with optional `includeSql`], `run_sql`, `list_versions`, `diff_versions`, `rollback`, `query_logs`, `refresh_compiler`)
  - `manage.analytics_models` (`list_datasources`, `list_cubes`, `describe_cube`, `discover_dynamic`, `dimension_values`, `preview_query` [max 25 rows])
  - `manage.dashboards` (`action="smoke_test"` — bounded panel execution against local CubeJS, max 15 panels & 3 sample rows)
- **Resources**: `site://guide`, `manage://semantic-layer/guide`, `fraios://cubes/{cubeName}`
- **Prompts**: `author-semantic-model`

## Running Tests

```bash
cd services/cubejs
node --experimental-test-module-mocks --test src/utils/__tests__/workosAuth.test.js src/siteMcp/__tests__/siteMcp.test.js
```
