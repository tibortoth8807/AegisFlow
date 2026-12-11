/** The fictional company and everything the workers read and write: grants, LDAP groups, trainings, mails. */
import company from '../../../seed/company.json';

export const DAY = 86_400_000;
export interface Employee {
  id: string; name: string; title: string; team: string; department: string; managerId: string | null; type: string;
  email: string; location: string; status: string; startDaysAgo: number | null; groups: string[];
}
export interface AppRole { name: string; description: string; privileged: boolean; validityDays: number; risk: string; group: string | null }
export interface Application { code: string; name: string; description: string; ownerId: string; provisioning: string; requiredCourse: string | null; roles: AppRole[] }
interface Company {
  personas: Record<string, string>; employees: Employee[]; applications: Application[];
  courses: { code: string; title: string; mandatory: boolean; validityMonths: number }[];
  completions: { employeeId: string; course: string; completedDaysAgo: number }[];
  teamDefaults: Record<string, { appCode: string; role: string }[]>;
  grants: { employeeId: string; appCode: string; role: string; grantedDaysAgo: number }[];
}
const data = company as unknown as Company;

export interface Grant {
  id: string; employeeId: string; appCode: string; role: string; grantedAt: number; expiresAt?: number;
  requestId?: string; state: 'active' | 'ended'; endedAt?: number; endReason?: string; via: string;
}
export interface RequestRecord {
  id: string; instanceKey: string; requesterId: string; beneficiaryId: string; appCode: string; role: string;
  justification: string; createdAt: number; source: 'portal' | 'onboarding' | 'load';
}
export interface Mail { id: string; at: number; to: string; subject: string; body: string; template: string; requestId?: string }
export interface Completion { employeeId: string; course: string; completedAt: number }
export interface Assignment { employeeId: string; course: string; dueAt: number }

export interface DirectoryState {
  seq: number;
  employees: Employee[];
  grants: Grant[];
  requests: RequestRecord[];
  mails: Mail[];
  completions: Completion[];
  assignments: Assignment[];
  ldapGroups: Record<string, string[]>;
  accounts: Record<string, { name: string; createdAt: number }>;
  outages: { ldap: boolean; mail: boolean };
}

export function seedDirectory(now: number): DirectoryState {
  const employees = structuredClone(data.employees);
  const grants: Grant[] = data.grants.map((g, i) => ({
    id: `G-${String(i + 1).padStart(4, '0')}`, employeeId: g.employeeId, appCode: g.appCode, role: g.role,
    grantedAt: now - g.grantedDaysAgo * DAY, expiresAt: now + (365 - (g.grantedDaysAgo % 365)) * DAY, state: 'active', via: 'seed',
  }));
  const ldapGroups: Record<string, string[]> = {};
  for (const g of grants) {
    const group = role(g.appCode, g.role)?.group;
    if (group) (ldapGroups[group] ??= []).push(g.employeeId);
  }
  return {
    seq: 1000, employees, grants, requests: [], mails: [],
    completions: data.completions.map((c) => ({ employeeId: c.employeeId, course: c.course, completedAt: now - c.completedDaysAgo * DAY })),
    assignments: [], ldapGroups,
    accounts: Object.fromEntries(employees.filter((e) => e.status === 'active').map((e) => [e.id, { name: e.email.split('@')[0], createdAt: now - (e.startDaysAgo ?? 0) * DAY }])),
    outages: { ldap: false, mail: false },
  };
}

export const personas = data.personas as Record<'employee' | 'manager' | 'owner' | 'hr' | 'security' | 'admin', string>;
export const applications: Application[] = data.applications;
export const courses = data.courses;
export const teamDefaults = data.teamDefaults as Record<string, { appCode: string; role: string }[]>;
export const app = (code: string) => applications.find((a) => a.code === code);
export const role = (appCode: string, name: string) => app(appCode)?.roles.find((r) => r.name === name);
export const course = (code: string | null | undefined) => courses.find((c) => c.code === code);

export class Directory {
  constructor(public state: DirectoryState) {}
  next(prefix: string) { return `${prefix}-${++this.state.seq}`; }
  employee(id: string | undefined | null) { return this.state.employees.find((e) => e.id === id); }
  name(id: string | undefined | null) { return this.employee(id)?.name ?? id ?? '—'; }
  reports(managerId: string) { return this.state.employees.filter((e) => e.managerId === managerId); }
  inGroup(group: string) { return this.state.employees.filter((e) => e.groups.includes(group)); }
  activeGrant(employeeId: string, appCode: string, roleName: string) {
    return this.state.grants.find((g) => g.state === 'active' && g.employeeId === employeeId && g.appCode === appCode && g.role === roleName);
  }
  validCompletion(employeeId: string, courseCode: string, now: number) {
    const c = course(courseCode);
    return this.state.completions.some((x) => x.employeeId === employeeId && x.course === courseCode && x.completedAt + (c?.validityMonths ?? 12) * 30 * DAY > now);
  }
}
