import type { KaziProject, KaziStatus } from '../kazi.js';
import { esc } from './layout.js';

export interface ProjectMetadata {
  main_project: string;
  projects: { name: string; kazi: KaziProject | null }[];
  kazi_status: KaziStatus;
}
export function kaziLink(project: KaziProject, webUrl: string): string {
  return '<a href="' + esc(webUrl + '/projects/' + encodeURIComponent(project.id)) + '">' +
    esc(project.id + ' · ' + project.name) + '</a>' +
    (project.freshness === 'stale' ? ' <small>(stale)</small>' : '');
}
export function projectMemberships(metadata: ProjectMetadata, webUrl?: string): string {
  const projects = metadata.projects.map((project) => {
    const href = '/library?' + new URLSearchParams({project:project.name});
    return '<span><a href="' + esc(href) + '">' + esc(project.name) + '</a>' +
      (project.name === metadata.main_project ? ' <small>(main)</small>' : '') +
      (project.kazi && webUrl ? ' — ' + kaziLink(project.kazi,webUrl) : '') + '</span>';
  }).join(' <span aria-hidden="true">·</span> ');
  const status = metadata.kazi_status === 'unavailable' ? ' Kazi links unavailable.' : '';
  return '<nav class="project-memberships" aria-label="Document projects"><strong>Projects</strong> ' + projects + status + '</nav>';
}
