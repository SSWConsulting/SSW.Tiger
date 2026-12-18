import { createHash } from 'node:crypto';

const STATUS_CONFIRMATION_WINDOW_MS = 90 * 60 * 1000;
const UPLOAD_MEETING_ID = /^\d{4}-\d{2}-\d{2}-\d{6}-[a-f0-9]{8}$/;
const UPLOAD_REQUEST_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const REPORT_PATH = /^\/([a-z0-9]+(?:-[a-z0-9]+)*)\/(\d{4}-\d{2}-\d{2}-\d{6}-[a-f0-9]{8})\/$/;

export class SubmissionStore {
  constructor(container, now = () => Date.now(), { reports, transcripts, meetingSecurity } = {}) {
    this.container = container;
    this.now = now;
    this.reports = reports;
    this.transcripts = transcripts;
    this.meetingSecurity = meetingSecurity;
  }

  create({ requestId, ownerId, project, meetingId, submittedAt }) {
    return this.container.items.create({
      id: requestId, type: 'submission', requestId, ownerId,
      projectName: project.slug, displayName: project.displayName, meetingId,
      status: 'accepted', submittedAt, updatedAt: submittedAt,
    });
  }

  async recordQueueFailure(requestId, projectName, rejected) {
    const operations = [
      { op: 'set', path: '/status', value: rejected ? 'failed' : 'unconfirmed' },
      { op: 'set', path: '/updatedAt', value: new Date(this.now()).toISOString() },
    ];
    if (rejected) operations.push({
      op: 'set', path: '/failureReason', value: 'The upload could not be queued. Please upload it again.',
    });
    try {
      await this.container.item(requestId, projectName).patch({
        condition: "FROM c WHERE IS_DEFINED(c.ownerId) AND c.status = 'accepted'",
        operations,
      });
    } catch (error) {
      if (error.code !== 412) throw error;
    }
  }

  async publishedReport(projectName, requestId, meetingId) {
    if (!this.reports || !this.meetingSecurity || !UPLOAD_REQUEST_ID.test(requestId) || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(projectName)) return null;
    const suffix = createHash('sha256').update(requestId).digest('hex').slice(0, 8);
    if (!meetingId && this.transcripts) {
      // Older submissions did not store the meeting ID. Recover it from their own upload Blob.
      const prefix = `submissions/${requestId}/`;
      for await (const blob of this.transcripts.listBlobsFlat({ prefix })) {
        const candidate = blob.name.slice(prefix.length, -4);
        if (!blob.name.startsWith(prefix) || !blob.name.endsWith('.vtt') || !UPLOAD_MEETING_ID.test(candidate) || !candidate.endsWith(`-${suffix}`)) continue;
        if (meetingId) return null;
        meetingId = candidate;
      }
    }
    if (!UPLOAD_MEETING_ID.test(meetingId) || !meetingId.endsWith(`-${suffix}`)) return null;

    const dashboardPath = `/${projectName}/${meetingId}/`;
    let properties;
    try {
      // The report index is also the Portal's source of truth for published meetings.
      properties = await this.reports.getBlockBlobClient(`${projectName}/${meetingId}/index.html`).getProperties();
    } catch (error) {
      if (error.statusCode === 404) return null;
      throw error;
    }
    let passwordProtected = false;
    try {
      const { resource } = await this.meetingSecurity.item(`meetingSecurity-${projectName}-${meetingId}`, projectName).read();
      passwordProtected = resource?.type === 'meetingSecurity' && resource.passwordEnabled === true;
    } catch (error) {
      if (error.code !== 404) throw error;
    }
    return { dashboardPath, passwordProtected, updatedAt: (properties.createdOn || properties.lastModified || new Date(this.now())).toISOString() };
  }

  async listByUser(ownerId, { readPassword, onPasswordError, onRecoveryError = () => {} } = {}) {
    const { resources } = await this.container.items.query({
      query: 'SELECT c.requestId, c.projectName, c.displayName, c.status, c.processingStage, c.dashboardPath, c.meetingId, c.submittedAt, c.updatedAt, c.failureReason, c.passwordProtected ' +
        "FROM c WHERE c.type = 'submission' AND c.ownerId = @ownerId ORDER BY c.submittedAt DESC",
      parameters: [{ name: '@ownerId', value: ownerId }],
    }).fetchAll();
    return Promise.all(resources.map(async ({ projectName, meetingId, ...row }) => {
      let report = REPORT_PATH.exec(row.dashboardPath || '');
      const item = {
        ...row,
        // A missing terminal write does not establish failure. The row can still recover on refresh.
        status: ['accepted', 'processing'].includes(row.status) &&
          this.now() - Date.parse(row.updatedAt) >= STATUS_CONFIRMATION_WINDOW_MS ? 'unconfirmed' : row.status,
        dashboardPath: row.status === 'completed' && report && report[1] === projectName ? row.dashboardPath : null,
      };
      // New uploads have a direct Blob lookup even if all processing-stage writes were lost.
      if (item.status !== 'completed' && (meetingId || row.processingStage === 'publishing' || ['unconfirmed', 'failed'].includes(item.status))) {
        try {
          const published = await this.publishedReport(projectName, row.requestId, meetingId);
          if (published) {
            Object.assign(item, published, { status: 'completed', failureReason: null });
            report = REPORT_PATH.exec(item.dashboardPath);
            // Repair the stored status without replacing a concurrent completion. The verified report
            // can still be shown if this best-effort write fails.
            await this.container.item(row.requestId, projectName).patch({
              condition: "FROM c WHERE IS_DEFINED(c.ownerId) AND c.status IN ('accepted', 'processing', 'unconfirmed', 'failed')",
              operations: Object.entries({ ...published, status: 'completed', failureReason: null })
                .map(([name, value]) => ({ op: 'set', path: `/${name}`, value })),
            });
          }
        } catch (error) {
          if (error.code !== 412) onRecoveryError();
        }
      }
      if (readPassword && item.dashboardPath && report[1] === projectName) {
        try {
          // Use the current security record because operators can protect a report after submission.
          const protection = await readPassword(projectName, report[2]);
          if (protection) {
            item.passwordProtected = true;
            if (protection.password) item.dashboardPassword = protection.password;
            else onPasswordError?.();
          }
        } catch {
          onPasswordError?.();
        }
      }
      return item;
    }));
  }
}
