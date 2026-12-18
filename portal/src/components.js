import { createElement as h, Fragment } from 'react';
import { CircleAlert, Folder, FolderLock, LockKeyhole, LogOut } from 'lucide-react';
import { Avatar, AvatarFallback } from '../dist/ui/avatar.js';
import { Breadcrumb, BreadcrumbItem, BreadcrumbLink, BreadcrumbList } from '../dist/ui/breadcrumb.js';
import { PortalBadge, PortalButton, PortalCard, PortalEmpty, PortalEmptyMedia } from './portalUi.js';

const projectHref = project => `/${encodeURIComponent(project)}/`;
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
export const RECENT_MEETINGS = 3;

export function PortalBreadcrumb() {
  return h(Breadcrumb, { className: 'breadcrumb', 'aria-label': 'Breadcrumb' },
    h(BreadcrumbList, { className: 'm-0 list-none gap-2 p-0 text-[inherit] sm:gap-2' }, h(BreadcrumbItem, null, h(BreadcrumbLink, { href: '/' }, '← All projects'))));
}

export function PortalLayout({ user, children }) {
  const name = user?.name || user?.email || 'SSW staff';
  const initials = name.split(/\s+/).filter(Boolean).slice(0, 2).map(word => word[0].toUpperCase()).join('') || '?';
  return h('div', null,
    h('header', { className: 'portal-header' }, h('div', { className: 'header-inner' },
      h('a', { className: 'brand', href: '/' }, h('img', { className: 'brand-logo', src: '/assets/images/app-icon.svg', alt: 'SSW TIGER', width: 152, height: 36 })),
      user && h('div', { className: 'account' },
        h(Avatar, { className: 'size-[30px]', 'aria-hidden': true }, h(AvatarFallback, { className: 'text-xs font-semibold text-secondary-foreground' }, initials)),
        h('span', { className: 'account-name' }, name),
        h(PortalButton, { asChild: true, variant: 'ghost', size: 'sm', className: 'sign-out' },
          h('a', { href: '/auth/logout', 'aria-label': 'Log out' }, h(LogOut, { 'aria-hidden': true }), h('span', null, 'Log out')))))),
    h('main', null, children));
}

function MeetingRow({ project, meeting, home = false }) {
  const stats = meeting.stats || {};
  const when = meeting.date ? `${meeting.weekday} · ${meeting.date}` : '';
  const tooltip = [meeting.title, home && stats.people !== undefined ? `${stats.people} people` : ''].filter(Boolean).join(' · ');
  const chips = [['minutes', 'min'], ['people', 'people'], ['actionItems', 'action items']]
    .filter(([key]) => stats[key] !== undefined)
    .map(([key, unit]) => h(PortalBadge, { className: 'meeting-chip', key }, `${stats[key]} ${unit}`));
  const link = h('a', { className: 'meeting', href: `${projectHref(project)}${encodeURIComponent(meeting.id)}/`, ...(home ? { title: tooltip } : {}) },
    home && (meeting.date
      ? h('span', { className: 'date-tile', 'aria-hidden': true }, h('span', { className: 'date-month' }, meeting.month), h('span', { className: 'date-day' }, meeting.day))
      : h('span', { className: 'date-tile date-tile-blank', 'aria-hidden': true }, h(Folder, { 'aria-hidden': true }))),
    h('span', { className: 'meeting-details' },
      h('span', { className: 'meeting-title' }, h('strong', { title: tooltip }, meeting.title),
        meeting.passwordProtected && h('span', { className: 'meeting-protection', role: 'img',
          'aria-label': 'Password-protected report', title: 'Password-protected report' }, h(LockKeyhole, { 'aria-hidden': true }))),
      when && h('span', { className: 'meeting-when' }, when)),
    !home && h('span', { className: 'meeting-metadata' }, ...chips, h('span', { className: 'arrow', 'aria-hidden': true }, '›')));
  return h('li', null, home ? link : h(PortalCard, { className: 'meeting-card' }, link));
}

function ProjectCard({ project, index }) {
  const hasProtectedReports = project.meetings.some(meeting => meeting.passwordProtected);
  return h('article', { 'aria-labelledby': `project-${index}` },
    h(PortalCard, { className: 'project-card' },
    h('header', { className: 'project-card-header' },
      hasProtectedReports
        ? h('span', { className: 'project-icon', role: 'img',
          'aria-label': 'Contains password-protected reports', title: 'Contains password-protected reports' }, h(FolderLock, { 'aria-hidden': true }))
        : h('span', { className: 'project-icon' }, h(Folder, { 'aria-hidden': true })),
      h('div', { className: 'project-details' },
        h('h2', { id: `project-${index}` }, h('a', { href: projectHref(project.project) }, project.displayName)),
        h('p', { className: 'project-meta' }, plural(project.meetings.length, 'meeting'),
          project.meetings.length > RECENT_MEETINGS && h(Fragment, null, ' · ', h('a', { className: 'view-all', href: projectHref(project.project) }, 'View all ', h('span', { 'aria-hidden': true }, '→')))))),
    h('ul', { className: 'meetings' }, ...project.meetings.slice(0, RECENT_MEETINGS).map(meeting => h(MeetingRow, { key: meeting.id, project: project.project, meeting, home: true })))));
}

export function ProjectsPage({ projects, user, uploadEnabled, submissionsEnabled }) {
  return h(PortalLayout, { user },
    h('div', { className: 'heading projects-heading' }, h('div', null,
      h('div', { className: 'title-row' }, h('h1', null, 'All projects'), projects.length > 0 && h(PortalBadge, { className: 'count' }, projects.length)),
      projects.length > 0 && h('p', null, 'The latest meeting reports from each project.')),
    h('div', { className: 'portal-actions' },
      submissionsEnabled && h(PortalButton, { asChild: true, variant: 'outline' }, h('a', { href: '/_portal/submissions' }, 'My uploads')),
      uploadEnabled && h(PortalButton, { asChild: true }, h('a', { href: '/_portal/upload-transcript' }, 'Generate report')))),
    projects.length > 0
      ? h('section', { 'aria-label': 'Projects', className: 'project-grid' }, ...projects.map((project, index) => h(ProjectCard, { key: project.project, project, index })))
      : h(PortalEmpty, { role: 'region', 'aria-label': 'Projects', className: 'empty' }, h(PortalEmptyMedia, null, h(Folder, { 'aria-hidden': true })),
        h('h2', null, 'No meeting reports yet'), h('p', null, 'When TIGER publishes a meeting report, its project shows up here with the latest meetings.')));
}

export function ProjectPage({ project, user }) {
  return h(PortalLayout, { user }, h('div', { className: 'project-page' },
    h(PortalBreadcrumb),
    h('div', { className: 'heading project-heading' },
      h('div', { className: 'project-title' }, h('span', { className: 'brand-squares', 'aria-hidden': true }, ...[0, 1, 2, 3].map(key => h('i', { key }))),
        h('div', null, h('h1', null, project.displayName), h('p', null, 'Meeting Dashboards'))),
      h('div', { className: 'meeting-count' }, h('strong', null, project.meetings.length), h('span', null, 'meetings'))),
    h('ul', { className: 'meetings project-meetings' }, ...project.meetings.map(meeting => h(MeetingRow, { key: meeting.id, project: project.project, meeting }))),
    h('footer', { className: 'project-footer' }, 'Generated by SSW Tiger')));
}

export function MessagePage({ title, message, action, status }) {
  return h(PortalLayout, null, h(PortalCard, { role: 'region', className: 'message', 'aria-labelledby': 'message-title' },
    h(PortalEmptyMedia, null, h(CircleAlert, { 'aria-hidden': true })),
    h('h1', { id: 'message-title' }, title),
    h('p', { className: 'message-description' }, message),
    action && h('div', { className: 'message-actions' }, h(PortalButton, { asChild: true }, h('a', { href: action.href }, action.label))),
    status && h('p', { className: 'message-status' }, status)));
}
