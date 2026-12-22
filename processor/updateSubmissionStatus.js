const { log } = require("../lib/logger");

const previousStatus = {
  processing: "c.status IN ('accepted', 'unconfirmed')",
  completed: "c.status IN ('accepted', 'processing', 'unconfirmed', 'failed')",
  failed: "c.status IN ('accepted', 'processing', 'unconfirmed')",
};
const processingStages = ["preparing", "generating", "publishing"];

function processingTransition(stage) {
  const stageIndex = processingStages.indexOf(stage);
  if (stageIndex === -1) throw new Error("Invalid submission processing stage");
  const earlierStages = processingStages.slice(0, stageIndex).map(value => `'${value}'`);
  const canAdvance = ["NOT IS_DEFINED(c.processingStage)"];
  if (earlierStages.length) canAdvance.push(`c.processingStage IN (${earlierStages.join(", ")})`);
  // Duplicate executions must not move a submission back to an earlier phase.
  return `(${previousStatus.processing} OR (c.status = 'processing' AND (${canAdvance.join(" OR ")})))`;
}

async function updateSubmissionStatus({
  requestId, projectName, status, processingStage, dashboardUrl, passwordProtected, failureReason,
}, container) {
  if (!Object.hasOwn(previousStatus, status)) throw new Error("Invalid submission status");
  const transition = status === "processing" && processingStage
    ? processingTransition(processingStage) : previousStatus[status];
  const operations = [
    { op: "set", path: "/status", value: status },
    { op: "set", path: "/updatedAt", value: new Date().toISOString() },
  ];
  if (status === "processing" && processingStage) {
    operations.push({ op: "set", path: "/processingStage", value: processingStage });
  }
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
    if (error.code !== 412 && (status === "completed" || error.code !== 404)) throw error;
  }
}

async function recordUploadProcessingStage(stage) {
  const { TRANSCRIPT_SOURCE_TYPE: sourceType, UPLOAD_REQUEST_ID: requestId, UPLOAD_PROJECT_SLUG: projectName } = process.env;
  if (sourceType !== "uploadedTranscript" || !requestId) return;
  try {
    const { getSubmissionsContainer } = require("../lib/cosmosClient");
    await updateSubmissionStatus({ requestId, projectName, status: "processing", processingStage: stage }, getSubmissionsContainer());
  } catch (error) {
    log("error", "Submission processing stage update failed", { stage, code: error.code });
  }
}

async function recordUploadCompletion(dashboardUrl, passwordProtected) {
  const { TRANSCRIPT_SOURCE_TYPE: sourceType, UPLOAD_REQUEST_ID: requestId, UPLOAD_PROJECT_SLUG: projectName } = process.env;
  if (sourceType !== "uploadedTranscript" || !requestId) return;
  const { getSubmissionsContainer } = require("../lib/cosmosClient");
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await updateSubmissionStatus({ requestId, projectName, status: "completed", dashboardUrl, passwordProtected }, getSubmissionsContainer());
      return;
    } catch (error) {
      if (attempt === 2) {
        // The report has been published. The Portal can recover its status from the report Blob.
        log("error", "Submission completion update failed", { requestId, code: error.code });
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)));
    }
  }
}

async function main() {
  const [status, detail, passwordProtected] = process.argv.slice(2);
  const { UPLOAD_REQUEST_ID: requestId, UPLOAD_PROJECT_SLUG: projectName } = process.env;
  if (!requestId) return;
  const { getSubmissionsContainer } = require("../lib/cosmosClient");
  await updateSubmissionStatus({
    requestId, projectName, status, processingStage: status === "processing" ? detail : undefined,
    dashboardUrl: detail, passwordProtected: passwordProtected === "true", failureReason: detail,
  }, getSubmissionsContainer());
}

if (require.main === module) {
  main().catch(error => {
    log("error", "Submission status update failed", { status: process.argv[2], code: error.code });
    process.exitCode = 1;
  });
}

module.exports = { updateSubmissionStatus, recordUploadProcessingStage, recordUploadCompletion };
