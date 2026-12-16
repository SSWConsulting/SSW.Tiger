const { log } = require("../lib/logger");

const previousStatus = {
  processing: "c.status IN ('accepted', 'unconfirmed')",
  completed: "c.status IN ('accepted', 'processing', 'unconfirmed', 'failed')",
  failed: "c.status IN ('accepted', 'processing', 'unconfirmed')",
};

async function updateSubmissionStatus({
  requestId, projectName, status, dashboardUrl, passwordProtected, failureReason,
}, container) {
  const transition = previousStatus[status];
  if (!Object.hasOwn(previousStatus, status)) throw new Error("Invalid submission status");
  const operations = [
    { op: "set", path: "/status", value: status },
    { op: "set", path: "/updatedAt", value: new Date().toISOString() },
  ];
  if (status === "completed") {
    const url = new URL(dashboardUrl);
    if (url.protocol !== "https:" || !url.pathname.startsWith(`/${projectName}/`)) {
      throw new Error("Invalid submission report URL");
    }
    operations.push(
      { op: "set", path: "/dashboardPath", value: `${url.pathname.replace(/\/$/, "")}/` },
      { op: "set", path: "/passwordProtected", value: passwordProtected === true },
      { op: "set", path: "/failureReason", value: null },
    );
  }
  if (status === "failed") operations.push({ op: "set", path: "/failureReason", value: failureReason });
  try {
    await container.item(requestId, projectName).patch({
      condition: `FROM c WHERE IS_DEFINED(c.ownerId) AND ${transition}`,
      operations,
    });
  } catch (error) {
    if (![404, 412].includes(error.code)) throw error;
  }
}

async function main() {
  const [status, detail, passwordProtected] = process.argv.slice(2);
  const { UPLOAD_REQUEST_ID: requestId, UPLOAD_PROJECT_SLUG: projectName } = process.env;
  if (!requestId) return;
  const { getSubmissionsContainer } = require("../lib/cosmosClient");
  await updateSubmissionStatus({
    requestId, projectName, status, dashboardUrl: detail, passwordProtected: passwordProtected === "true", failureReason: detail,
  }, getSubmissionsContainer());
}

if (require.main === module) {
  main().catch(error => {
    log("error", "Submission status update failed", { status: process.argv[2], code: error.code });
    process.exitCode = 1;
  });
}

module.exports = { updateSubmissionStatus };
