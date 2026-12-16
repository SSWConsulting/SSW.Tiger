import { createElement as h, useState } from 'react';
import { PortalLayout } from './components.js';

export function UploadPage({ user }) {
  const [result, setResult] = useState(null);
  const [pending, setPending] = useState(false);
  const [fileName, setFileName] = useState('');
  const [errors, setErrors] = useState({});

  async function submit(event) {
    event.preventDefault();
    if (pending) return;
    const form = event.currentTarget;
    const projectInput = form.elements.namedItem('projectName');
    const fileInput = form.elements.namedItem('file');
    const projectError = projectInput.value.trim() ? '' : 'Enter a project name.';
    const fileError = fileInput.files.length ? '' : 'Choose a .vtt file.';
    setResult(null);
    setErrors({ project: projectError, file: fileError });
    if (projectError || fileError) {
      (projectError ? projectInput : fileInput).focus();
      return;
    }

    setPending(true);
    try {
      const response = await fetch('/api/v1/submissions', { method: 'POST', body: new FormData(form) });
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
        : h('form', { action: '/api/v1/submissions', method: 'post', encType: 'multipart/form-data',
          noValidate: true, onSubmit: submit, 'aria-busy': pending },
          h('div', { className: 'upload-field' },
            h('label', { htmlFor: 'projectName' }, 'Project name'),
            h('input', { id: 'projectName', name: 'projectName', type: 'text', required: true, maxLength: 100,
              disabled: pending, 'aria-invalid': Boolean(errors.project),
              'aria-describedby': errors.project ? 'project-name-error' : undefined,
              onChange: event => {
                if (errors.project && event.currentTarget.value.trim()) {
                  setErrors(previous => ({ ...previous, project: '' }));
                }
              } }),
            errors.project && h('p', { id: 'project-name-error', className: 'upload-error', role: 'alert' }, errors.project)),
          h('div', { className: 'upload-field' },
            h('label', { htmlFor: 'transcriptFile' }, 'Transcript file'),
            h('div', { className: 'upload-file-picker' },
              h('span', { className: 'upload-file-action', 'aria-hidden': true }, fileName ? 'Change file' : 'Choose file'),
              h('span', { className: 'upload-file-name', 'aria-hidden': true, title: fileName || undefined }, fileName || 'No file selected'),
              h('input', { id: 'transcriptFile', name: 'file', type: 'file', accept: '.vtt', required: true,
                disabled: pending, 'aria-invalid': Boolean(errors.file),
                'aria-describedby': errors.file ? 'transcript-error transcript-help' : 'transcript-help',
                onChange: event => {
                  const name = event.currentTarget.files[0]?.name || '';
                  setFileName(name);
                  if (name && errors.file) setErrors(previous => ({ ...previous, file: '' }));
                } })),
            errors.file && h('p', { id: 'transcript-error', className: 'upload-error', role: 'alert' }, errors.file),
            h('p', { id: 'transcript-help' }, 'WebVTT (.vtt), up to 10 MB.')),
          result?.error && h('p', { className: 'upload-error', role: 'alert' }, result.error),
          result?.signIn && h('p', { role: 'alert' }, 'Your session has expired. ',
            h('a', { href: '/auth/login?returnTo=%2F_portal%2Fupload-transcript' }, 'Sign in with SSW'), ' to submit again.'),
          h('button', { className: 'button', type: 'submit', disabled: pending }, pending ? 'Uploading…' : 'Upload transcript'))));
}
