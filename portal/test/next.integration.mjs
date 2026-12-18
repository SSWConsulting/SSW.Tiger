import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { createHandler } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createNextRenderer } from '../src/nextRenderer.js';
import { UserStore } from '../src/users.js';
import { SessionStore } from '../src/storage.js';
import { SubmissionStore } from '../src/submissionStore.js';
import { createSubmissionPasswordReader } from '../src/submissionPasswords.js';
import { sydneyParts } from '../src/dates.js';
import passwordEncryption from '../../lib/keyVaultPasswords.js';
import { memoryContainer, memoryUsers, serve } from './helpers.js';

// Uses the real built Next.js app with in-memory storage to cover the framework/authorization boundary.
test('production Next.js pages preserve access checks, report passthrough and private data boundaries', async t => {
  const config = loadConfig({ PORTAL_ORIGIN: 'https://portal.test', OIDC_CLIENT_ID: 'tiger-portal',
    DASHBOARD_STORAGE_ACCOUNT: 'satigertestweb', COSMOS_ENDPOINT: 'https://cosmos.test' });
  const renderer = await createNextRenderer();
  t.after(() => renderer.close());
  const container = memoryUsers();
  const users = new UserStore(container, config.issuer);
  const user = await users.register({ sub: 'staff', email: 'staff@ssw.com.au', email_verified: true, name: '<Staff>' });
  const sessions = new SessionStore(memoryContainer());
  const id = await sessions.create('session', { issuer: config.issuer, user,
    accessToken: 'private-access-secret', refreshToken: 'private-refresh-secret', accessTokenExpiresAt: Date.now() + 3600000 }, 600);
  const headers = { Cookie: `__Host-tiger_session=${id}` };
  const reportBody = '<html><body>Password-protected report fixture</body></html>';
  const reports = {
    async *listBlobsFlat({ prefix = '' } = {}) {
      const blobs = [
        { name: 'demo/2026-10-28-100000/index.html', metadata: { displayname: 'Demo%20Project' } },
        { name: 'submissions/2026-10-28-100000/index.html', metadata: { displayname: 'Submissions%20Project' } },
        { name: 'upload-transcript/2026-10-28-100000/index.html', metadata: { displayname: 'Upload%20Transcript%20Project' } },
      ];
      yield* blobs.filter(blob => blob.name.startsWith(prefix));
    },
    getBlockBlobClient() { return { async download() {
      return { contentType: 'text/html', readableStreamBody: Readable.from([reportBody]) };
    } }; },
  };
  const meetingSecurity = { items: { query({ query }) {
    assert.match(query, /^SELECT c\.projectName, c\.meetingId FROM c/);
    return { async fetchAll() {
      return { resources: [{ projectName: 'demo', meetingId: '2026-10-28-100000' }] };
    } };
  } } };
  const otherUser = await users.register({ sub: 'other', email: 'other@ssw.com.au', email_verified: true });
  const otherSession = await sessions.create('session', { issuer: config.issuer, user: otherUser,
    refreshToken: 'other-refresh', accessTokenExpiresAt: Date.now() + 3600000 }, 600);
  const otherHeaders = { Cookie: `__Host-tiger_session=${otherSession}` };
  const records = [{ requestId: 'another-upload', ownerId: otherUser.id, displayName: 'Private submission', status: 'accepted' }];
  const submissions = new SubmissionStore({ items: {
    async create(record) { records.push(record); },
    query({ query, parameters }) {
      assert.match(query, /c\.ownerId = @ownerId/);
      assert.match(query, /c\.processingStage/);
      return { async fetchAll() {
        return { resources: records.filter(row => row.ownerId === parameters[0].value).map(({ ownerId, ...row }) => row) };
      } };
    },
  } });
  const key = randomBytes(32);
  const meetingId = '2026-12-16-110000-1234abcd';
  const keyInfo = { key, keySecretName: 'tiger-password-encryption-key', keyVersion: 'fixture-version' };
  let currentPassword = 'UPLOAD-PASS-1111';
  let failKeyRead = false;
  let passwordEnabled = true;
  const passwordReads = [];
  const readSubmissionPassword = createSubmissionPasswordReader({
    item(documentId, projectName) {
      passwordReads.push([documentId, projectName]);
      return { async read() {
        assert.equal(documentId, `meetingSecurity-demo-project-${meetingId}`);
        assert.equal(projectName, 'demo-project');
        if (!passwordEnabled) return { statusCode: 404 };
        return { resource: { type: 'meetingSecurity', projectName, meetingId, passwordEnabled,
          passwordEncryption: passwordEncryption.encryptDashboardPassword(currentPassword, keyInfo) } };
      } };
    },
  }, {
    async getSecret(name, { version }) {
      assert.equal(name, keyInfo.keySecretName);
      assert.equal(version, keyInfo.keyVersion);
      if (failKeyRead) throw new Error('Key Vault unavailable');
      return { value: key.toString('base64') };
    },
  });
  let submitted;
  const transcriptUploads = { async submit(upload, actor) {
    submitted = { upload, actor };
    await submissions.create({
      requestId: 'upload-1', ownerId: actor.id, project: upload.project, submittedAt: new Date().toISOString(),
    });
    return { requestId: 'upload-1', status: 'accepted' };
  } };
  const request = await serve(t, createHandler({ config, users, sessions, reports, meetingSecurity, transcriptUploads, submissions,
    readSubmissionPassword, ...renderer }));
  for (const path of ['/', '/demo/', '/demo/index.html', '/_next/data/arbitrary/index.json']) {
    assert.equal((await request(path)).status, 302);
  }
  let rootHtml;
  for (const path of ['/', '/index.html', '/demo/', '/demo/index.html']) {
    const response = await request(path, { headers });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('cache-control'), /private.*no-store/);
    const html = await response.text();
    assert.match(html, /Demo Project/);
    assert.match(html, /aria-label="Password-protected report"/);
    assert.match(html, /&lt;Staff&gt;/);
    assert.match(html, /__NEXT_DATA__/);
    assert.doesNotMatch(html, /private-access-secret|private-refresh-secret|accessToken|refreshToken/);
    if (path === '/') rootHtml = html;
  }
  const head = await request('/demo/', { method: 'HEAD', headers });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  // Build assets need no sign-in but still pass the host check; data routes are never handed to Next.js.
  const asset = rootHtml.match(/src="([^" ]*\/_next\/static\/[^" ]+\.js)"/)[1];
  assert.equal((await request(asset)).status, 200);
  assert.equal((await request(asset, { headers: { Host: 'evil.test' } })).status, 421);
  assert.equal(await (await request('/demo/2026-10-28-100000/', { headers })).text(), reportBody);
  assert.match(rootHtml, /href="\/upload-transcript"[^>]*>Generate report/);
  assert.match(rootHtml, /aria-label="Contains password-protected reports"/);
  assert.match(rootHtml, /href="\/submissions"[^>]*>My uploads/);
  for (const path of ['/submissions', '/upload-transcript']) {
    const entry = await request(path);
    assert.equal(entry.status, 302);
    assert.equal(entry.headers.get('location'), `/auth/login?returnTo=${encodeURIComponent(path)}`);
    const oldPage = await request(`/_portal${path}?tab=all`, { headers });
    assert.equal(oldPage.status, 308);
    assert.equal(oldPage.headers.get('location'), `${path}?tab=all`);
    const oldHead = await request(`/_portal${path}`, { method: 'HEAD' });
    assert.equal(oldHead.status, 308);
    assert.equal(oldHead.headers.get('location'), path);
  }
  for (const [path, title] of [['/submissions/', 'Submissions Project'], ['/upload-transcript/', 'Upload Transcript Project']]) {
    const project = await request(path, { headers });
    assert.equal(project.status, 200);
    assert.match(await project.text(), new RegExp(`<h1>${title}</h1>`));
    assert.equal(await (await request(`${path}2026-10-28-100000/`, { headers })).text(), reportBody);
  }
  assert.equal((await request('/api/v1/submissions')).status, 401);
  const uploadPage = await request('/upload-transcript', { headers });
  assert.equal(uploadPage.status, 200);
  const uploadHtml = await uploadPage.text();
  assert.match(uploadHtml, /accept="\.vtt"/);
  assert.match(uploadHtml, /<h1>Upload transcript<\/h1>/);
  const dateInput = uploadHtml.match(/<input[^>]*id="meetingDate"[^>]*>/)?.[0];
  assert.match(dateInput, /type="date"/);
  assert.match(dateInput, /data-slot="input"/);
  assert.match(dateInput, /name="meetingDate"/);
  assert.ok(dateInput.includes(`value="${sydneyParts().date}"`));
  assert.match(uploadHtml, /type="submit"[^>]*>Generate report</);
  const portalCss = await request('/assets/portal.css');
  assert.equal(portalCss.status, 200);
  const styles = await portalCss.text();
  assert.match(styles, /--primary:\s*#cc4141/i);
  assert.match(styles, /\.bg-primary\{/);

  const contentType = 'multipart/form-data; boundary=test-boundary';
  const body = (filename, transcript) => [
    '--test-boundary', 'Content-Disposition: form-data; name="projectName"', '', 'Demo Project',
    '--test-boundary', 'Content-Disposition: form-data; name="meetingDate"', '', '2026-11-03',
    '--test-boundary', `Content-Disposition: form-data; name="file"; filename="${filename}"`,
    'Content-Type: text/vtt', '', transcript, '--test-boundary--', '',
  ].join('\r\n');
  const vtt = 'WEBVTT\r\n\r\n00:00:01.000 --> 00:00:02.000\r\n<v Staff>Hello</v>';
  const submit = (extraHeaders, filename = 'meeting.vtt', transcript = vtt) =>
    request('/api/v1/submissions', { method: 'POST', headers: { 'Content-Type': contentType, ...extraHeaders },
      body: body(filename, transcript) });
  assert.equal((await submit({ Origin: config.origin })).status, 401);
  assert.equal((await submit({ ...headers, Origin: 'https://elsewhere.test' })).status, 403);
  assert.equal((await submit({ ...headers, Origin: config.origin }, 'meeting.txt')).status, 400);
  assert.equal((await submit({ ...headers, Origin: config.origin }, 'meeting.vtt', 'plain text')).status, 400);
  assert.equal((await submit({ ...headers, Origin: config.origin }, 'meeting.vtt', 'x'.repeat(11 * 1024 * 1024))).status, 413);
  assert.equal(submitted, undefined);
  assert.equal((await request('/api/v1/submissions/meeting-link', { method: 'POST', headers })).status, 405);
  const accepted = await submit({ ...headers, Origin: config.origin });
  assert.equal(accepted.status, 202);
  assert.deepEqual(await accepted.json(), { requestId: 'upload-1', status: 'accepted' });
  assert.equal(submitted.upload.project.slug, 'demo-project');
  assert.equal(submitted.upload.meetingDate, '2026-11-03');
  assert.equal(submitted.upload.bytes.toString(), vtt);
  assert.equal(submitted.actor.id, user.id);
  const history = await request('/submissions', { headers });
  assert.equal(history.status, 200);
  const historyHtml = await history.text();
  assert.match(historyHtml, /<h1>My uploads<\/h1>/);
  assert.match(historyHtml, /<submission-local-time datetime="[^"]+"><time dateTime="[^"]+">Submitted \d/);
  const localTimeRegistration = historyHtml.indexOf("customElements.define('submission-local-time'");
  assert.ok(localTimeRegistration >= 0 && localTimeRegistration < historyHtml.indexOf('<submission-local-time'));
  assert.doesNotMatch(historyHtml, /submission-time-pending/);
  assert.doesNotMatch(historyHtml, /Submitted …/);
  assert.match(historyHtml, /href="\/upload-transcript"[^>]*>Generate report/);
  assert.match(historyHtml, /submission-upload-1.*Queued/);
  assert.doesNotMatch(historyHtml, /Private submission/);
  assert.equal(passwordReads.length, 0);
  records[1].status = 'processing';
  const processing = await request('/submissions', { headers });
  assert.match(await processing.text(), /data-status="processing">Processing</);
  for (const [stage, label] of [['preparing', 'Preparing transcript'], ['generating', 'Analysing and generating report'], ['publishing', 'Publishing report']]) {
    records[1].processingStage = stage;
    const stagePage = await request('/submissions', { headers });
    assert.match(await stagePage.text(), new RegExp(`data-status="processing">${label}<`));
    const stageRefresh = await request('/submissions', { headers: { ...headers, Accept: 'application/json' } });
    assert.equal((await stageRefresh.json()).submissions[0].processingStage, stage);
  }
  const recentUpdate = records[1].updatedAt;
  records[1].updatedAt = new Date(Date.now() - 91 * 60 * 1000).toISOString();
  const stale = await request('/submissions', { headers });
  assert.match(await stale.text(), /data-status="unconfirmed">Status unavailable</);
  records[1].updatedAt = recentUpdate;
  records[1].status = 'completed';
  records[1].passwordProtected = true;
  records[1].dashboardPath = `/demo-project/${meetingId}/`;
  const list = await request('/api/v1/submissions?ownerId=another-user', { headers });
  assert.equal(list.status, 200);
  const [listed] = (await list.json()).submissions;
  assert.deepEqual([listed.requestId, listed.status, listed.dashboardPath], ['upload-1', 'completed', records[1].dashboardPath]);
  assert.equal('dashboardPassword' in listed, false);
  const refreshHeaders = { Accept: 'application/json' };
  assert.equal((await request('/submissions', { headers: refreshHeaders })).status, 401);
  const oldRefresh = await request('/_portal/submissions', { headers: { ...headers, ...refreshHeaders } });
  assert.equal(oldRefresh.status, 308);
  assert.equal(oldRefresh.headers.get('location'), '/submissions');
  const otherPage = await request(`/submissions?ownerId=${user.id}`, { headers: otherHeaders });
  assert.doesNotMatch(await otherPage.text(), /UPLOAD-PASS-1111|submission-upload-1/);
  const otherRefresh = await request(`/submissions?ownerId=${user.id}`, { headers: { ...otherHeaders, ...refreshHeaders } });
  assert.deepEqual((await otherRefresh.json()).submissions.map(item => item.requestId), ['another-upload']);
  assert.equal(passwordReads.length, 0);

  const refreshed = await request('/submissions', { headers: { ...headers, ...refreshHeaders } });
  assert.match(refreshed.headers.get('cache-control'), /private.*no-store/);
  assert.equal((await refreshed.json()).submissions[0].dashboardPassword, currentPassword);
  const readyPage = await request('/submissions', { headers });
  assert.match(readyPage.headers.get('cache-control'), /private.*no-store/);
  const readyHtml = await readyPage.text();
  assert.match(readyHtml, /data-status="completed">Completed</);
  assert.match(readyHtml, /Password: <code>UPLOAD-PASS-1111<\/code>/);

  currentPassword = 'UPLOAD-PASS-2222';
  const rotated = await (await request('/submissions', { headers })).text();
  assert.match(rotated, /Password: <code>UPLOAD-PASS-2222<\/code>/);
  assert.doesNotMatch(rotated, /UPLOAD-PASS-1111/);
  assert.equal('dashboardPassword' in records[1], false);

  failKeyRead = true;
  const failedRead = await (await request('/submissions', { headers })).text();
  assert.match(failedRead, /Contact the TIGER owner for the password/);
  assert.match(failedRead, /Open dashboard/);
  assert.doesNotMatch(failedRead, /UPLOAD-PASS-2222/);

  records[1].passwordProtected = false;
  failKeyRead = false;
  passwordEnabled = false;
  const publicReport = await (await request('/submissions', { headers })).text();
  assert.doesNotMatch(publicReport, /UPLOAD-PASS-2222|Contact the TIGER owner/);
  passwordEnabled = true;
  const protectedLater = await (await request('/submissions', { headers })).text();
  assert.match(protectedLater, /Password: <code>UPLOAD-PASS-2222<\/code>/);
  failKeyRead = true;
  const protectedLaterFailedRead = await (await request('/submissions', { headers })).text();
  assert.match(protectedLaterFailedRead, /Contact the TIGER owner for the password/);
  const legacy = await request('/demo/?tab=all', { headers: { Host: 'dashboards.sswtiger.com' } });
  assert.equal(legacy.status, 308);
  assert.equal(legacy.headers.get('location'), 'https://portal.test/demo/?tab=all');
  const document = container.documents.get(user.id);
  container.documents.set(user.id, { ...document, isActive: false });
  assert.equal((await request('/', { headers })).status, 403);
  assert.equal((await request('/demo/', { headers })).status, 403);
  assert.equal((await request('/submissions', { headers })).status, 403);
  assert.equal((await request('/upload-transcript', { headers })).status, 403);
  assert.equal((await request('/submissions', { headers: { ...headers, ...refreshHeaders } })).status, 403);
  assert.equal((await request('/api/v1/submissions', { headers })).status, 403);
  assert.equal((await submit({ ...headers, Origin: config.origin })).status, 403);
});
