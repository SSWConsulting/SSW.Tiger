import { createElement as h, useEffect, useState } from 'react';
import { PortalLayout } from './components.js';

const STATUS_LABELS = {
  accepted: 'Queued', processing: 'Processing', completed: 'Ready', failed: 'Failed', unconfirmed: 'Status unavailable',
};
const dateFormat = new Intl.DateTimeFormat('en-AU', {
  timeZone: 'Australia/Sydney', day: '2-digit', month: '2-digit', year: 'numeric', hour: 'numeric', minute: '2-digit',
});
const isPending = item => ['accepted', 'processing'].includes(item.status);

function formatDuration(item) {
  if (!['completed', 'failed'].includes(item.status)) return '';
  const elapsed = Date.parse(item.updatedAt) - Date.parse(item.submittedAt);
  if (!(elapsed > 0)) return '';
  const minutes = Math.round(elapsed / 60000);
  if (minutes < 1) return 'under 1 min';
  if (minutes < 60) return `${minutes} min`;
  const remainder = minutes % 60;
  return `${Math.floor(minutes / 60)}h${remainder ? ` ${remainder}m` : ''}`;
}

export function SubmissionsPage({ user, items: initialItems, uploadEnabled }) {
  const [items, setItems] = useState(initialItems);
  const [error, setError] = useState('');
  const [accessLost, setAccessLost] = useState(false);
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    let pending = initialItems.some(isPending);
    let timer;

    async function load() {
      try {
        const response = await fetch('/_portal/submissions', {
          headers: { Accept: 'application/json' }, signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        if ([401, 403].includes(response.status)) {
          pending = false;
          setItems([]);
          setAccessLost(true);
          setError('Your access has changed. Refresh the page to continue.');
          return;
        }
        if (!response.ok) throw new Error('Submissions unavailable');
        const data = await response.json();
        if (controller.signal.aborted) return;
        pending = data.submissions.some(isPending);
        setItems(data.submissions);
        setError('');
      } catch {
        if (!controller.signal.aborted) setError('Could not refresh your submissions.');
      } finally {
        if (pending && !controller.signal.aborted) timer = setTimeout(load, 20000);
      }
    }

    if (refresh) void load();
    else if (pending) timer = setTimeout(load, 20000);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [initialItems, refresh]);

  return h(PortalLayout, { user },
    h('nav', { className: 'breadcrumb', 'aria-label': 'Breadcrumb' }, h('a', { href: '/' }, '← All projects')),
    h('div', { className: 'heading projects-heading' },
      h('h1', null, 'My submissions'),
      uploadEnabled && h('a', { className: 'button', href: '/_portal/upload-transcript' }, 'Upload transcript')),
    error && h('p', { role: 'alert', className: 'submission-refresh-error' },
      error, ' ', accessLost ? h('a', { href: '/_portal/submissions' }, 'Refresh page')
        : h('button', { type: 'button', onClick: () => setRefresh(value => value + 1) }, 'Retry')),
    items.length ? h('ul', { className: 'submissions-list' }, items.map(item => {
      const date = new Date(item.submittedAt);
      const duration = formatDuration(item);
      return h('li', { key: item.requestId, id: `submission-${item.requestId}`, className: 'panel submission-row' },
        h('div', null,
          h('div', { className: 'submission-title' },
            h('h2', null, item.displayName),
            h('span', { className: 'submission-status', 'data-status': item.status }, STATUS_LABELS[item.status] || STATUS_LABELS.unconfirmed)),
          h('p', null, Number.isNaN(date.getTime()) ? '' : `Submitted ${dateFormat.format(date)}`,
            duration && ` · took ${duration}`),
          item.status === 'failed' && item.failureReason && h('p', null, item.failureReason),
          item.status === 'completed' && item.passwordProtected &&
            h('p', null, item.dashboardPassword
              ? h('span', null, 'Password: ', h('code', null, item.dashboardPassword))
              : 'Password protected. Contact the TIGER owner for the password.'),
          item.status === 'unconfirmed' && h('p', null, 'Processing could not be confirmed. Check this page again later.')),
        item.dashboardPath && h('a', { className: 'button', href: item.dashboardPath }, 'Open dashboard'));
    })) : !error && h('section', { className: 'empty' },
      h('h2', null, 'No submissions yet'),
      h('p', null, 'Your uploaded transcripts and their status will appear here.')));
}
