---
name: deploy-dashboard
description: Deploy a meeting dashboard to Azure Blob Storage (configured dashboard hostname) and persist to Cosmos DB. Use when the user wants to deploy, publish, share, or host a dashboard online.
allowed-tools: Bash
---

# Deploy Dashboard to Azure Blob Storage

Deploy a locally-generated meeting dashboard to Azure Blob Storage (served via `DASHBOARD_BASE_URL`) and save meeting data to Cosmos DB.

## Instructions

1. Determine the `<project-name>` and `<meeting-id>` from the user's request or the current working context
2. Verify the dashboard exists at `projects/{project}/{meeting-id}/dashboard/index.html`
   - If it doesn't exist, generate it first using the generate-dashboard skill
3. Run the deploy command:
   ```bash
   node processor/deploy-local.js <project-name> <meeting-id>
   ```
4. Report the deployed URL back to the user

## What It Does

The script (`processor/deploy-local.js`) reuses the same `deployer.js` as the Azure pipeline:

1. Uploads dashboard files to the private Portal reports container in Azure Blob Storage
2. Persists meeting metadata + consolidated analysis to Cosmos DB (if `COSMOS_ENDPOINT` is set)
3. Returns the report URL, which requires Portal sign-in

## Deployment URL Convention

Set `DASHBOARD_BASE_URL` to the verified Portal hostname. New dashboards use the private `reports` container. Follow `portal/README.md` for deployment validation. Use the URL from the deployment command when reporting the result.

Current example: `https://portal.sswtiger.com/{project}/{meeting-id}`

Example: `https://portal.sswtiger.com/yakshaver/2026-01-22-094557`

The Portal lists meetings at `https://portal.sswtiger.com/{project}/`.

The authenticated Portal builds project and meeting lists from the published report paths in the private container.

## Prerequisites

- Azure CLI installed and logged in (`az login`)
- `DASHBOARD_STORAGE_ACCOUNT` environment variable set in `.env`
- `DASHBOARD_BASE_URL` set to the verified Portal hostname
- `DASHBOARD_CONTAINER=reports` if set explicitly

## Output

Report:
- Deployed to: {url}
- Provide the clickable link for easy access
