import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { createTranscriptUploads, projectSlug, readTranscriptUpload } from '../src/transcriptUploads.js';
import { SubmissionStore } from '../src/submissionStore.js';

const require = createRequire(import.meta.url);
const { buildJobEnv } = require('../../azure-function/src/functions/jobEnv.js');
const { downloadUploadedTranscript } = require('../../processor/downloadUploadedTranscript.js');
const { sanitizeId } = require('../../lib/sanitize.js');
const { validateTranscriptFilename } = require('../../processor/projectSetup.js');

const account = 'satigertest';
const bytes = Buffer.from('WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n<v Staff>Hello</v>');
const upload = { project: { slug: 'demo', displayName: 'Demo' }, meetingDate: '2026-11-03', bytes };
const user = { id: 'staff-id' };
const credential = { async getToken(scope) {
  assert.equal(scope, 'https://storage.azure.com/.default');
  return { token: 'fake-token' };
} };

test('Portal upload queues a private Blob reference the processor can read', async t => {
  let stored;
  const container = { getBlockBlobClient(name) { return { async upload(buffer, size, options) {
    assert.equal(size, bytes.length);
    assert.equal(options.conditions.ifNoneMatch, '*');
    stored = { name, buffer };
  } }; } };
  let message;
  let record;
  const uploads = createTranscriptUploads(account, credential, {
    container, now: () => new Date('2026-12-16T00:00:00Z'),
    submissions: { async create(data) { record = data; } },
    async send(url, { method, headers, body }) {
      assert.equal(url, `https://${account}.queue.core.windows.net/transcript-notifications/messages`);
      assert.equal(method, 'POST');
      assert.equal(headers.Authorization, 'Bearer fake-token');
      message = JSON.parse(Buffer.from(body.match(/<MessageText>([^<]+)/)[1], 'base64').toString('utf8'));
      assert.equal(message.source.blobName, stored.name);
      assert.equal(record.requestId, message.requestId);
      assert.equal(record.ownerId, message.actor.subject);
      return new Response(null, { status: 201 });
    },
  });
  const result = await uploads.submit(upload, user);
  assert.equal(result.requestId, message.requestId);
  assert.equal(message.actor.subject, user.id);
  assert.equal(message.sourceType, 'uploadedTranscript');
  assert.ok(!JSON.stringify(message).includes('Hello'));

  const env = Object.fromEntries(buildJobEnv({ upload: message, env: { DASHBOARD_CONTAINER: 'reports' } })
    .map(({ name, value }) => [name, value]));
  assert.equal(env.UPLOAD_REQUEST_ID, record.requestId);
  const downloaded = await downloadUploadedTranscript({ env, service: { getContainerClient(name) {
    assert.equal(name, 'transcript-submissions');
    return { getBlockBlobClient(name) {
      assert.equal(name, stored.name);
      return {
        async getProperties() { return { contentLength: stored.buffer.length, etag: 'etag' }; },
        async downloadToBuffer(offset, count, { conditions }) {
          assert.equal(offset, 0);
          assert.equal(count, bytes.length);
          assert.equal(conditions.ifMatch, 'etag');
          return stored.buffer;
        },
      };
    } };
  } } });
  t.after(() => rm(dirname(downloaded.transcriptPath), { recursive: true, force: true }));
  assert.equal(downloaded.projectName, 'demo');
  assert.deepEqual(downloaded.vttInfo.taggedSpeakers, ['Staff']);
  assert.match(validateTranscriptFilename(downloaded.transcriptPath).meetingId, /^2026-11-03-110000-[a-f0-9]{8}$/);
  assert.equal(record.meetingId, validateTranscriptFilename(downloaded.transcriptPath).meetingId);
});

test('a published upload recovers its owned report and status when the completion write was lost', async () => {
  const requestId = '12345678-1234-1234-1234-123456789abc';
  const meetingId = `2026-12-16-110000-${createHash('sha256').update(requestId).digest('hex').slice(0, 8)}`;
  const submittedAt = '2026-12-16T00:00:00.000Z';
  const publishedAt = '2026-12-16T00:05:00.000Z';
  const now = () => Date.parse('2026-12-16T00:06:00.000Z');
  const rows = [{ requestId, meetingId, ownerId: user.id, projectName: 'demo', status: 'processing', processingStage: 'generating', submittedAt, updatedAt: submittedAt }];
  const patches = [];
  const container = {
    items: { query: ({ parameters }) => ({ async fetchAll() {
      return { resources: rows.filter(row => row.ownerId === parameters[0].value) };
    } }) },
    item(id, project) {
      assert.equal(id, requestId);
      assert.equal(project, 'demo');
      return { async patch(patch) { patches.push(patch); } };
    },
  };
  let found = true;
  let blobReads = 0;
  const reports = { getBlockBlobClient(name) {
    assert.equal(name, `demo/${meetingId}/index.html`);
    blobReads++;
    return { async getProperties() {
      if (!found) throw Object.assign(new Error('not found'), { statusCode: 404 });
      return { createdOn: new Date(publishedAt) };
    } };
  } };
  const transcripts = { async *listBlobsFlat({ prefix }) {
    assert.equal(prefix, `submissions/${requestId}/`);
    yield { name: `${prefix}${meetingId}.vtt` };
  } };
  const meetingSecurity = { item(id, project) {
    assert.equal(id, `meetingSecurity-demo-${meetingId}`);
    assert.equal(project, 'demo');
    return { async read() { return { resource: { type: 'meetingSecurity', passwordEnabled: true } }; } };
  } };
  const store = new SubmissionStore(container, now, { reports, transcripts, meetingSecurity });
  const options = { readPassword: async (project, id) => {
    assert.equal(project, 'demo');
    assert.equal(id, meetingId);
    return { password: 'owner-password' };
  } };

  assert.deepEqual(await store.listByUser('another-user', options), []);
  assert.equal(blobReads, 0);
  found = false;
  assert.equal((await store.listByUser(user.id, options))[0].status, 'processing');
  assert.equal(patches.length, 0);
  found = true;
  const [recovered] = await store.listByUser(user.id, options);
  assert.equal(recovered.status, 'completed');
  assert.equal(recovered.dashboardPath, `/demo/${meetingId}/`);
  assert.equal(recovered.dashboardPassword, 'owner-password');
  assert.equal(recovered.updatedAt, publishedAt);
  assert.match(patches[0].condition, /c.status IN \('accepted', 'processing', 'unconfirmed', 'failed'\)/);
  assert.equal(patches[0].operations.find(operation => operation.path === '/passwordProtected').value, true);
  assert.doesNotMatch(JSON.stringify(patches), /owner-password/);

  // Old uploads and a failed recovery write still return the verified report to its owner.
  delete rows[0].meetingId;
  rows[0].status = 'failed';
  container.item = () => ({ async patch() { throw Object.assign(new Error('temporary'), { code: 503 }); } });
  let recoveryErrors = 0;
  const [legacy] = await store.listByUser(user.id, { ...options, onRecoveryError: () => recoveryErrors++ });
  assert.equal(legacy.dashboardPassword, 'owner-password');
  assert.equal(legacy.status, 'completed');
  assert.equal(recoveryErrors, 1);
  const [apiResult] = await store.listByUser(user.id);
  assert.equal(apiResult.status, 'completed');
  assert.equal('dashboardPassword' in apiResult, false);
});

test('queue failure removes the Blob only after a definite rejection', async () => {
  let removed = 0;
  const outcomes = [];
  const container = { getBlockBlobClient() {
    return { async upload() {}, async deleteIfExists() { removed++; } };
  } };
  const submissions = { async create() {}, async recordQueueFailure(id, project, rejected) { outcomes.push(rejected); } };
  const publish = send => createTranscriptUploads(account, credential, { container, send, submissions }).submit(upload, user);
  await assert.rejects(publish(async () => { throw new Error('timeout'); }), /timeout/);
  await assert.rejects(publish(async () => new Response(null, { status: 408 })), /408/);
  await assert.rejects(publish(async () => new Response(null, { status: 503 })), /503/);
  assert.equal(removed, 0);
  assert.deepEqual(outcomes, [false, false, false]);
  await assert.rejects(publish(async () => new Response(null, { status: 403 })), /403/);
  assert.equal(removed, 1);
  assert.deepEqual(outcomes, [false, false, false, true]);
});

test('uploads name projects the same way as Teams meetings', () => {
  for (const name of ['R&D', "Adam's Project", 'SSW.YakShaver', 'SSW TV', 'Café / Bar', '- A -- B -', 'x'.repeat(100)]) {
    assert.equal(projectSlug(name), sanitizeId(name));
  }
});

test('an upload keeps the published name of an existing project', async () => {
  const submitAs = async existing => {
    let record;
    const container = { getBlockBlobClient: () => ({ async upload() {} }) };
    await createTranscriptUploads(account, credential, {
      container, findProject: async slug => { assert.equal(slug, 'demo'); return existing; },
      submissions: { async create(data) { record = data; } },
      send: async () => new Response(null, { status: 201 }),
    }).submit({ ...upload, project: { slug: 'demo', displayName: 'demo!!' } }, user);
    return record.project.displayName;
  };
  assert.equal(await submitAs({ displayName: 'Demo' }), 'Demo');
  assert.equal(await submitAs(undefined), 'demo!!');
  // Without a published name the listing falls back to the slug, which is not worth keeping.
  assert.equal(await submitAs({ displayName: 'demo' }), 'demo!!');
});

test('the meeting date is required, real and not in the future in Sydney', async () => {
  const read = async meetingDate => {
    const form = new FormData();
    form.set('projectName', 'Demo');
    if (meetingDate) form.set('meetingDate', meetingDate);
    form.set('file', new File([bytes], 'meeting.vtt'));
    const request = new Response(form);
    const body = Buffer.from(await request.arrayBuffer());
    return readTranscriptUpload({
      headers: { 'content-type': request.headers.get('content-type') }, iterator: async function* () { yield body; },
    }, new Date('2026-12-15T14:00:00Z'));
  };
  assert.equal((await read('2026-12-16')).meetingDate, '2026-12-16');
  for (const invalid of [undefined, '2026-12-17', '2026-02-30', '2026-13-01', '16/12/2026']) {
    await assert.rejects(read(invalid), { status: 400, message: /meeting date/ });
  }
});
