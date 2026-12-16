import { createElement as h, useState } from 'react';
import { PortalLayout } from './components.js';

export function UploadPage({ user }) {
  const [result, setResult] = useState(null);
  const [pending, setPending] = useState(false);

  async function submit(event) {
    event.preventDefault();
    if (pending) return;
    const form = new FormData(event.currentTarget);
    setResult(null);
    setPending(true);
    try {
      const response = await fetch('/api/v1/submissions', { method: 'POST', body: form });
      const body = await response.json();
      if (response.status === 202) setResult(body);
      else if (response.status === 401) setResult({ signIn: true });
      else setResult({ error: body.error?.message || 'The upload is temporarily unavailable.' });
    } catch {
      setResult({ error: 'The upload could not be confirmed. Check All projects before trying again.' });
    } finally {
      setPending(false);
    }
  }

  return h(PortalLayout, { user },
    h('nav', { className: 'breadcrumb', 'aria-label': 'Breadcrumb' }, h('a', { href: '/' }, '← All projects')),
    h('div', { className: 'heading' }, h('h1', null, 'Upload transcript'),
      h('p', null, 'Upload a Microsoft Teams transcript to generate a meeting report.')),
    h('section', { className: 'panel upload-panel', 'aria-label': 'Transcript upload' },
      result?.status === 'accepted'
        ? h('div', { role: 'status' },
          h('h2', null, 'Transcript queued'),
          h('p', null, 'The report will appear under its project after processing.'),
          h('a', { className: 'button', href: '/' }, 'Browse projects'),
          h('a', { className: 'view-all', href: '/_portal/upload-transcript' }, 'Upload another transcript'))
        : h('form', { action: '/api/v1/submissions', method: 'post', encType: 'multipart/form-data', onSubmit: submit, 'aria-busy': pending },
          h('label', { htmlFor: 'projectName' }, 'Project name'),
          h('input', { id: 'projectName', name: 'projectName', required: true, maxLength: 100, disabled: pending }),
          h('label', { htmlFor: 'transcriptFile' }, 'Transcript file'),
          h('input', { id: 'transcriptFile', name: 'file', type: 'file', accept: '.vtt', required: true,
            'aria-describedby': 'transcript-help', disabled: pending }),
          h('p', { id: 'transcript-help' }, 'WebVTT (.vtt), up to 10 MB.'),
          result?.error && h('p', { className: 'upload-error', role: 'alert' }, result.error),
          result?.signIn && h('p', { role: 'alert' }, 'Your session has expired. ',
            h('a', { href: '/auth/login?returnTo=%2F_portal%2Fupload-transcript' }, 'Sign in with SSW'), ' to submit again.'),
          h('button', { className: 'button', type: 'submit', disabled: pending }, pending ? 'Uploading…' : 'Upload transcript'))));
}
