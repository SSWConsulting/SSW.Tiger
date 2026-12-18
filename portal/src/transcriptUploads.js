import { createHash, randomUUID } from 'node:crypto';
import { BlobServiceClient } from '@azure/storage-blob';
import { sydneyParts } from './dates.js';

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_BODY_BYTES = MAX_FILE_BYTES + 64 * 1024;
const CONTAINER = 'transcript-submissions';
const VTT_CUE = /^\s*(?:\d{2}:)?\d{2}:\d{2}\.\d{3}\s+-->\s+(?:\d{2}:)?\d{2}:\d{2}\.\d{3}(?:\s|$)/m;

export class UploadError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Must match sanitizeId in lib/sanitize.js, which names projects from Teams subjects. The Portal is packaged without lib/.
export function projectSlug(name) {
  return name.toLowerCase().replace(/[\s./\\]+/g, '-').replace(/[^a-z0-9-]/g, '').replace(/-{2,}/g, '-').replace(/^-|-$/g, '');
}

function isMeetingDate(value, today) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value > today) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

export async function readTranscriptUpload(req, now = new Date()) {
  const contentType = req.headers['content-type'];
  if (!/^multipart\/form-data\s*;/i.test(contentType || '')) {
    throw new UploadError(400, 'Choose a transcript file to upload.');
  }
  const tooLarge = () => new UploadError(413, 'The transcript must be 10 MB or smaller.');
  if (Number(req.headers['content-length']) > MAX_BODY_BYTES) throw tooLarge();

  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      req.resume();
      throw tooLarge();
    }
    chunks.push(chunk);
  }
  let form;
  try {
    form = await new Response(Buffer.concat(chunks), { headers: { 'Content-Type': contentType } }).formData();
  } catch {
    throw new UploadError(400, 'The upload could not be read. Choose the transcript again.');
  }

  const project = form.get('projectName');
  const displayName = typeof project === 'string' ? project.trim() : '';
  const slug = projectSlug(displayName);
  if (!slug || displayName.length > 100) {
    throw new UploadError(400, 'Enter a project name with at least one letter or number and up to 100 characters.');
  }

  const meetingDate = form.get('meetingDate');
  if (!isMeetingDate(meetingDate, sydneyParts(now).date)) {
    throw new UploadError(400, 'Enter the meeting date. It cannot be in the future.');
  }

  const file = form.get('file');
  if (!(file instanceof File) || !/\.vtt$/i.test(file.name)) {
    throw new UploadError(400, 'Choose a .vtt transcript file.');
  }
  if (file.size > MAX_FILE_BYTES) throw tooLarge();

  let content;
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
  } catch {
    throw new UploadError(400, 'The transcript must be valid UTF-8 text.');
  }
  if (!/^WEBVTT(?:[\r\n \t]|$)/.test(content) || !VTT_CUE.test(content)) {
    throw new UploadError(400, 'The transcript must have a WEBVTT header and at least one timed cue.');
  }
  return { project: { displayName, slug }, meetingDate, bytes: Buffer.from(content) };
}

// The processor reads the report date from the file name, so it must carry the meeting date, not the upload date.
function canonicalFileName(meetingDate, submittedAt, requestId) {
  const suffix = createHash('sha256').update(requestId).digest('hex').slice(0, 8);
  return `${meetingDate}-${sydneyParts(submittedAt).time}-${suffix}.vtt`;
}

export function createTranscriptUploads(account, credential, {
  container = new BlobServiceClient(`https://${account}.blob.core.windows.net`, credential).getContainerClient(CONTAINER),
  send = fetch, now = () => new Date(), id = randomUUID, submissions, findProject,
} = {}) {
  return {
    async submit({ project: requested, meetingDate, bytes }, user) {
      // Reports supply the project heading, so keep the published name when a variant maps to the same project.
      const existing = await findProject?.(requested.slug);
      const keepName = existing && existing.displayName !== requested.slug && existing.displayName.length <= 100;
      const project = keepName ? { ...requested, displayName: existing.displayName } : requested;
      const requestId = id();
      const submittedAt = now();
      const fileName = canonicalFileName(meetingDate, submittedAt, requestId);
      const blobName = `submissions/${requestId}/${fileName}`;
      const blob = container.getBlockBlobClient(blobName);
      const token = await credential.getToken('https://storage.azure.com/.default');
      const message = {
        schemaVersion: 2, sourceType: 'uploadedTranscript', requestId, submittedAt: submittedAt.toISOString(),
        project, source: { storageAccount: account, containerName: CONTAINER, blobName, fileName },
        actor: { type: 'user', subject: user.id },
      };
      await blob.upload(bytes, bytes.length, {
        conditions: { ifNoneMatch: '*' }, blobHTTPHeaders: { blobContentType: 'text/vtt; charset=utf-8' },
      });

      try {
        await submissions?.create({ requestId, ownerId: user.id, project, meetingId: fileName.slice(0, -4), submittedAt: message.submittedAt });
      } catch (error) {
        await blob.deleteIfExists().catch(() => {});
        throw error;
      }

      // Preserve the record and Blob when delivery is uncertain.
      async function recordQueueFailure(rejected) {
        const cleanup = [submissions?.recordQueueFailure(requestId, project.slug, rejected)];
        if (rejected) cleanup.push(blob.deleteIfExists());
        for (const result of await Promise.allSettled(cleanup)) {
          if (result.status === 'rejected') console.error('Transcript queue recovery failed', { requestId, code: result.reason?.code });
        }
      }

      const encoded = Buffer.from(JSON.stringify(message)).toString('base64');
      let response;
      try {
        response = await send(`https://${account}.queue.core.windows.net/transcript-notifications/messages`, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
          headers: { Authorization: `Bearer ${token.token}`, 'x-ms-version': '2023-11-03',
            'x-ms-date': new Date().toUTCString(), 'x-ms-client-request-id': requestId, 'Content-Type': 'application/xml' },
          body: `<QueueMessage><MessageText>${encoded}</MessageText></QueueMessage>`,
        });
      } catch (error) {
        await recordQueueFailure(false);
        throw error;
      }
      await response.body?.cancel().catch(() => {});
      if (response.status !== 201) {
        await recordQueueFailure(response.status >= 400 && response.status < 500 && response.status !== 408);
        throw new Error(`Queue rejected transcript upload (${response.status})`);
      }
      return { requestId, status: 'accepted' };
    },
  };
}
