import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MessagePage, ProjectsPage, ProjectPage } from './components.js';
import { UploadPage } from './uploadPage.js';
import { SubmissionsPage } from './submissionsPage.js';

export const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export { RECENT_MEETINGS } from './components.js';

function reactPage(title, content) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)} | SSW TIGER</title><link rel="stylesheet" href="/assets/portal.css"></head><body>${renderToStaticMarkup(content)}</body></html>`;
}

export function projectsPage(projects, user, uploadEnabled, submissionsEnabled) {
  return reactPage('All projects', createElement(ProjectsPage, { projects, user, uploadEnabled, submissionsEnabled }));
}

export function uploadPage(user, submissionsEnabled) {
  return reactPage('Upload transcript', createElement(UploadPage, { user, submissionsEnabled }));
}

export function submissionsPage(user, items, uploadEnabled) {
  return reactPage('My uploads', createElement(SubmissionsPage, { user, items, uploadEnabled, useBrowserTimeZone: false }));
}

export function projectPage(project, user) {
  return reactPage(project.displayName, createElement(ProjectPage, { project, user }));
}

export function messagePage(title, message, action = null, status = '') {
  return reactPage(title, createElement(MessagePage, { title, message, action, status }));
}
