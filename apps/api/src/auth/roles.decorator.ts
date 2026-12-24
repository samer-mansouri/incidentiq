import { SetMetadata } from '@nestjs/common';

export type PlatformRole = 'admin' | 'incident_lead' | 'engineer';
export type ProjectScopeMode = 'project' | 'incident';

export const ROLES_KEY = 'platform_roles';
export const PROJECT_SCOPE_KEY = 'platform_project_scope';

export const Roles = (...roles: PlatformRole[]) =>
  SetMetadata(ROLES_KEY, roles);

export const ProjectScope = (mode: ProjectScopeMode) =>
  SetMetadata(PROJECT_SCOPE_KEY, mode);
