// Minimal legacy responses for the Fastify authorization and BYOK regression
// harness. App Router in apps/console owns the user-facing console.
import type { ProjectSummary, projectDetails } from "./store.js";

function escape(input: string) {
  return input.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}
export function errorPage(message: string, back = "/") {
  return `<main><p role="alert">${escape(message)}</p><a href="${escape(back)}">돌아가기</a></main>`;
}
export function loginPage(error = "") {
  return `<main><p>${escape(error)}</p><form method="post" action="/login"><input type="password" name="token"><button>로그인</button></form></main>`;
}
export function issuedPage(_project: string, key: string, _projects: ProjectSummary[]) {
  return `<main><code>${escape(key)}</code></main>`;
}
export function projectsPage(projects: ProjectSummary[]) {
  return `<main>${projects.map(project => `<a href="/projects/${escape(project.id)}">${escape(project.name ?? project.id)}</a>`).join("")}</main>`;
}
export function settingsPage(projects: ProjectSummary[], _project?: string, _env?: unknown, _key?: boolean, _vault?: boolean) {
  return projectsPage(projects);
}
export function consolePage(_projects: ProjectSummary[], details: Awaited<ReturnType<typeof projectDetails>>, _options: object) {
  return `<main>${details.routes.map(route => `<p>${escape(route.alias)} · ${route.byok_connection_id ? "BYOK · 개인 부담" : "회사 키"}</p>`).join("")}</main>`;
}
