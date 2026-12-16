const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { BlobServiceClient } = require("@azure/storage-blob");
const { DefaultAzureCredential } = require("@azure/identity");
const { detectVttSpeakerLabels } = require("./downloadTranscript");
const { validateTranscriptFilename } = require("./projectSetup");
const { log } = require("../lib/logger");

async function downloadUploadedTranscript({ env = process.env, service } = {}) {
  const { TRANSCRIPT_STORAGE_ACCOUNT: account, TRANSCRIPT_BLOB_NAME: blobName, UPLOAD_FILENAME: filename,
    UPLOAD_PROJECT_NAME: displayName, UPLOAD_PROJECT_SLUG: projectName } = env;
  if (!account || !blobName || !filename || !displayName || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(projectName || "") ||
      path.basename(filename) !== filename) throw new Error("Invalid uploaded transcript configuration");

  const { meetingDate } = validateTranscriptFilename(filename);
  service ??= new BlobServiceClient(`https://${account}.blob.core.windows.net`, new DefaultAzureCredential());
  const blob = service.getContainerClient("transcript-submissions").getBlockBlobClient(blobName);
  const properties = await blob.getProperties();
  if (!properties.contentLength || properties.contentLength > 10 * 1024 * 1024) {
    throw new Error("Invalid uploaded transcript size");
  }
  const bytes = await blob.downloadToBuffer(0, properties.contentLength, {
    conditions: { ifMatch: properties.etag },
  });
  const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);

  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "tiger-upload-"));
  const transcriptPath = path.join(directory, filename);
  await fs.writeFile(transcriptPath, content, { mode: 0o600 });
  return {
    success: true, transcriptPath, projectName, displayName, meetingDate, filename,
    meetingSubject: `${displayName} - Uploaded transcript`,
    participants: [], invitees: [], meetingDuration: "",
    vttInfo: detectVttSpeakerLabels(content),
  };
}

if (require.main === module) {
  downloadUploadedTranscript().then(result => console.log(JSON.stringify(result))).catch(error => {
    log("error", "Failed to download uploaded transcript", {
      message: error.message, code: error.code, status: error.statusCode,
    });
    console.log(JSON.stringify({ error: true, message: "Failed to download uploaded transcript." }));
    process.exitCode = 1;
  });
}

module.exports = { downloadUploadedTranscript };
