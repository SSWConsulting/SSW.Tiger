# TIGER Portal

An authenticated portal for SSW staff to browse projects, meeting lists and HTML meeting reports. Reports are listed from private Blob storage and enriched with Cosmos metadata when available. Reports without Cosmos records remain visible. Password-protected reports retain their existing password requirement.

## Architecture

The Portal is a standalone Next.js / React application with a custom Node server. It runs independently of the transcript-processing pipeline and Graph webhook authentication.

- `src/server.js` and `src/nextRenderer.js`: application startup and Next.js integration.
- `src/app.js`: request routing and authorization before rendering pages or streaming reports.
- `src/components.js` and `pages/`: shared React components, pages and styles.
- `src/auth.js`, `src/users.js` and `src/storage.js`: OIDC, user access and data services.

The home page lists projects. `/{project}/` and `/{project}/index.html` render the project's meeting list directly from published report paths; static project indexes are not required. Individual report HTML is streamed unchanged from private storage after authorization, with a CSP sandbox that isolates scripts from the Portal origin. Password unlock scripts and charts can run, but cannot read Portal pages or session data. New reports pin CDN versions and use SRI for Alpine and Chart.js. The Tailwind v3 CDN lacks CORS support, so its pinned script relies on sandbox isolation rather than SRI. Historical report scripts are isolated by the same response policy.

Only `/_next/static/` build assets are public after host validation. Page props contain authorized user/profile summaries and project data; tokens and storage clients stay on the server.

## Authentication and access

Sign-in uses IdentityServer Authorization Code with PKCE S256. The Portal is a public OIDC client and requires no client secret. It requests `openid profile email offline_access ssw-tiger-api`; the API audience is `tiger`.

Admission requires a signed `email_verified=true` claim and an email domain that exactly matches an SSW office domain (`ssw.com.au`, `ssw.fr`; override with comma-separated `PORTAL_STAFF_EMAIL_DOMAINS`). Within the same issuer, login identities with the same verified email map to one internal TIGER user. TIGER owns roles and activation status; token role claims do not grant permissions. Every protected request checks the current Cosmos account and mailbox block status. All active eligible staff see the same reports; there is no per-meeting ACL or administrator UI.

Users and identity mappings are stored in Cosmos `tiger/users`, partitioned by `/id`. Access and refresh tokens remain in private server-side session storage. The browser receives a Secure, HttpOnly cookie. Sessions have a fixed 30-day maximum; refresh does not extend it. Logout removes the local session and attempts refresh-token revocation.

IdentityServer integration endpoints:

| Endpoint | Purpose |
|---|---|
| `POST /api/User/Register` | Provision an eligible user from a validated Bearer token |
| `GET /api/User/MyRoles` | Return TIGER-owned roles for the signed user |
| `GET /api/me` | Return the current authorized user via session or scoped Bearer token |

Registration and role callbacks also accept IdentityServer's scope-less internal tokens with a maximum issued lifetime of 300 seconds. Other Bearer requests require the `ssw-tiger-api` scope. Issuer, signature, audience, expiry and client identity are validated.

## Configuration

Use `.env.example` as the configuration reference. Keep local `.env` files untracked.

| Setting | Purpose |
|---|---|
| `PORTAL_ORIGIN` | Canonical HTTPS origin, matching the IdentityServer callback registration |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_API_AUDIENCE` | IdentityServer issuer, public client and API audience |
| `DASHBOARD_STORAGE_ACCOUNT`, `DASHBOARD_CONTAINER` | Report storage account and private report container (`reports`) |
| `TRANSCRIPT_STORAGE_ACCOUNT` | Function runtime storage account for .vtt uploads. Leave empty to hide the upload entry point. |
| `PORTAL_SESSION_CONTAINER` | Private session container (`portal-sessions`) |
| `COSMOS_ENDPOINT`, `COSMOS_DATABASE`, `PORTAL_USER_CONTAINER` | Cosmos account, database and users container |
| `KEY_VAULT_URL` | The processor's environment Key Vault URL, used to decrypt report passwords for submitters |
| `PORTAL_LEGACY_HOSTS` | Legacy hosts redirected to the canonical origin, preserving path and query |
| `PORT` | HTTP listener port |

Azure data access uses managed identity in hosting and `DefaultAzureCredential` for local development. The runtime identity needs read access to reports and meeting metadata, and write access to sessions and users.

To enable uploads, provision the Cosmos `submissions` container with `infra/main.bicep` before deploying the Portal, queue Function and processor image. The runtime identities need read and write access to that container. Apply `manageTranscriptUploadRoles=true` using an identity permitted to assign roles, or verify the shared runtime identity already has Blob Data Contributor on `transcript-submissions` and Queue Data Message Sender on `transcript-notifications`. Set `transcriptStorageAccountName` to the Function runtime account and configure the Job to publish to the private report container.

Signed-in users can submit WebVTT files up to 10 MB with the meeting date and track them in **My uploads**. The view only returns records owned by the current Portal user and links to the report once the Job has published it. A submission with an unconfirmed queue or Job outcome stays visible as **Status unavailable** and can recover when the Job updates the record or the Portal finds its published report. Historical Static Web Apps submissions use a different owner identity and require a verified mapping before they can appear here.

For a completed protected upload, **My uploads** shows the uploader the current report password. The Portal reads the encrypted record from `meetingSecurity` and decrypts it using the versioned Key Vault secret. The shared runtime identity needs permission to read both. Configure `KEY_VAULT_URL` on existing Portal apps before the first release with password display. If the password is unavailable, the page keeps the report link and asks the uploader to contact the TIGER owner. Operators can retrieve the password with `npm run tiger:security -- show --project <slug> --meeting-id <id>`.

New reports are stored in the private `reports` container and linked through the Portal origin configured by `DASHBOARD_BASE_URL`. The authenticated Portal generates project and meeting lists on request. For historical `$web` reports, `scripts/migrate-reports.js` provides copy, verification and manifest-based cleanup. Historical report redirects are managed separately. To manage a password on a historical `$web` copy, explicitly set `DASHBOARD_CONTAINER=$web` for the security command.

The staging pipeline targets `portal.sswtiger.com` and the private `reports` container. Apply both settings to the Function App and Container App Job. The Function forwards `DASHBOARD_CONTAINER` when overriding the job environment.

## Local development

Requires Node.js 22 or later and access to the configured IdentityServer, Blob storage and Cosmos resources.

```sh
npm ci --prefix portal
npm run build:ui --prefix portal
npm run build:css --prefix portal
node --env-file=portal/.env portal/src/server.js --dev
```

The shadcn/ui registry components in `src/ui` retain the upstream implementation. Apply TIGER-specific styles through `src/portalUi.js`, the component's props, and `src/styles/portal.css`. The `build:ui` command compiles the registry's TSX sources to shared ES modules for Next.js and the plain Node.js server. After adding or updating registry components, run `npm run build:ui --prefix portal` again. When editing utility classes or the theme during development, run `npm run build:css --prefix portal -- --watch` in a separate terminal.

Use an HTTPS development reverse proxy whose origin matches `PORTAL_ORIGIN`, with its callback registered in IdentityServer. Cookies are Secure in every environment.

For a production build:

```sh
npm run build --prefix portal
npm start --prefix portal
```

## Validation

Run from the repository root:

```sh
npm test --prefix portal
npm run test:next --prefix portal
node --test scripts/portal-*.test.mjs
```

The suites cover OIDC/token validation, account linking, access checks, sessions, report passthrough, redirects and real Next.js rendering with synthetic data. They do not establish acceptance against live IdentityServer or Azure services.

Release utilities are in `../scripts/portal-release.mjs` (source packaging and configuration checks) and `../scripts/portal-smoke.mjs` (deployed revision and authentication smoke checks). Infrastructure templates are in `../infra/portal*.bicep`.

Portal releases use Oryx with `npm ci --prefer-offline --no-audit --no-fund` and persistent npm / Next.js compiler caches under `/home/portal-build-cache/`, configured in `infra/portal.bicep`. Local builds use the normal `.next/cache`; set `PORTAL_BUILD_CACHE_DIR` only when a separate persistent compiler cache is needed. Cache failures fall back to a normal build, and failed builds do not publish their cache.

App Service runs the custom server with the complete installed `node_modules`. Next.js tracing excludes that directory to avoid scanning dependencies for a trimmed deployment bundle. A future move to standalone/serverless packaging must remove this exclusion and validate the resulting runtime dependencies.

After packaging and environment preflight, deploy with `node scripts/portal-release.mjs deploy /absolute/path/portal.zip` from the repository root, using the same `TARGET`, `OPERATION`, `PORTAL_APP_NAME`, `PORTAL_RESOURCE_GROUP`, `PORTAL_ORIGIN`, `OIDC_ISSUER`, `AZURE_SUBSCRIPTION_ID` and full commit `REVISION` as the release. `AZURE_CLI_PATH` optionally selects the Azure CLI executable. The helper uses Kudu's async ZIP API, follows that deployment's status URL (including pending HTTP 202 responses), restarts only after a successful build, and verifies the expected revision and authentication. Build and readiness checks each allow up to 15 minutes. Upload acceptance alone is not deployment success.
