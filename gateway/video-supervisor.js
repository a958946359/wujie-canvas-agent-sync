/**
 * canvas-agent video task supervisor.
 *
 * Async video tools may return before their gateway task reaches a terminal
 * state (`waitSeconds: 0`, or a wait shorter than the render). The supervisor
 * is the durable owner of those jobs: it polls through the same
 * `wujie_video_status` tool, keeps the canvas job progress/final media in
 * sync, and finalizes lost, timed-out or unreachable backend tasks so a stale
 * `running` job can never pause canvas synchronisation forever.
 *
 * This module is intentionally free of host imports; the gateway injects the
 * job store and the polling function.
 */

export const TERMINAL_JOB_STATES = Object.freeze(['succeeded', 'failed', 'cancelled']);
export const SUPERVISOR_DEFAULTS = Object.freeze({
  tickMs: 2000,
  adoptAfterMs: 8000,
  activeStaleMs: 15000,
  maxConcurrentPolls: 2,
  maxConsecutiveErrors: 8,
  taskTimeoutMs: 2 * 60 * 60 * 1000,
});

const terminalJob = (state) => state === 'succeeded' || state === 'failed' || state === 'cancelled';

function heartbeatMs(job) {
  const explicit = Number(job && job.heartbeatAt);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  const updated = Date.parse(String(job && job.updatedAt || ''));
  return Number.isFinite(updated) ? updated : 0;
}

/**
 * Whether a stored job still deserves to pause canvas syncing.
 * - terminal jobs stay live until the canvas acknowledges delivery;
 * - classic image/local jobs keep their previous behaviour;
 * - a backend video task is live only while its owner heartbeat is fresh.
 */
export function isJobLive(job, now = Date.now(), staleMs = SUPERVISOR_DEFAULTS.activeStaleMs) {
  if (!job || typeof job !== 'object') return false;
  const state = String(job.state || 'queued');
  if (job.delivered === true) return state === 'queued' || state === 'running';
  if (terminalJob(state)) return true;
  if (job.kind === 'video' && job.taskId) {
    return now - heartbeatMs(job) <= staleMs;
  }
  return true;
}

/**
 * Abort-aware FIFO limiter used for heavy tool calls (max `maxConcurrent`).
 * Queued callers are rejected as soon as their request signal aborts.
 */
export function createLimiter(maxConcurrent) {
  const limit = Math.max(1, Math.floor(Number(maxConcurrent) || 1));
  let active = 0;
  const queue = [];
  const abortError = () => {
    const error = new Error('任务已取消');
    error.name = 'AbortError';
    return error;
  };
  const makeRelease = () => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      active -= 1;
      pump();
    };
  };
  const cleanup = (entry) => {
    if (entry.signal && entry.onAbort) entry.signal.removeEventListener('abort', entry.onAbort);
    entry.onAbort = null;
  };
  function pump() {
    while (active < limit && queue.length > 0) {
      const entry = queue.shift();
      if (entry.signal && entry.signal.aborted) continue;
      cleanup(entry);
      active += 1;
      entry.resolve(makeRelease());
    }
  }
  return {
    async acquire(signal) {
      if (signal && signal.aborted) throw abortError();
      return await new Promise((resolve, reject) => {
        const entry = { signal: signal || null, resolve, reject, onAbort: null };
        if (active < limit && queue.length === 0) {
          active += 1;
          resolve(makeRelease());
          return;
        }
        if (entry.signal) {
          entry.onAbort = () => {
            const index = queue.indexOf(entry);
            if (index >= 0) queue.splice(index, 1);
            cleanup(entry);
            reject(abortError());
          };
          entry.signal.addEventListener('abort', entry.onAbort, { once: true });
        }
        queue.push(entry);
      });
    },
    get active() { return active; },
    get queued() { return queue.length; },
    get max() { return limit; },
  };
}

/**
 * @param {object} options
 * @param {() => any[]} options.loadJobs reads the persisted job list
 * @param {(jobs: any[]) => any} options.saveJobs persists the job list
 * @param {(job: any, ctx: {reason: string}) => Promise<any>} options.pollTask
 *        polls one backend task and updates the stored job (progress/heartbeat/final media)
 * @param {(line: string) => void} [options.log]
 */
export function createVideoSupervisor(options = {}) {
  const {
    loadJobs, saveJobs, pollTask,
    log = () => {},
    tickMs = SUPERVISOR_DEFAULTS.tickMs,
    adoptAfterMs = SUPERVISOR_DEFAULTS.adoptAfterMs,
    activeStaleMs = SUPERVISOR_DEFAULTS.activeStaleMs,
    maxConcurrentPolls = SUPERVISOR_DEFAULTS.maxConcurrentPolls,
    maxConsecutiveErrors = SUPERVISOR_DEFAULTS.maxConsecutiveErrors,
    taskTimeoutMs = SUPERVISOR_DEFAULTS.taskTimeoutMs,
    now = Date.now,
  } = options;
  if (typeof loadJobs !== 'function' || typeof saveJobs !== 'function' || typeof pollTask !== 'function') {
    throw new TypeError('video supervisor requires loadJobs, saveJobs and pollTask');
  }
  const perJob = new Map();
  const pending = new Set();
  let timer = null;
  let stopped = false;
  let ticking = false;
  let inFlight = 0;
  const stats = {
    startedAt: null,
    lastTickAt: null,
    lastPollAt: null,
    adopted: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
    timeouts: 0,
    lost: 0,
    lastError: null,
  };
  const stateOf = (jobId) => {
    let state = perJob.get(jobId);
    if (!state) {
      state = { busy: false, failures: 0, adoptedAt: null, lastPollAt: null, lastError: null };
      perJob.set(jobId, state);
    }
    return state;
  };

  function markFailed(jobId, message, kind = 'failed') {
    const jobs = loadJobs();
    const job = jobs.find((item) => item && item.id === jobId);
    if (!job || terminalJob(job.state)) return false;
    job.state = 'failed';
    job.error = String(message || '视频任务失败').slice(0, 2000);
    job.phase = null;
    job.heartbeatAt = 0;
    job.watchdogPending = false;
    job.watchOwner = 'supervisor';
    job.previewUrl = null;
    job.previewMime = null;
    job.previewStep = null;
    job.previewTotal = null;
    job.updatedAt = new Date(now()).toISOString();
    saveJobs(jobs);
    stats.failed += 1;
    if (kind === 'timeout') stats.timeouts += 1;
    if (kind === 'lost') stats.lost += 1;
    log(`[canvas-agent] watchdog finalized ${jobId}: ${job.error}`);
    return true;
  }

  function eligible(job, at) {
    if (!job || job.kind !== 'video' || !job.taskId) return false;
    if (terminalJob(job.state)) return false;
    if (job.state !== 'queued' && job.state !== 'running') return false;
    if (job.watchOwner === 'supervisor') return true;
    if (job.watchdogPending === true) return true;
    return at - heartbeatMs(job) >= adoptAfterMs;
  }

  async function run(entry, at) {
    const { job, state } = entry;
    try {
      const snapshot = await pollTask(job, { reason: 'supervisor' });
      state.failures = 0;
      state.lastError = null;
      state.lastPollAt = new Date(now()).toISOString();
      stats.lastPollAt = state.lastPollAt;
      const status = String(snapshot && snapshot.status || 'unknown');
      if (status === 'completed') stats.completed += 1;
      else if (status === 'cancelled') stats.cancelled += 1;
      else if (status === 'failed') stats.failed += 1;
      if (!['completed', 'failed', 'cancelled'].includes(status)) {
        const created = Date.parse(String(job.createdAt || ''));
        if (Number.isFinite(created) && created > 0 && now() - created > taskTimeoutMs) {
          markFailed(job.id, `task_timeout：视频任务超过最长等待时间 ${Math.round(taskTimeoutMs / 60000)} 分钟，已由看门狗终止跟踪。`, 'timeout');
        }
      }
    } catch (error) {
      const message = String(error && error.message || error);
      const httpStatus = Number(error && error.status);
      if (error && error.code === 'SUPERVISOR_NOT_READY') return;
      if (httpStatus === 404 || /视频任务不存在|video_not_found|task not found/i.test(message)) {
        state.failures += 1;
        state.lastError = message;
        stats.lastError = message;
        if (markFailed(job.id, `backend_task_lost：视频任务已不在网关中（可能已过期或被清理）：${message}`, 'lost')) {
          log(`[canvas-agent] watchdog lost backend task for ${job.id} (${job.taskId})`);
        }
        return;
      }
      state.failures += 1;
      state.lastError = message;
      stats.lastError = message;
      if (state.failures >= maxConsecutiveErrors) {
        markFailed(job.id, `watchdog_unreachable：连续 ${state.failures} 次无法读取视频任务状态：${message}`, 'timeout');
      }
    } finally {
      state.busy = false;
    }
  }

  async function tick() {
    if (stopped || ticking) return;
    ticking = true;
    try {
      const at = now();
      stats.lastTickAt = new Date(at).toISOString();
      const jobs = loadJobs();
      const candidates = [];
      for (const job of Array.isArray(jobs) ? jobs : []) {
        if (!eligible(job, at)) continue;
        const state = stateOf(job.id);
        if (state.busy) continue;
        candidates.push({ job, state });
      }
      candidates.sort((a, b) => heartbeatMs(a.job) - heartbeatMs(b.job));
      const selected = [];
      for (const entry of candidates) {
        if (inFlight >= maxConcurrentPolls) break;
        inFlight += 1;
        entry.state.busy = true;
        if (!entry.state.adoptedAt) {
          entry.state.adoptedAt = new Date(at).toISOString();
          stats.adopted += 1;
        }
        // Publish ownership/heartbeat before the first async poll starts so
        // /active never sees a just-adopted task as an orphan.
        entry.job.heartbeatAt = at;
        entry.job.watchOwner = 'supervisor';
        entry.job.watchdogPending = false;
        entry.job.updatedAt = new Date(at).toISOString();
        selected.push(entry);
      }
      if (selected.length > 0) saveJobs(jobs);
      for (const entry of selected) {
        const promise = run(entry, at).finally(() => {
          inFlight -= 1;
          pending.delete(promise);
        });
        pending.add(promise);
      }
    } catch (error) {
      stats.lastError = String(error && error.message || error);
    } finally {
      ticking = false;
    }
  }

  return {
    start() {
      if (timer || stopped) return;
      stats.startedAt = new Date(now()).toISOString();
      timer = setInterval(() => { void tick(); }, tickMs);
      if (typeof timer.unref === 'function') timer.unref();
      void tick();
    },
    stop() {
      stopped = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
    tick,
    async drain() {
      while (pending.size > 0) await Promise.allSettled([...pending]);
    },
    status() {
      return {
        ...stats,
        running: inFlight,
        timerActive: Boolean(timer),
        stopped,
        config: { tickMs, adoptAfterMs, activeStaleMs, maxConcurrentPolls, maxConsecutiveErrors, taskTimeoutMs },
        jobs: [...perJob.entries()].map(([id, state]) => ({ id, ...state })),
      };
    },
  };
}
