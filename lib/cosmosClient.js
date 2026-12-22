/**
 * Cosmos DB Client for Tiger Meeting Dashboards
 *
 * Persists meeting metadata and consolidated analysis to Cosmos DB.
 * Uses Serverless throughput (pay-per-request) for cost efficiency.
 *
 * Auth: Uses DefaultAzureCredential (managed identity in Azure, az login locally).
 *
 * Required env vars:
 *   COSMOS_ENDPOINT  - e.g. https://tiger-cosmos.documents.azure.com:443/
 *
 * Optional env vars:
 *   COSMOS_DATABASE   - database name (default: "tiger")
 *   COSMOS_CONTAINER  - meeting container name (default: "meetings")
 *   COSMOS_PROJECT_POLICIES_CONTAINER - project policy container name (default: "projectPolicies")
 *   COSMOS_MEETING_SECURITY_CONTAINER - meeting password container name (default: "meetingSecurity")
 */

// Polyfill globalThis.crypto for @azure/identity in Node.js environments
// where the Web Crypto API isn't globally available
if (!globalThis.crypto) {
  globalThis.crypto = require("crypto");
}

const { sanitizeId } = require("./sanitize");
const { meetingSecurityId, createMeetingSecurityDocument } = require("./meetingSecurity");
const { log } = require("./logger");

const DB_NAME = process.env.COSMOS_DATABASE || "tiger";
const CONTAINER_NAME = process.env.COSMOS_CONTAINER || "meetings";
const PROJECT_POLICIES_CONTAINER_NAME =
  process.env.COSMOS_PROJECT_POLICIES_CONTAINER || "projectPolicies";
const MEETING_SECURITY_CONTAINER_NAME =
  process.env.COSMOS_MEETING_SECURITY_CONTAINER || "meetingSecurity";

let _client = null;
let _container = null;
let _projectPoliciesContainer = null;
let _meetingSecurityContainer = null;

function loadAzureCosmosDependencies() {
  try {
    const { CosmosClient } = require("@azure/cosmos");
    const { DefaultAzureCredential } = require("@azure/identity");
    return { CosmosClient, DefaultAzureCredential };
  } catch {
    throw new Error(
      "Missing Azure Cosmos dependencies. Install @azure/cosmos and @azure/identity.",
    );
  }
}

/**
 * Get the Cosmos DB container (lazy singleton).
 * Database and container are created by Bicep — this just connects.
 */
function getContainer() {
  if (_container) return _container;

  const endpoint = process.env.COSMOS_ENDPOINT;

  if (!endpoint) {
    throw new Error(
      "COSMOS_ENDPOINT is required. Set it to your Cosmos DB account endpoint.",
    );
  }

  const { CosmosClient, DefaultAzureCredential } = loadAzureCosmosDependencies();
  _client = new CosmosClient({
    endpoint,
    aadCredentials: new DefaultAzureCredential(),
  });

  _container = _client.database(DB_NAME).container(CONTAINER_NAME);
  return _container;
}

function getProjectPoliciesContainer() {
  if (_projectPoliciesContainer) return _projectPoliciesContainer;
  if (!_client) getContainer();
  _projectPoliciesContainer = _client.database(DB_NAME).container(PROJECT_POLICIES_CONTAINER_NAME);
  return _projectPoliciesContainer;
}

function getMeetingSecurityContainer() {
  if (_meetingSecurityContainer) return _meetingSecurityContainer;
  if (!_client) getContainer();
  _meetingSecurityContainer = _client.database(DB_NAME).container(MEETING_SECURITY_CONTAINER_NAME);
  return _meetingSecurityContainer;
}

function getSubmissionsContainer() {
  if (!_client) getContainer();
  return _client.database(DB_NAME).container("submissions");
}


/**
 * Upsert a meeting record to Cosmos DB.
 *
 * @param {Object} params
 * @param {string} params.projectName    - e.g. "yakshaver"
 * @param {string} params.meetingId      - e.g. "2026-01-22-094557"
 * @param {string} params.meetingDate    - e.g. "2026-01-22"
 * @param {string} params.dashboardPath  - path relative to storage root (e.g. "general/2026-01-22")
 * @param {Object} params.consolidated   - full consolidated.json content
 * @param {Object} [params.metadata]     - optional extra metadata
 * @param {Object} [params.teamsMeeting] - Teams organizer/meeting/participants, for the organizer check
 * @param {Object} [deps]
 * @param {Object} [deps.container]      - meetings container (tests pass a fake)
 * @returns {Object} the upserted document
 */
async function upsertMeeting({
  projectName,
  meetingId,
  meetingDate,
  dashboardPath,
  consolidated,
  metadata = {},
  teamsMeeting = null,
}, { container } = {}) {
  const missing = [
    !projectName && "projectName",
    !meetingId && "meetingId",
    !meetingDate && "meetingDate",
    !dashboardPath && "dashboardPath",
  ].filter(Boolean);

  if (missing.length > 0) {
    throw new Error(`upsertMeeting: missing required fields: ${missing.join(", ")}`);
  }

  container = container || getContainer();

  const sanitizedProject = sanitizeId(projectName) || "general";
  const sanitizedMeetingId = sanitizeId(meetingId);

  const document = {
    id: `${sanitizedProject}-${sanitizedMeetingId}`,
    type: "meeting",
    projectName: sanitizedProject,
    meetingId,
    meetingDate,
    dashboardPath,
    consolidated,
    metadata,
    updatedAt: new Date().toISOString(),
  };
  if (teamsMeeting) document.teamsMeeting = teamsMeeting;

  // CheckMeetingOrganizers patches organizerAlertSentAt onto this document.
  // The upsert replaces the whole document, so carry the marker over or
  // reprocessing an alerted meeting would let the next check alert it again.
  const existing = await readItemOrNull(container, document.id, sanitizedProject);
  if (existing?.organizerAlertSentAt) {
    document.organizerAlertSentAt = existing.organizerAlertSentAt;
  }

  const { resource } = await container.items.upsert(document);
  return resource;
}

async function readItemOrNull(container, id, partitionKey) {
  try {
    const { resource } = await container.item(id, partitionKey).read();
    return resource ?? null;
  } catch (err) {
    if (err.code === 404) return null;
    throw err;
  }
}

function projectPolicyId(projectName) {
  const sanitizedProject = sanitizeId(projectName) || "general";
  return `projectPolicy-${sanitizedProject}`;
}

async function getProjectPolicy(projectName, options = {}) {
  const container = getProjectPoliciesContainer();
  const sanitizedProject = sanitizeId(projectName) || "general";
  const policyId = projectPolicyId(sanitizedProject);

  log("info", "Reading project security policy", {
    container: PROJECT_POLICIES_CONTAINER_NAME,
    projectName,
    sanitizedProject,
    policyId,
    partitionKey: sanitizedProject,
  });

  try {
    if (options.requireContainer) {
      await container.read();
    }
    const { resource } = await container
      .item(policyId, sanitizedProject)
      .read();
    log("info", "Project security policy read result", {
      container: PROJECT_POLICIES_CONTAINER_NAME,
      projectName,
      sanitizedProject,
      policyId,
      partitionKey: sanitizedProject,
      found: !!resource,
      passwordProtectionEnabled: !!resource?.passwordProtectionEnabled,
    });
    return resource;
  } catch (err) {
    if (err.code === 404 && !isCosmosInfrastructureNotFound(err)) {
      log("info", "Project security policy not found", {
        container: PROJECT_POLICIES_CONTAINER_NAME,
        projectName,
        sanitizedProject,
        policyId,
        partitionKey: sanitizedProject,
      });
      return null;
    }
    throw err;
  }
}

function isCosmosInfrastructureNotFound(err) {
  const message = String(err?.message || "");
  const body = String(err?.body || "");
  return [
    "Owner resource does not exist",
    "Database",
    "database",
    "Collection",
    "collection",
    "Container",
    "container",
  ].some((needle) => message.includes(needle) || body.includes(needle));
}

async function upsertProjectPolicy({
  projectName,
  passwordProtectionEnabled = false,
  projectAdmins = [],
  updatedBy = "",
}) {
  const container = getProjectPoliciesContainer();
  const sanitizedProject = sanitizeId(projectName) || "general";
  const policyId = projectPolicyId(sanitizedProject);
  const normalizedAdmins = [...new Set(
    (projectAdmins || [])
      .map((email) => String(email || "").trim().toLowerCase())
      .filter(Boolean),
  )];

  const document = {
    id: policyId,
    type: "projectPolicy",
    projectName: sanitizedProject,
    passwordProtectionEnabled: !!passwordProtectionEnabled,
    projectAdmins: normalizedAdmins,
    updatedAt: new Date().toISOString(),
    updatedBy,
  };

  log("info", "Upserting project security policy", {
    container: PROJECT_POLICIES_CONTAINER_NAME,
    projectName,
    sanitizedProject,
    policyId,
    partitionKey: sanitizedProject,
    passwordProtectionEnabled: document.passwordProtectionEnabled,
    projectAdminCount: normalizedAdmins.length,
    updatedBy,
  });

  const { resource } = await container.items.upsert(document);
  return resource;
}

async function listProjectPolicies() {
  const container = getProjectPoliciesContainer();
  const { resources } = await container.items
    .query("SELECT * FROM c WHERE c.type = 'projectPolicy'")
    .fetchAll();
  return resources;
}

async function getMeetingSecurity(projectName, meetingId) {
  const container = getMeetingSecurityContainer();
  const sanitizedProject = sanitizeId(projectName) || "general";
  const id = meetingSecurityId(sanitizedProject, meetingId);

  try {
    const { resource } = await container
      .item(id, sanitizedProject)
      .read();
    return resource;
  } catch (err) {
    if (err.code === 404 && !isCosmosInfrastructureNotFound(err)) return null;
    throw err;
  }
}

async function upsertMeetingSecurity({
  projectName,
  meetingId,
  passwordEnabled,
  passwordEncryption,
  encryptedAt,
  updatedBy = "system",
}) {
  const document = createMeetingSecurityDocument({
    projectName,
    meetingId,
    passwordEnabled,
    passwordEncryption,
    encryptedAt,
    updatedBy,
  });

  const container = getMeetingSecurityContainer();
  const { resource } = await container.items.upsert(document);
  return resource;
}

async function listMeetingSecurityByProject(projectName) {
  const container = getMeetingSecurityContainer();
  const sanitizedProject = sanitizeId(projectName) || "general";
  const { resources } = await container.items
    .query({
      query: "SELECT * FROM c WHERE c.projectName = @projectName AND c.type = 'meetingSecurity'",
      parameters: [{ name: "@projectName", value: sanitizedProject }],
    })
    .fetchAll();
  return resources;
}

/**
 * Build the SQL for queryMeetings. Split out so the query text and parameters
 * can be tested without a Cosmos account.
 *
 * @param {Object} params
 * @param {string} params.projectName       - project to query
 * @param {string} [params.startDate]       - inclusive start date (YYYY-MM-DD)
 * @param {string} [params.endDate]         - inclusive end date (YYYY-MM-DD)
 * @param {boolean} [params.excludeConsolidated] - if true, omit the large consolidated field
 * @param {string} [params.beforeMeetingId] - only meetings whose ID sorts before this one
 * @param {string[]} [params.excludeMeetingIds] - meeting IDs to leave out
 * @param {boolean} [params.requireConsolidated] - skip records saved without analysis
 * @param {number} [params.limit]           - max records to return
 * @returns {{ query: string, parameters: Object[], partitionKey: string }}
 */
function buildMeetingsQuery({
  projectName,
  startDate,
  endDate,
  excludeConsolidated = false,
  beforeMeetingId,
  excludeMeetingIds = [],
  requireConsolidated = false,
  limit,
}) {
  const selectFields = excludeConsolidated
    ? "c.id, c.projectName, c.meetingId, c.meetingDate, c.dashboardPath, c.metadata, c.updatedAt"
    : "*";

  const sanitizedProject = sanitizeId(projectName) || "general";
  let query = `SELECT ${selectFields} FROM c WHERE c.projectName = @projectName AND (NOT IS_DEFINED(c.type) OR c.type = 'meeting')`;
  const parameters = [{ name: "@projectName", value: sanitizedProject }];

  if (startDate) {
    query += " AND c.meetingDate >= @startDate";
    parameters.push({ name: "@startDate", value: startDate });
  }
  if (endDate) {
    query += " AND c.meetingDate <= @endDate";
    parameters.push({ name: "@endDate", value: endDate });
  }
  if (beforeMeetingId) {
    query += " AND c.meetingId < @beforeMeetingId";
    parameters.push({ name: "@beforeMeetingId", value: beforeMeetingId });
  }
  if (excludeMeetingIds.length > 0) {
    query += " AND NOT ARRAY_CONTAINS(@excludeMeetingIds, c.meetingId)";
    parameters.push({ name: "@excludeMeetingIds", value: excludeMeetingIds });
  }
  if (requireConsolidated) {
    query += " AND IS_DEFINED(c.consolidated) AND NOT IS_NULL(c.consolidated)";
  }

  // Meeting IDs start with YYYY-MM-DD-HHmmss, so ID order is chronological.
  // Single-field ORDER BY works on the default index, unlike a
  // meetingDate + meetingId pair which would need a composite index.
  query += " ORDER BY c.meetingId DESC";
  if (limit) {
    query += " OFFSET 0 LIMIT @limit";
    parameters.push({ name: "@limit", value: limit });
  }

  return { query, parameters, partitionKey: sanitizedProject };
}

/**
 * Query a project's meetings, newest first. Takes the same params as
 * buildMeetingsQuery.
 *
 * @returns {Object[]} matching meeting records
 */
async function queryMeetings(params) {
  const container = getContainer();
  const { query, parameters, partitionKey } = buildMeetingsQuery(params);

  // Every meeting in a project shares its partition (/projectName)
  const { resources } = await container.items
    .query({ query, parameters }, { partitionKey })
    .fetchAll();

  return resources;
}

/**
 * Get a single meeting record.
 *
 * @param {string} projectName
 * @param {string} meetingId
 * @returns {Object|null} the meeting record or null
 */
async function getMeeting(projectName, meetingId) {
  const container = getContainer();
  const sanitizedProject = sanitizeId(projectName) || "general";
  const id = `${sanitizedProject}-${sanitizeId(meetingId)}`;

  try {
    const { resource } = await container
      .item(id, sanitizedProject)
      .read();
    return resource;
  } catch (err) {
    if (err.code === 404) return null;
    throw err;
  }
}

/**
 * Build the query for findPriorMeetingSubject. Split out for the same reason
 * as buildMeetingsQuery.
 *
 * @param {string} onlineMeetingId - Graph online meeting ID (shared by every occurrence of a series)
 * @returns {{ query: string, parameters: Object[] }}
 */
function buildPriorSubjectQuery(onlineMeetingId) {
  return {
    query:
      "SELECT TOP 1 c.projectName, c.meetingId, c.teamsMeeting.subject AS subject FROM c " +
      "WHERE c.type = 'meeting' AND c.teamsMeeting.onlineMeetingId = @onlineMeetingId " +
      "AND IS_STRING(c.teamsMeeting.subject) AND LENGTH(c.teamsMeeting.subject) > 0 " +
      "ORDER BY c.meetingId DESC",
    parameters: [{ name: "@onlineMeetingId", value: onlineMeetingId }],
  };
}

/**
 * The subject stored by the latest earlier run of the same Teams meeting.
 * Graph stops returning a meeting's subject once its organizer is disabled,
 * but a recurring series keeps one online meeting ID, so an earlier run
 * still knows it. Queries across partitions, since the project is what the
 * caller is trying to find.
 *
 * @param {string} onlineMeetingId
 * @param {Object} [deps]
 * @param {Object} [deps.container] - meetings container (tests pass a fake)
 * @returns {{ subject: string, projectName: string, meetingId: string }|null}
 */
async function findPriorMeetingSubject(onlineMeetingId, { container } = {}) {
  if (!onlineMeetingId) return null;

  container = container || getContainer();
  const { resources } = await container.items
    .query(buildPriorSubjectQuery(onlineMeetingId))
    .fetchAll();

  return resources[0] || null;
}

/**
 * List all projects (distinct project names).
 *
 * @returns {string[]} array of project names
 */
async function listProjects() {
  const container = getContainer();

  const { resources } = await container.items
    .query("SELECT DISTINCT VALUE c.projectName FROM c")
    .fetchAll();

  return resources;
}

module.exports = {
  getContainer,
  getProjectPoliciesContainer,
  getMeetingSecurityContainer,
  getSubmissionsContainer,
  upsertMeeting,
  buildMeetingsQuery,
  queryMeetings,
  getMeeting,
  buildPriorSubjectQuery,
  findPriorMeetingSubject,
  listProjects,
  getProjectPolicy,
  upsertProjectPolicy,
  listProjectPolicies,
  getMeetingSecurity,
  upsertMeetingSecurity,
  listMeetingSecurityByProject,
  isCosmosInfrastructureNotFound,
};
