import { createElement as h, useRef, useState } from 'react';
import { PortalLayout, PortalBreadcrumb } from './components.js';
import { sydneyParts } from './dates.js';
import { MeetingDatePicker } from './meetingDatePicker.js';
import { PortalButton, PortalCard, PortalInput, PortalLabel } from './portalUi.js';

export function UploadPage({ user, submissionsEnabled, today = sydneyParts().date }) {
  const [result, setResult] = useState(null);
  const [pending, setPending] = useState(false);
  const [file, setFile] = useState(null);
  const [dragging, setDragging] = useState(false);
  const [errors, setErrors] = useState({});
  const [meetingDate, setMeetingDate] = useState(today);
  const fileInput = useRef(null);
  const chooseFile = useRef(null);

  function selectFile(selected) {
    if (pending || !selected) return;
    setFile(selected);
    if (errors.file) setErrors(previous => ({ ...previous, file: '' }));
  }

  async function submit(event) {
    event.preventDefault();
    if (pending) return;
    const form = event.currentTarget;
    const projectInput = form.elements.namedItem('projectName');
    const projectError = projectInput.value.trim() ? '' : 'Enter a project name.';
    const dateError = meetingDate && meetingDate <= today ? '' : 'Enter the meeting date. It cannot be in the future.';
    const fileError = file ? '' : 'Choose a .vtt file.';
    setResult(null);
    setErrors({ project: projectError, date: dateError, file: fileError });
    if (projectError || dateError || fileError) {
      (projectError ? projectInput : dateError ? form.querySelector('#meetingDate') : chooseFile.current).focus();
      return;
    }

    const body = new FormData(form);
    body.set('file', file);
    setPending(true);
    try {
      const response = await fetch('/api/v1/submissions', { method: 'POST', body });
      const responseBody = await response.json();
      if (response.status === 202) {
        if (responseBody.status === 'accepted' && submissionsEnabled) {
          window.location.replace(`/_portal/submissions#submission-${encodeURIComponent(responseBody.requestId)}`);
          return;
        }
        setResult(responseBody);
      } else if (response.status === 401) setResult({ signIn: true });
      else setResult({ error: responseBody.error?.message || 'The upload is temporarily unavailable.' });
    } catch {
      const destination = submissionsEnabled ? 'My uploads' : 'All projects';
      setResult({ error: `The upload could not be confirmed. Check ${destination} before trying again.` });
    }
    setPending(false);
  }

  return h(PortalLayout, { user },
    h(PortalBreadcrumb),
    h('div', { className: 'upload-layout' },
      h('div', { className: 'upload-intro' },
        h('p', { className: 'upload-intro-label' }, 'AI meeting analysis'),
        h('p', { className: 'upload-intro-title' },
          'Turn a meeting into ', h('strong', null, 'actionable insight.')),
        h('p', { className: 'upload-intro-description' },
          'Upload a Microsoft Teams transcript. Tiger will analyse the conversation and generate a meeting dashboard.'),
        h('ul', null, [
          'Speaker-by-speaker breakdown and contribution scoring',
          'Decisions, action items, and risks surfaced automatically',
          'A multi-tab dashboard you can open in the Portal',
        ].map(point => h('li', { key: point }, h('span', { 'aria-hidden': true }, '✓'), point)))),
      h(PortalCard, { role: 'region', className: 'upload-panel', 'aria-label': 'Transcript upload' },
        result?.status === 'accepted'
          ? h('div', { className: 'upload-confirmation', role: 'status' },
            h('span', { className: 'upload-confirmation-icon', 'aria-hidden': true }, '✓'),
            h('h1', null, 'Transcript queued'),
            h('p', null, submissionsEnabled ? 'Track this upload and open the report from My uploads.'
              : 'When the report is ready, it will appear under its project in All projects.'),
            h('div', { className: 'upload-confirmation-actions' },
              h(PortalButton, { asChild: true }, h('a', { href: submissionsEnabled
                ? `/_portal/submissions#submission-${encodeURIComponent(result.requestId)}` : '/' },
              submissionsEnabled ? 'View my uploads' : 'Browse projects')),
              h(PortalButton, { variant: 'outline', asChild: true }, h('a', { href: '/_portal/upload-transcript' }, 'Generate another report'))))
          : h('form', { action: '/api/v1/submissions', method: 'post', encType: 'multipart/form-data',
            noValidate: true, onSubmit: submit, 'aria-busy': pending },
            h('div', { className: 'upload-heading' },
              h('p', null, 'New request'),
              h('h1', null, 'Upload transcript')),
            h('div', { className: 'upload-field' },
              h(PortalLabel, { htmlFor: 'projectName' }, 'Project name', h('span', { 'aria-hidden': true }, ' *')),
              h(PortalInput, { id: 'projectName', name: 'projectName', type: 'text', required: true, maxLength: 100,
                placeholder: 'e.g. Northwind', disabled: pending, 'aria-invalid': Boolean(errors.project),
                'aria-describedby': errors.project ? 'project-name-error' : undefined,
                onChange: event => {
                  if (errors.project && event.currentTarget.value.trim()) {
                    setErrors(previous => ({ ...previous, project: '' }));
                  }
                } }),
              errors.project && h('p', { id: 'project-name-error', className: 'upload-error', role: 'alert' }, errors.project)),
            h('div', { className: 'upload-field' },
              h(PortalLabel, { htmlFor: 'meetingDate' }, 'Meeting date', h('span', { 'aria-hidden': true }, ' *')),
              h(MeetingDatePicker, { value: meetingDate, max: today, disabled: pending, error: errors.date,
                onChange: value => {
                  setMeetingDate(value);
                  if (errors.date && value && value <= today) setErrors(previous => ({ ...previous, date: '' }));
                } }),
              errors.date && h('p', { id: 'meeting-date-error', className: 'upload-error', role: 'alert' }, errors.date)),
            h('div', { className: 'upload-field' },
              h(PortalLabel, { htmlFor: 'transcriptFile' }, 'Transcript file', h('span', { 'aria-hidden': true }, ' *')),
              h('div', {
                className: 'upload-dropzone', 'data-dragging': dragging, 'data-invalid': Boolean(errors.file),
                onDragOver: event => {
                  if (!event.dataTransfer.types.includes('Files')) return;
                  event.preventDefault();
                  if (!pending) setDragging(true);
                },
                onDragLeave: event => {
                  if (!event.currentTarget.contains(event.relatedTarget)) setDragging(false);
                },
                onDrop: event => {
                  event.preventDefault();
                  setDragging(false);
                  selectFile(event.dataTransfer.files[0]);
                },
              },
                h(PortalInput, { id: 'transcriptFile', ref: fileInput, name: 'file', type: 'file', accept: '.vtt',
                  hidden: true, required: true, disabled: pending, onChange: event => selectFile(event.currentTarget.files[0]) }),
                h('span', { className: 'upload-file-icon', 'aria-hidden': true }, 'VTT'),
                h('strong', null, file?.name || 'Drop your transcript here'),
                h('p', { id: 'transcript-help' }, file ? `${(file.size / 1024).toFixed(1)} KB` : 'WebVTT (.vtt), up to 10 MB'),
                h(PortalButton, { ref: chooseFile, variant: 'outline', size: 'sm', className: 'mt-1 border-input bg-transparent text-foreground hover:bg-muted hover:text-foreground text-base font-medium', type: 'button', disabled: pending,
                  'aria-describedby': errors.file ? 'transcript-error transcript-help' : 'transcript-help',
                  onClick: () => fileInput.current.click() }, file ? 'Choose another file' : 'Choose file')),
              errors.file && h('p', { id: 'transcript-error', className: 'upload-error', role: 'alert' }, errors.file)),
            result?.error && h('p', { className: 'upload-error', role: 'alert' }, result.error),
            result?.signIn && h('p', { role: 'alert' }, 'Your session has expired. ',
              h('a', { href: '/auth/login?returnTo=%2F_portal%2Fupload-transcript' }, 'Sign in with SSW'), ' to submit again.'),
            h(PortalButton, { className: 'w-full', size: 'lg', type: 'submit', disabled: pending }, pending ? 'Sending…' : 'Generate report')))));
}
