/**
 * The job workers of the browser demo – the same job types and rules as the C# workers in src/AegisFlow.Workers.
 * A handler returns the variables to complete the job with, throws RuleViolation for a BPMN error, or throws
 * anything else to fail the job (the runtime retries with back-off until the retries are used up).
 */
import type { Engine, Job, Vars } from '../engine/engine';
import { DAY, Directory, app, course, courses, role, type Grant } from './directory';

export class RuleViolation extends Error {
  constructor(public code: string, message: string) { super(message); }
}

type Handler = (job: Job, vars: Vars, ctx: { engine: Engine; dir: Directory; now: number }) => Vars | void;

const str = (v: unknown) => (v === null || v === undefined ? '' : String(v));

export const handlers: Record<string, Handler> = {
  'check-request-rules': (job, v, { engine, dir, now }) => {
    const beneficiary = dir.employee(str(v.beneficiaryId));
    const refuse = (reason: string) => { throw new RuleViolation('REQUEST_RULE_VIOLATION', reason); };
    if (!beneficiary) refuse(`Employee ${str(v.beneficiaryId)} does not exist.`);
    if (!role(str(v.appCode), str(v.role))) refuse(`${str(v.appName)} has no role '${str(v.role)}'.`);
    if (dir.activeGrant(beneficiary!.id, str(v.appCode), str(v.role))) refuse(`${beneficiary!.name} already has ${str(v.role)} in ${str(v.appName)}.`);
    const open = Object.values(engine.state.instances).filter((i) => i.processId === 'access-request' && i.state === 'ACTIVE' && i.key !== job.instanceKey && i.vars.beneficiaryId === beneficiary!.id);
    if (open.some((i) => i.vars.appCode === v.appCode && i.vars.role === v.role)) refuse('There is already an open request for this role.');
    if (open.length >= 5) refuse(`${beneficiary!.name} already has 5 open requests.`);
    if (v.requiredCourse && !v.onboarding && !dir.validCompletion(beneficiary!.id, str(v.requiredCourse), now)) {
      refuse(`${str(v.appName)} requires a valid '${course(str(v.requiredCourse))?.title ?? str(v.requiredCourse)}' completion.`);
    }
    return { rulesCheckedAt: new Date(now).toISOString() };
  },

  notify: (job, v, { engine, dir, now }) => {
    if (dir.state.outages.mail) throw new Error('SMTP server mail.aegis.example:587 refused the connection');
    const template = job.headers.template ?? 'generic';
    const what = `${str(v.role)} in ${str(v.appName)}`;
    const to: string[] = [];
    let subject = '', body = '';
    if (template.startsWith('reminder-')) {
      const step = template.slice('reminder-'.length);
      const task = Object.values(engine.state.userTasks).find((t) => t.instanceKey === job.instanceKey && t.elementId === `Task_${step}Approval`);
      if (task?.assignee) to.push(task.assignee);
      else for (const g of task?.candidateGroups ?? []) to.push(...dir.inGroup(g).map((e) => e.id));
      subject = `Reminder: ${str(v.beneficiaryName)} is waiting for your decision`;
      body = `${str(v.beneficiaryName)} asked for ${what}: "${str(v.justification)}". The request expires if nobody decides within 7 days.`;
    } else {
      to.push(str(v.beneficiaryId));
      if (v.requesterId !== v.beneficiaryId) to.push(str(v.requesterId));
      switch (template) {
        case 'granted': subject = `Access granted: ${what}`; body = `You can use ${what} now. It is valid for ${str(v.validDays)} days.`; break;
        case 'declined': {
          const why = v.lastDecision === 'refused' ? str(v.lastComment)
            : v.lastDecision === 'expired' ? `Nobody decided within 7 days (${str(v.lastStep)} approval).`
            : `Rejected at the ${str(v.lastStep)} approval${v.lastComment ? `: ${str(v.lastComment)}` : '.'}`;
          subject = `Not granted: ${what}`; body = why; break;
        }
        case 'withdrawn': subject = `Withdrawn: ${what}`; body = 'The request was withdrawn. Nothing was granted.'; break;
        case 'ended': subject = `Access ended: ${what}`; body = v.revokedBecause ? `The access was revoked (${str(v.revokedBecause)}).` : v.reviewDecision === 'remove' ? 'The application owner removed the access in the periodic review.' : 'The access expired.'; break;
        default: subject = template; body = '';
      }
    }
    for (const id of [...new Set(to)]) dir.state.mails.unshift({ id: dir.next('M'), at: now, to: id, subject, body, template, requestId: str(v.requestId) });
    if (dir.state.mails.length > 400) dir.state.mails.length = 400;
    return { [`notified_${template.replace(/-/g, '_')}`]: new Date(now).toISOString() };
  },

  'provision-access': (_job, v, { dir, now }) => {
    const r = role(str(v.appCode), str(v.role));
    if (!r) throw new Error(`Unknown role ${str(v.role)}`);
    if (v.provisioning === 'ldap-group') {
      if (dir.state.outages.ldap) throw new Error('LDAP server ldap.aegis.example:636 is not reachable (connect timed out)');
      const members = (dir.state.ldapGroups[r.group!] ??= []);
      if (!members.includes(str(v.beneficiaryId))) members.push(str(v.beneficiaryId));
    }
    const grant = issueGrant(dir, v, now, str(v.provisioning));
    return { grantId: grant.id, provisionedAt: new Date(now).toISOString() };
  },

  'start-access-lifecycle': (_job, v, { engine, dir, now }) => {
    const grant = v.grantId ? dir.state.grants.find((g) => g.id === v.grantId) : issueGrant(dir, v, now, 'manual');
    if (grant) grant.expiresAt = now + Number(v.validDays ?? 365) * DAY;
    engine.publishMessage('access-granted', str(v.requestId), {
      requestId: v.requestId, grantId: grant?.id, beneficiaryId: v.beneficiaryId, beneficiaryName: v.beneficiaryName, requesterId: v.requesterId,
      appCode: v.appCode, appName: v.appName, role: v.role, ownerId: v.ownerId, provisioning: v.provisioning, validDays: v.validDays, privileged: v.privileged,
    });
    return { grantId: grant?.id };
  },

  'revoke-access': (_job, v, { dir, now }) => {
    const r = role(str(v.appCode), str(v.role));
    if (v.provisioning === 'ldap-group' && r?.group) {
      if (dir.state.outages.ldap) throw new Error('LDAP server ldap.aegis.example:636 is not reachable (connect timed out)');
      dir.state.ldapGroups[r.group] = (dir.state.ldapGroups[r.group] ?? []).filter((m) => m !== v.beneficiaryId);
    }
    const g = dir.state.grants.find((x) => x.id === v.grantId);
    if (g && g.state === 'active') { g.state = 'ended'; g.endedAt = now; g.endReason = v.revokedBecause ? str(v.revokedBecause) : v.reviewDecision === 'remove' ? 'review' : 'expired'; }
    return { revokedAt: new Date(now).toISOString() };
  },

  'create-account': (_job, v, { dir, now }) => {
    if (dir.state.outages.ldap) throw new Error('LDAP server ldap.aegis.example:636 is not reachable (connect timed out)');
    const e = dir.employee(str(v.employeeId));
    const name = e?.email.split('@')[0] ?? str(v.employeeId).toLowerCase();
    dir.state.accounts[str(v.employeeId)] = { name, createdAt: now };
    return { accountName: name };
  },

  'assign-trainings': (_job, v, { dir, now }) => {
    const start = Date.parse(str(v.startDate)) || now;
    const mandatory = courses.filter((c) => c.mandatory).map((c) => c.code);
    for (const c of mandatory) dir.state.assignments.push({ employeeId: str(v.employeeId), course: c, dueAt: start + 30 * DAY });
    return { assignedCourses: mandatory };
  },

  'activate-employee': (_job, v, { dir, now }) => {
    const e = dir.employee(str(v.employeeId));
    if (e) e.status = 'active';
    return { activatedAt: new Date(now).toISOString() };
  },
};

function issueGrant(dir: Directory, v: Vars, now: number, via: string): Grant {
  const existing = dir.state.grants.find((g) => g.requestId === v.requestId && g.state === 'active');
  if (existing) return existing;
  const grant: Grant = {
    id: dir.next('G'), employeeId: str(v.beneficiaryId), appCode: str(v.appCode), role: str(v.role), grantedAt: now,
    expiresAt: now + Number(v.validDays ?? 365) * DAY, requestId: str(v.requestId), state: 'active', via,
  };
  dir.state.grants.push(grant);
  return grant;
}

export interface WorkStats { completed: number; failed: number; errors: number; durations: { type: string; ms: number }[] }

/** One polling round of every worker; repeats while there is work (a completed job often creates the next one). */
export function runWorkers(engine: Engine, dir: Directory, rounds = 40): WorkStats {
  const stats: WorkStats = { completed: 0, failed: 0, errors: 0, durations: [] };
  for (let r = 0; r < rounds; r++) {
    let any = false;
    for (const type of Object.keys(handlers)) {
      for (const job of engine.activateJobs(type, `demo-${type}`, 32, 60_000)) {
        any = true;
        const t0 = performance.now();
        try {
          const out = handlers[type](job, job.variables, { engine, dir, now: engine.now }) ?? {};
          engine.completeJob(job.key, out);
          stats.completed++;
        } catch (e) {
          if (e instanceof RuleViolation) {
            engine.throwError(job.key, e.code, e.message, { refusalReason: e.message });
            stats.errors++;
          } else {
            const retries = job.retries - 1;
            engine.failJob(job.key, retries, e instanceof Error ? e.message : String(e), Math.min(60_000, 5_000 * 2 ** Math.max(0, 4 - retries)));
            stats.failed++;
          }
        }
        stats.durations.push({ type, ms: performance.now() - t0 + simulatedLatency(type) });
      }
    }
    if (!any) break;
  }
  return stats;
}

const LATENCY: Record<string, [number, number]> = {
  'provision-access': [80, 400], 'revoke-access': [60, 300], 'create-account': [100, 500], notify: [20, 120], 'check-request-rules': [10, 60],
};
function simulatedLatency(type: string) { const [a, b] = LATENCY[type] ?? [5, 40]; return a + Math.random() * (b - a); }

export { app };
