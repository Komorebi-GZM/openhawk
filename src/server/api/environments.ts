const PROJECTS = "/api/projects/";
const ENVIRONMENTS = "/api/environments/";

export const projectsPath = (path: string): string =>
  path.startsWith(ENVIRONMENTS)
    ? `${PROJECTS}${path.slice(ENVIRONMENTS.length)}`
    : path;
