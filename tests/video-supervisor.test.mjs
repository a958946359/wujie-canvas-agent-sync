import test from 'node:test';
import assert from 'node:assert/strict';
import { createLimiter, createVideoSupervisor, isJobLive, SUPERVISOR_DEFAULTS } from '../gateway/video-supervisor.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fixtureJob(overrides = {}) {
  return {
    id: 'caj_test', kind: 'video', title: 'test video', model: 'video-rife',
    state: 'running', progress: 0.1, phase: null, step: null, totalSteps: null,
    error: null, taskId: 'task_test', media: [], delivered: false,
    createdAt: new Date(1000000).toISOString(), updatedAt: new Date(1000000).toISOString(),
    heartbeatAt: 1000000, watchOwner: 'supervisor', watchdogPending: false,
    ...overrides,
  };
}

function harness(initialJobs, pollTask, overrides = {}) {
  let jobs = initialJobs.map((job) => ({ ...job }));
  let clock = overrides.clock ?? 20000;
  const supervisor = createVideoSupervisor({
    loadJobs: () => jobs.map((job) => ({ ...job })),
    saveJobs: (next) => { jobs = next.map((job) => ({ ...job })); },
    pollTask: (job, ctx) => pollTask(job, ctx, (patch) => {
      const index = jobs.findIndex((item) => item.id === job.id);
      if (index >= 0) jobs[index] = { ...jobs[index], ...patch };
    }, () => jobs.find((item) => item.id === job.id)),
    now: () => clock,
    tickMs: 1000000,
    ...overrides,
  });
  return {
    supervisor,
    jobs: () => jobs,
    job: (id = 'caj_test') => jobs.find((item) => item.id === id),
    advance: (ms) => { clock += ms; },
  };
}

test('isJobLive keeps terminal jobs until delivery but drops stale running video tasks', () => {
  const now = 50000;
  assert.equal(isJobLive({ state: 'succeeded', delivered: false, updatedAt: new Date(now).toISOString() }, now), true);
  assert.equal(isJobLive({ state: 'failed', delivered: false }, now), true);
  assert.equal(isJobLive({ state: 'succeeded', delivered: true }, now), false);
  assert.equal(isJobLive({ kind: 'video', state: 'running', taskId: 't1', heartbeatAt: now - 1000, delivered: false }, now), true);
  assert.equal(isJobLive({ kind: 'video', state: 'running', taskId: 't1', heartbeatAt: now - SUPERVISOR_DEFAULTS.activeStaleMs - 1, delivered: false }, now), false);
  // Old records without heartbeatAt fall back to updatedAt.
  assert.equal(isJobLive({ kind: 'video', state: 'running', taskId: 't1', updatedAt: new Date(now - 2000).toISOString(), delivered: false }, now), true);
  assert.equal(isJobLive({ kind: 'video', state: 'running', taskId: 't1', updatedAt: new Date(now - 60000).toISOString(), delivered: false }, now), false);
  // Image tasks keep the classic behaviour (they have no backend taskId).
  assert.equal(isJobLive({ kind: 'image', state: 'running', updatedAt: new Date(0).toISOString(), delivered: false }, now), true);
});

test('createLimiter enforces FIFO max concurrency and releases slots', async () => {
  const limiter = createLimiter(2);
  let active = 0;
  let maxActive = 0;
  const started = [];
  const run = async (id) => {
    const release = await limiter.acquire();
    started.push(id);
    active += 1;
    maxActive = Math.max(maxActive, active);
    await sleep(15);
    active -= 1;
    release();
  };
  await Promise.all([0, 1, 2, 3, 4, 5].map((id) => run(id)));
  assert.deepEqual(started, [0, 1, 2, 3, 4, 5]);
  assert.equal(maxActive, 2);
  assert.equal(limiter.active, 0);
  assert.equal(limiter.queued, 0);
});

test('createLimiter removes an aborted queued waiter without leaking a slot', async () => {
  const limiter = createLimiter(1);
  const first = await limiter.acquire();
  const controller = new AbortController();
  const waiting = limiter.acquire(controller.signal);
  await sleep(1);
  assert.equal(limiter.queued, 1);
  controller.abort();
  await assert.rejects(waiting, /任务已取消/);
  assert.equal(limiter.queued, 0);
  first();
  const second = await limiter.acquire();
  assert.equal(limiter.active, 1);
  second();
  assert.equal(limiter.active, 0);
});

test('supervisor adopts a waitSeconds:0 handoff and completes it without any status tool call', async () => {
  const calls = [];
  const h = harness([fixtureJob({ watchOwner: 'pending', watchdogPending: true, progress: 0.1 })], async (job, ctx, patch, current) => {
    calls.push(ctx.reason);
    if (calls.length === 1) {
      patch({ progress: 0.5, heartbeatAt: 20000, watchOwner: 'supervisor', watchdogPending: false });
      return { id: job.taskId, status: 'running', progress: 0.5 };
    }
    patch({ state: 'succeeded', progress: 1, phase: 'completed', heartbeatAt: 0, watchOwner: 'supervisor', watchdogPending: false });
    return { id: job.taskId, status: 'completed', progress: 1, path: 'out.mp4' };
  });
  await h.supervisor.tick();
  await h.supervisor.drain();
  assert.equal(h.job().state, 'running');
  assert.equal(h.job().progress, 0.5);
  assert.equal(h.job().watchOwner, 'supervisor');
  assert.equal(h.job().watchdogPending, false);
  assert.equal(h.job().heartbeatAt, 20000);

  await h.supervisor.tick();
  await h.supervisor.drain();
  assert.equal(h.job().state, 'succeeded');
  assert.equal(h.job().progress, 1);
  assert.equal(h.job().phase, 'completed');
  assert.equal(h.job().delivered, false);
  assert.equal(isJobLive(h.job(), 21000), true, 'completed result stays active until canvas delivery');
  const status = h.supervisor.status();
  assert.equal(status.adopted, 1);
  assert.equal(status.completed, 1);
  assert.equal(status.failed, 0);
  assert.equal(status.running, 0);
  assert.deepEqual(calls, ['supervisor', 'supervisor']);
});

test('supervisor stops polling once the canvas acknowledged delivery', async () => {
  let calls = 0;
  const h = harness([fixtureJob({ state: 'succeeded', progress: 1, delivered: true, heartbeatAt: 0 })], async () => {
    calls += 1;
    return { status: 'completed' };
  });
  await h.supervisor.tick();
  await h.supervisor.drain();
  assert.equal(calls, 0);
  assert.equal(h.job().state, 'succeeded');
});

test('supervisor leaves an actively polled foreground waiter alone, then adopts after the lease expires', async () => {
  let calls = 0;
  const h2 = harness([fixtureJob({ watchOwner: 'foreground', watchdogPending: false, heartbeatAt: 20000 })], async (job, ctx, patch) => {
    calls += 1;
    patch({ progress: 0.6, heartbeatAt: 20500, watchOwner: 'supervisor', watchdogPending: false });
    return { status: 'running', progress: 0.6 };
  }, { clock: 25000 });
  await h2.supervisor.tick();
  await h2.supervisor.drain();
  assert.equal(calls, 0, '5s old foreground heartbeat is still within the 8s adopt grace');

  h2.advance(4000); // 29s, heartbeat is 9s old
  await h2.supervisor.tick();
  await h2.supervisor.drain();
  assert.equal(calls, 1);
  assert.equal(h2.job().watchOwner, 'supervisor');
  assert.equal(h2.job().heartbeatAt, 20500);
  assert.equal(h2.supervisor.status().adopted, 1);
});

test('supervisor recovers persisted jobs immediately after a plugin reload', async () => {
  let calls = 0;
  // watchOwner supervisor is persisted in jobs.json; no foreground waiter exists after reload.
  const h = harness([fixtureJob({ watchOwner: 'supervisor', heartbeatAt: 20000 })], async () => {
    calls += 1;
    return { status: 'running', progress: 0.7 };
  }, { clock: 19999 + SUPERVISOR_DEFAULTS.adoptAfterMs });
  await h.supervisor.tick();
  await h.supervisor.drain();
  assert.equal(calls, 1);
});

test('backend task missing (404) is finalized as failed backend_task_lost', async () => {
  const h = harness([fixtureJob()], async () => {
    const error = new Error('视频任务不存在：task_test');
    error.status = 404;
    throw error;
  });
  await h.supervisor.tick();
  await h.supervisor.drain();
  assert.equal(h.job().state, 'failed');
  assert.match(h.job().error, /^backend_task_lost/);
  assert.equal(h.job().heartbeatAt, 0);
  assert.equal(h.job().watchdogPending, false);
  assert.equal(isJobLive(h.job(), 21000), true, 'failed result must still be delivered to the canvas');
  assert.equal(h.supervisor.status().lost, 1);
  assert.equal(h.supervisor.status().failed, 1);
});

test('consecutive unreachable errors finalize the job instead of leaving it running', async () => {
  let calls = 0;
  const h = harness([fixtureJob()], async () => {
    calls += 1;
    throw new Error('connect ECONNREFUSED');
  }, { maxConsecutiveErrors: 3 });
  await h.supervisor.tick();
  await h.supervisor.drain();
  await h.supervisor.tick();
  await h.supervisor.drain();
  assert.equal(h.job().state, 'running');
  assert.equal(calls, 2);
  await h.supervisor.tick();
  await h.supervisor.drain();
  assert.equal(calls, 3);
  assert.equal(h.job().state, 'failed');
  assert.match(h.job().error, /^watchdog_unreachable/);
  assert.equal(h.supervisor.status().failed, 1);
});

test('a backend task exceeding the maximum wait is finalized as task_timeout', async () => {
  const h = harness([fixtureJob({ createdAt: new Date(1000).toISOString() })], async (job, ctx, patch) => {
    patch({ heartbeatAt: 20000 });
    return { status: 'running', progress: 0.9 };
  }, { taskTimeoutMs: 10000, clock: 20000 });
  await h.supervisor.tick();
  await h.supervisor.drain();
  assert.equal(h.job().state, 'failed');
  assert.match(h.job().error, /^task_timeout/);
  assert.equal(h.supervisor.status().timeouts, 1);
  assert.equal(h.supervisor.status().failed, 1);
});

test('a backend cancellation is written back as cancelled', async () => {
  const h = harness([fixtureJob({ watchOwner: 'pending', watchdogPending: true })], async (job, ctx, patch) => {
    patch({ state: 'cancelled', error: '视频生成已取消', heartbeatAt: 0, watchdogPending: false });
    return { status: 'cancelled', error: '任务已取消' };
  });
  await h.supervisor.tick();
  await h.supervisor.drain();
  assert.equal(h.job().state, 'cancelled');
  assert.equal(h.supervisor.status().cancelled, 1);
  assert.equal(h.supervisor.status().failed, 0);
});

test('supervisor bounds concurrent backend polls', async () => {
  const jobs = Array.from({ length: 5 }, (_, index) => fixtureJob({
    id: `caj_${index}`, taskId: `task_${index}`, watchOwner: 'supervisor', updatedAt: new Date(1000000 + index).toISOString(),
  }));
  let active = 0;
  let maxActive = 0;
  let started = 0;
  const releases = [];
  let jobsState = jobs;
  const supervisor = createVideoSupervisor({
    loadJobs: () => jobsState.map((job) => ({ ...job })),
    saveJobs: (next) => { jobsState = next; },
    pollTask: async (job) => {
      started += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => releases.push(() => {
        jobsState = jobsState.map((item) => item.id === job.id
          ? { ...item, state: 'succeeded', progress: 1, heartbeatAt: 0 }
          : item);
        resolve();
      }));
      active -= 1;
      return { status: 'completed', progress: 1 };
    },
    tickMs: 1000000,
    now: () => 20000,
    maxConcurrentPolls: 2,
  });
  await supervisor.tick();
  assert.equal(started, 2);
  assert.equal(supervisor.status().running, 2);
  await supervisor.tick(); // second tick while two polls are in flight must not exceed the cap
  assert.equal(started, 2);
  while (releases.length) {
    releases.shift()();
    await sleep(0);
  }
  await supervisor.drain();
  assert.equal(maxActive, 2);
  assert.equal(supervisor.status().running, 0);
  // Remaining jobs are picked up by the next tick.
  for (let round = 0; round < 3; round += 1) {
    await supervisor.tick();
    while (releases.length) {
      releases.shift()();
      await sleep(0);
    }
    await supervisor.drain();
  }
  assert.equal(started, 5);
  assert.equal(maxActive, 2);
});
