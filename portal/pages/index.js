import Head from 'next/head';
import { createElement as h } from 'react';
import { ProjectPage, ProjectsPage } from '../src/components.js';
import { UploadPage } from '../src/uploadPage.js';
import { SubmissionsPage } from '../src/submissionsPage.js';

export default function PortalPage({ kind, projects, project, user, uploadEnabled, submissionsEnabled, items, today }) {
  const titles = { upload: 'Upload transcript', submissions: 'My uploads' };
  const title = kind === 'project' ? project.displayName : titles[kind] || 'All projects';
  const content = kind === 'upload' ? h(UploadPage, { user, submissionsEnabled, today })
    : kind === 'submissions' ? h(SubmissionsPage, { user, items, uploadEnabled })
    : kind === 'project' ? h(ProjectPage, { project, user }) : h(ProjectsPage, { projects, user, uploadEnabled, submissionsEnabled });
  return h('div', null,
    h(Head, null, h('title', null, `${title} | SSW TIGER`)),
    content);
}

export function getServerSideProps({ req, res }) {
  // Page data is injected only by the authorized server request, never read from the URL or cookies.
  if (!req.portalPage) return { notFound: true };
  res.setHeader('Cache-Control', 'private, no-store');
  return { props: req.portalPage };
}
