const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const { describe, it } = require("node:test");

const { DASHBOARD_HTML_CACHE_CONTROL } = require("../lib/dashboardBlob");
const { buildDashboardUploadArgs, deployDashboard, teamsMeetingFromEnv } = require("./deployer");

describe("dashboard deployment upload arguments", () => {
  it("stores the project display name on reports without a project index", () => {
    const args = buildDashboardUploadArgs({ dashboardDir: '/tmp/dashboard', blobDestination: 'reports/yak/meeting', storageAccount: 'satiger', displayName: 'YakShaver \u56e2\u961f' });
    assert.equal(args[args.indexOf('--metadata') + 1], `displayname=${encodeURIComponent('YakShaver \u56e2\u961f')}`);
  });
  it("sets the shared cache policy on batch uploads", () => {
    const args = buildDashboardUploadArgs({
      dashboardDir: "C:\\temp\\dashboard",
      blobDestination: "reports/crm/2026-07-16-120000",
      storageAccount: "satigerstagingweb",
    });

    const cacheControlIndex = args.indexOf("--content-cache-control");
    assert.notEqual(cacheControlIndex, -1);
    assert.equal(args[cacheControlIndex + 1], DASHBOARD_HTML_CACHE_CONTROL);
  });
});

describe("deployDashboard", () => {
  const meeting = { dashboardPath: "/tmp/x/index.html", projectName: "tina", meetingId: "2026-10-13-130104" };

  function configure(t, overrides = {}) {
    const settings = {
      DASHBOARD_STORAGE_ACCOUNT: "satigertest",
      DASHBOARD_CONTAINER: undefined,
      DASHBOARD_BASE_URL: "https://portal.test",
      COSMOS_ENDPOINT: undefined,
      AZURE_CLIENT_ID: undefined,
      NODE_ENV: "development",
      ...overrides,
    };
    function setEnv(key, value) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    const saved = Object.keys(settings).map((key) => [key, process.env[key]]);
    t.after(() => saved.forEach(([key, value]) => setEnv(key, value)));
    Object.entries(settings).forEach(([key, value]) => setEnv(key, value));
  }

  it("uploads to reports by default and returns the configured Portal link", async (t) => {
    configure(t);
    const az = t.mock.method(childProcess, "execFileSync", () => "");
    const result = await deployDashboard(meeting);
    assert.equal(result.deployedUrl, "https://portal.test/tina/2026-10-13-130104");
    assert.equal(az.mock.callCount(), 1);
    const [command, args] = az.mock.calls[0].arguments;
    assert.equal(command, "az");
    assert.equal(args[args.indexOf("--destination") + 1], "reports/tina/2026-10-13-130104");
  });

  it("rejects old and custom storage destinations before running Azure CLI", async (t) => {
    configure(t);
    const az = t.mock.method(childProcess, "execFileSync", () => "");
    for (const container of ["$web", "custom-destination"]) {
      process.env.DASHBOARD_CONTAINER = container;
      await assert.rejects(deployDashboard(meeting), /Portal reports container/);
    }
    assert.equal(az.mock.callCount(), 0);
  });

  it("requires a Portal base URL before uploading", async (t) => {
    configure(t, { DASHBOARD_BASE_URL: undefined });
    const az = t.mock.method(childProcess, "execFileSync", () => "");
    await assert.rejects(deployDashboard(meeting), /Dashboard base URL is required/);
    assert.equal(az.mock.callCount(), 0);
  });

  it("requires password protection when the dashboard quotes protected meetings", async (t) => {
    configure(t);
    await assert.rejects(
      deployDashboard({ ...meeting, requireProtection: true }),
      /without password protection/,
    );
  });
});

describe("teamsMeetingFromEnv", () => {
  it("captures the Teams organizer, meeting and participants for the organizer check", () => {
    const ref = teamsMeetingFromEnv({
      GRAPH_USER_ID: "organizer-1",
      GRAPH_MEETING_ID: "meeting-1",
      GRAPH_TRANSCRIPT_ID: "notified-transcript",
      PROCESSED_TRANSCRIPT_ID: "recovered-transcript",
      MEETING_SUBJECT: "SSW Design - Sprint Review",
      PARTICIPANTS_JSON: JSON.stringify([{ userId: "organizer-1" }, { userId: "user-2" }, { userId: "user-2" }, {}]),
    });

    assert.deepEqual(ref, {
      organizerUserId: "organizer-1",
      onlineMeetingId: "meeting-1",
      transcriptId: "recovered-transcript",
      subject: "SSW Design - Sprint Review",
      participantUserIds: ["organizer-1", "user-2"],
    });
  });

  it("returns null for local runs that have no Teams meeting", () => {
    assert.equal(teamsMeetingFromEnv({}), null);
    assert.equal(teamsMeetingFromEnv({ GRAPH_USER_ID: "organizer-1" }), null);
  });

  it("keeps the meeting reference when the participant list is unreadable", () => {
    const ref = teamsMeetingFromEnv({ GRAPH_USER_ID: "o", GRAPH_MEETING_ID: "m", PARTICIPANTS_JSON: "not json" });
    assert.deepEqual(ref.participantUserIds, []);
    assert.equal(ref.subject, "");
    assert.equal(ref.transcriptId, null);
  });

  it("falls back to the notified transcript ID when the download step reported none", () => {
    const ref = teamsMeetingFromEnv({ GRAPH_USER_ID: "o", GRAPH_MEETING_ID: "m", GRAPH_TRANSCRIPT_ID: "notified" });
    assert.equal(ref.transcriptId, "notified");
  });
});
