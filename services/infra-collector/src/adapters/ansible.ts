import {
  asNumber,
  asString,
  buildEvent,
  isRecord,
  nowIso,
  resolveService,
  stableEventKey,
  toIso,
} from '../redact.js';
import type { AdapterContext, InfraEvent, Severity } from '../types.js';

function isNoLogResult(result: Record<string, unknown>): boolean {
  if (result._ansible_no_log === true) {
    return true;
  }
  if (result.censored !== undefined && result.censored !== null && String(result.censored).length > 0) {
    return true;
  }
  return false;
}

export function normalizeAnsible(raw: unknown, ctx: AdapterContext): InfraEvent[] {
  if (!isRecord(raw)) {
    return [];
  }

  const observed = nowIso(ctx);
  const events: InfraEvent[] = [];
  const executionId = asString(raw.playbook_uuid) ?? asString(raw.execution_id);

  // Support standard Ansible JSON callback format: { plays: [...], stats: {...} }
  const plays = Array.isArray(raw.plays) ? raw.plays : [];
  for (const play of plays) {
    if (!isRecord(play)) {
      continue;
    }
    const playMeta = isRecord(play.play) ? play.play : {};
    const playName = asString(playMeta.name) ?? 'ansible-play';
    const tasks = Array.isArray(play.tasks) ? play.tasks : [];

    for (const taskEntry of tasks) {
      if (!isRecord(taskEntry)) {
        continue;
      }
      const taskMeta = isRecord(taskEntry.task) ? taskEntry.task : {};
      const taskName = asString(taskMeta.name) ?? 'task';
      const moduleName = asString(taskMeta.action) ?? asString(taskMeta.module) ?? null;
      const duration = isRecord(taskMeta.duration) ? taskMeta.duration : {};
      const eventTime = toIso(duration.end ?? duration.start, observed);
      const hosts = isRecord(taskEntry.hosts) ? taskEntry.hosts : {};

      for (const [hostName, hostRes] of Object.entries(hosts)) {
        if (!isRecord(hostRes)) {
          continue;
        }
        const failed = hostRes.failed === true;
        const unreachable = hostRes.unreachable === true;
        const changed = hostRes.changed === true;
        const skipped = hostRes.skipped === true;

        if (!failed && !unreachable && !changed && !skipped) {
          continue;
        }

        const service = resolveService(ctx, hostName, playName);
        if (isNoLogResult(hostRes)) {
          // Skip no_log/censored results unless failed or unreachable (then emit minimal notice)
          if (!failed && !unreachable) {
            continue;
          }
          const operation = unreachable ? 'task_unreachable' : 'task_failed';
          events.push(
            buildEvent(
              {
                event_key: stableEventKey(['ansible', executionId ?? playName, taskName, hostName, operation]),
                source_type: 'ansible',
                service,
                host: hostName,
                resource_kind: 'ansible_task',
                resource_name: taskName,
                execution_id: executionId,
                event_time: eventTime,
                observed_time: observed,
                severity: 'error',
                category: unreachable ? 'connectivity' : 'automation',
                operation,
                message: `no_log task ${taskName} ${unreachable ? 'unreachable' : 'failed'} on ${hostName}`,
                attributes: {
                  play: playName,
                  no_log: true,
                  ...(moduleName ? { module: moduleName } : {}),
                },
              },
              ctx,
            ),
          );
          continue;
        }

        let severity: Severity = 'info';
        let operation = 'task_changed';
        if (unreachable) {
          severity = 'error';
          operation = 'task_unreachable';
        } else if (failed) {
          severity = 'error';
          operation = 'task_failed';
        } else if (skipped) {
          severity = 'info';
          operation = 'task_skipped';
        }

        // Strict allowlist: msg, rc, module name only
        const msg = asString(hostRes.msg);
        const rc = asNumber(hostRes.rc);
        const message = msg
          ? `${taskName} (${hostName}): ${msg}`
          : `${taskName} ${operation.replace('task_', '')} on ${hostName}`;

        events.push(
          buildEvent(
            {
              event_key: stableEventKey(['ansible', executionId ?? playName, taskName, hostName, operation]),
              source_type: 'ansible',
              service,
              host: hostName,
              resource_kind: 'ansible_task',
              resource_name: taskName,
              execution_id: executionId,
              event_time: eventTime,
              observed_time: observed,
              severity,
              category: unreachable ? 'connectivity' : 'automation',
              operation,
              message,
              attributes: {
                play: playName,
                changed,
                failed,
                unreachable,
                skipped,
                ...(moduleName ? { module: moduleName } : {}),
                ...(rc !== null ? { rc } : {}),
              },
            },
            ctx,
          ),
        );
      }
    }
  }

  // Stats summary per host
  const stats = isRecord(raw.stats) ? raw.stats : {};
  for (const [hostName, hostStats] of Object.entries(stats)) {
    if (!isRecord(hostStats)) {
      continue;
    }
    const failures = asNumber(hostStats.failures) ?? 0;
    const unreachable = asNumber(hostStats.unreachable) ?? 0;
    const changed = asNumber(hostStats.changed) ?? 0;
    const ok = asNumber(hostStats.ok) ?? 0;
    const skipped = asNumber(hostStats.skipped) ?? 0;
    const severity: Severity = failures > 0 || unreachable > 0 ? 'error' : 'info';

    events.push(
      buildEvent(
        {
          event_key: stableEventKey(['ansible', executionId ?? 'run', 'stats', hostName]),
          source_type: 'ansible',
          service: resolveService(ctx, hostName),
          host: hostName,
          resource_kind: 'ansible_stats',
          resource_name: hostName,
          execution_id: executionId,
          event_time: observed,
          observed_time: observed,
          severity,
          category: 'automation',
          operation: 'playbook_stats',
          message: `Ansible stats for ${hostName}: ok=${ok} changed=${changed} failures=${failures} unreachable=${unreachable} skipped=${skipped}`,
          attributes: {
            ok,
            changed,
            failures,
            unreachable,
            skipped,
          },
        },
        ctx,
      ),
    );
  }

  return events;
}
