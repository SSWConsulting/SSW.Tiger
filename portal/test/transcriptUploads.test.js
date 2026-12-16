import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { createTranscriptUploads } from '../src/transcriptUploads.js';

const require = createRequire(import.meta.url);
const { buildJobEnv } = require('../../azure-function/src/functions/jobEnv.js');
const { downloadUploadedTranscript } = require('../../processor/downloadUploadedTranscript.js');
const { validateTranscriptFilename } = require('../../processor/projectSetup.js');

const account = 'satigertest';
const bytes = Buffer.from('WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n<v Staff>Hello</v>');
const upload = { project: { slug: 'demo', displayName: 'Demo' }, bytes };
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
  assert.match(validateTranscriptFilename(downloaded.transcriptPath).meetingId, /^2026-12-16-110000-[a-f0-9]{8}$/);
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
