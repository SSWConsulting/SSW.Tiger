const assert = require("node:assert/strict");
const { test } = require("node:test");
const { updateSubmissionStatus } = require("./updateSubmissionStatus");

test("a published upload records the report path and later failures cannot replace Completed", async () => {
  const updates = [];
  const container = { item(requestId, project) {
    assert.equal(requestId, "request-1");
    assert.equal(project, "demo");
    return { async patch(patch) { updates.push(patch); } };
  } };
  const record = { requestId: "request-1", projectName: "demo" };
  await updateSubmissionStatus({ ...record, status: "processing" }, container);
  await updateSubmissionStatus({
    ...record, status: "completed", dashboardUrl: "https://portal.test/demo/2026-12-16-110000-1234abcd", passwordProtected: true,
  }, container);
  await updateSubmissionStatus({ ...record, status: "failed", failureReason: "Processing did not finish." }, container);

  assert.deepEqual(updates.map(({ operations }) => operations[0].value), ["processing", "completed", "failed"]);
  assert.match(updates[0].condition, /c\.status IN \('accepted', 'unconfirmed'\)/);
  assert.match(updates[2].condition, /c\.status IN \('accepted', 'processing', 'unconfirmed'\)/);
  assert.equal(updates[1].operations.find(operation => operation.path === "/dashboardPath").value,
    "/demo/2026-12-16-110000-1234abcd/");
  assert.equal(updates[1].operations.find(operation => operation.path === "/passwordProtected").value, true);
  assert.equal(updates[2].operations.find(operation => operation.path === "/failureReason").value, "Processing did not finish.");
});

test("processing stages advance in order and exclude completed or failed submissions", async () => {
  const updates = [];
  const container = { item() { return { async patch(patch) { updates.push(patch); } }; } };
  const record = { requestId: "request-1", projectName: "demo", status: "processing" };
  for (const processingStage of ["preparing", "generating", "publishing"]) {
    await updateSubmissionStatus({ ...record, processingStage }, container);
  }

  assert.deepEqual(updates.map(({ operations }) => operations.find(operation => operation.path === "/processingStage").value),
    ["preparing", "generating", "publishing"]);
  for (const { condition } of updates) {
    assert.match(condition, /c\.status IN \('accepted', 'unconfirmed'\) OR \(c\.status = 'processing'/);
    assert.doesNotMatch(condition, /'completed'|'failed'/);
  }
  assert.doesNotMatch(updates[0].condition, /c\.processingStage IN/);
  assert.match(updates[1].condition, /c\.processingStage IN \('preparing'\)/);
  assert.match(updates[2].condition, /c\.processingStage IN \('preparing', 'generating'\)/);
  await assert.rejects(updateSubmissionStatus({ ...record, processingStage: "unknown" }, container), /Invalid submission processing stage/);
  assert.equal(updates.length, 3);
});
