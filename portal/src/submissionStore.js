const STATUS_CONFIRMATION_WINDOW_MS = 90 * 60 * 1000;

export class SubmissionStore {
  constructor(container, now = () => Date.now()) {
    this.container = container;
    this.now = now;
  }

  create({ requestId, ownerId, project, submittedAt }) {
    return this.container.items.create({
      id: requestId, type: 'submission', requestId, ownerId,
      projectName: project.slug, displayName: project.displayName,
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

  async listByUser(ownerId) {
    const { resources } = await this.container.items.query({
      query: 'SELECT c.requestId, c.displayName, c.status, c.dashboardPath, c.submittedAt, c.updatedAt, c.failureReason ' +
        "FROM c WHERE c.type = 'submission' AND c.ownerId = @ownerId ORDER BY c.submittedAt DESC",
      parameters: [{ name: '@ownerId', value: ownerId }],
    }).fetchAll();
    return resources.map(row => ({
      ...row,
      // A missing terminal write does not establish failure. The row can still recover on refresh.
      status: ['accepted', 'processing'].includes(row.status) &&
        this.now() - Date.parse(row.updatedAt) >= STATUS_CONFIRMATION_WINDOW_MS ? 'unconfirmed' : row.status,
      dashboardPath: row.status === 'completed' &&
        /^\/[a-z0-9]+(?:-[a-z0-9]+)*\/\d{4}-\d{2}-\d{2}-\d{6}-[a-f0-9]{8}\/$/.test(row.dashboardPath || '')
        ? row.dashboardPath : null,
    }));
  }
}
