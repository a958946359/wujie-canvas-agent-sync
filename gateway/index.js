import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createLimiter, createVideoSupervisor, isJobLive } from "./video-supervisor.js?rev=2.5.1";
import { createWujieToolRunner } from "./tool-runtime.js?rev=2.5.1";
import { installAssistantGateway } from "./assistant.js";

export const inject = ["gateway"];

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, "..", "..", "..", "canvas-agent-data");
const MEDIA_DIR = path.join(DATA_DIR, "media");
const JOBS_FILE = path.join(DATA_DIR, "jobs.json");
const LEASE_MS = 9000;
const DELIVERED_KEEP_MS = 2 * 60 * 60 * 1000;
const MAX_MEDIA_BYTES = 512 * 1024 * 1024;
const KINDS = new Set(["image", "edit", "video"]);
const STATES = new Set(["queued", "running", "succeeded", "failed", "cancelled"]);
const TERMINAL_STATES = new Set(["succeeded", "failed", "cancelled"]);
// Heavy generation tools are serialized through a small FIFO so a burst of
// tool calls cannot flood the single-GPU gateway. Status/cancel/list calls are
// not limited.
const HEAVY_TOOL_NAMES = new Set([
    "wujie_generate_image", "wujie_edit_image", "wujie_generate_video",
    "wujie_image_upscale", "wujie_four_view", "wujie_video_interpolate", "wujie_video_upscale",
]);
const HEAVY_TOOL_CONCURRENCY = 2;
// Shared rules for any external agent discovering tools through GET /tools.
// Kept identical in substance to the DSH host-side wujie-canvas-tools guidance
// and documented in docs/AGENT_TOOLS.md.
const AGENT_GUIDANCE = [
    "Wujie Canvas tools (wujie_*) run through the gateway and its canvas-agent plugin.",
    "- For model-based generation, call wujie_list_models then wujie_model_schema and pass only schema-defined params. Local input files must be absolute paths. Image generation/editing and video generation accept a top-level `loras` stack or `params.loras` (up to 10 {name, strength} entries from wujie_list_loras where supported).",
    "- waitSeconds controls only how long this call waits. Async video jobs that return queued/running or outlive the wait are owned by the gateway watchdog: it keeps polling, writes progress and final media back to the canvas, and finishes without another tool call. wujie_video_status is optional inspection; wujie_video_cancel cancels by task id and the watchdog records the terminal state.",
    "- Successful results include local output paths and are also published to the canvas as agent nodes. Failed/cancelled jobs are explicit errors, never success; retry by submitting a new task with a new id.",
    "- Local processing tools depend on the machine running canvas-agent: wujie_image_transform and wujie_video_frame need both ffmpeg and ffprobe; wujie_video_reference_prepare needs ffmpeg only. Missing binaries fail only those local tools with a clear error; gateway/ComfyUI tools are unaffected.",
    "- Video modes depend on the model: video-h3-ref2va-novdn needs mode \"reference\" with reference media or mode \"text\" for text-only. Missing references/modes or insufficient VRAM surface as errors. Video upscale accepts only workflows the gateway actually registers as upscale: default video-seedvr2-upscale, or video-relayvsr-2x when available; other IDs are rejected with not_upscale_workflow. RIFE interpolation may report numeric progress without step counts.",
].join("\n");
const TOOL_OUTPUT_DIR = path.resolve(__dirname, "..", "..", "..", "canvas-agent-data", "tool-outputs");
const TOOL_WORKBENCH_ROOT = path.resolve(__dirname, "..", "..", "..", "..", "..");

function ensureDirs() {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.mkdirSync(MEDIA_DIR, { recursive: true });
}

function loadJobs() {
    ensureDirs();
    try {
        const parsed = JSON.parse(fs.readFileSync(JOBS_FILE, "utf8"));
        const list = Array.isArray(parsed?.jobs) ? parsed.jobs : Array.isArray(parsed) ? parsed : [];
        return list.filter((job) => job && typeof job === "object" && typeof job.id === "string");
    } catch (error) {
        return [];
    }
}

function saveJobs(jobs) {
    ensureDirs();
    const now = Date.now();
    const kept = [];
    for (const job of jobs) {
        if (job.delivered && job.deliveredAt && now - job.deliveredAt > DELIVERED_KEEP_MS) {
            for (const media of Array.isArray(job.media) ? job.media : []) {
                try {
                    fs.rmSync(mediaPath(job.id, media.index), { force: true });
                } catch (error) {
                    /* ignore */
                }
            }
            continue;
        }
        kept.push(job);
    }
    const tmp = `${JOBS_FILE}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify({ jobs: kept }), "utf8");
    fs.renameSync(tmp, JOBS_FILE);
    return kept;
}

function mediaPath(jobId, index) {
    return path.join(MEDIA_DIR, `${jobId}-${Number(index)}.bin`);
}

function publicJob(job) {
    return {
        id: job.id,
        kind: job.kind,
        title: job.title || "",
        prompt: job.prompt || "",
        model: job.model || "",
        mode: job.mode || "",
        params: job.params && typeof job.params === "object" ? job.params : {},
        sourceNodeIds: Array.isArray(job.sourceNodeIds) ? job.sourceNodeIds : [],
        expectedCount: Number(job.expectedCount) || 0,
        state: job.state || "queued",
        progress: Number(job.progress) || 0,
        phase: job.phase || null,
        step: job.step === undefined || job.step === null ? null : Number(job.step),
        totalSteps: job.totalSteps === undefined || job.totalSteps === null ? null : Number(job.totalSteps),
        previewUrl: typeof job.previewUrl === "string" ? job.previewUrl : null,
        previewMime: typeof job.previewMime === "string" ? job.previewMime : null,
        previewStep: job.previewStep === undefined || job.previewStep === null ? null : Number(job.previewStep),
        previewTotal: job.previewTotal === undefined || job.previewTotal === null ? null : Number(job.previewTotal),
        error: job.error || null,
        taskId: job.taskId || null,
        media: (Array.isArray(job.media) ? job.media : []).slice().sort((a, b) => Number(a.index) - Number(b.index)),
        createdAt: job.createdAt || null,
        updatedAt: job.updatedAt || null,
        delivered: Boolean(job.delivered),
        lease: job.lease || null,
        heartbeatAt: job.heartbeatAt === undefined ? null : Number(job.heartbeatAt),
        watchOwner: job.watchOwner || null,
        watchdogPending: job.watchdogPending === true,
    };
}

function findJob(jobs, id) {
    return jobs.find((job) => job.id === String(id || ""));
}

function readRawBody(req, maxBytes) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;
        req.on("data", (chunk) => {
            total += chunk.length;
            if (total > maxBytes) {
                reject(new Error("media_too_large"));
                try {
                    req.destroy();
                } catch (error) {
                    /* ignore */
                }
                return;
            }
            chunks.push(chunk);
        });
        req.on("end", () => resolve(Buffer.concat(chunks)));
        req.on("error", (error) => reject(error));
    });
}

export function apply(ctx) {
    ensureDirs();
    const router = ctx.gateway.createRouter();
    // Static ESM import only: marketplace security scanning rejects computed
    // dynamic imports. Tool runtime code is reloaded when the gateway process
    // reloads; the plugin entry itself is still reloadable by the host.
    const loadToolRunner = () => createWujieToolRunner;
    const heavyToolLimiter = createLimiter(HEAVY_TOOL_CONCURRENCY);
    // The supervisor polls through the plugin's own public tool runner. It
    // needs the gateway's listening origin; capture it from any plugin request
    // (canvas sync clients already poll /active regularly) and from the host
    // config when available.
    const configuredPort = Number(ctx.gateway?.config?.port || ctx.gateway?.port || 0);
    let supervisorBase = configuredPort > 0 ? `http://127.0.0.1:${configuredPort}` : "";
    const rememberGatewayBase = (req) => {
        const port = Number(req?.socket?.localPort || 0);
        if (port > 0) supervisorBase = `http://127.0.0.1:${port}`;
    };
    router.use((req, _res, next) => {
        rememberGatewayBase(req);
        next();
    });
    let supervisorRunner = null;
    let supervisorRunnerBase = "";
    const getSupervisorRunner = async () => {
        if (!supervisorBase) return null;
        if (!supervisorRunner || supervisorRunnerBase !== supervisorBase) {
            const createRunner = await loadToolRunner();
            supervisorRunner = createRunner({
                gateway: supervisorBase,
                workbenchRoot: TOOL_WORKBENCH_ROOT,
                outputDir: TOOL_OUTPUT_DIR,
                pollIntervalMs: 2500,
            });
            supervisorRunnerBase = supervisorBase;
        }
        return supervisorRunner;
    };
    const logSupervisor = (line) => {
        try {
            ctx.gateway?.logger?.info?.(String(line));
        } catch (error) {
            /* logging is best effort */
        }
    };
    const videoSupervisor = createVideoSupervisor({
        loadJobs,
        saveJobs,
        log: logSupervisor,
        pollTask: async (job) => {
            const runner = await getSupervisorRunner();
            if (!runner) {
                const error = new Error("supervisor_gateway_not_ready");
                error.code = "SUPERVISOR_NOT_READY";
                throw error;
            }
            return await runner.execute("wujie_video_status", { id: job.taskId, waitSeconds: 0, _supervisor: true });
        },
    });
    ctx.effect(() => {
        videoSupervisor.start();
        logSupervisor("[canvas-agent] video supervisor started");
        return () => {
            videoSupervisor.stop();
        };
    });

    router.post("/api/plugins/canvas-agent/jobs", (req, res) => {
        try {
            const body = req.body && typeof req.body === "object" ? req.body : {};
            const kind = String(body.kind || "image");
            if (!KINDS.has(kind)) return res.status(400).json({ ok: false, error: "invalid_kind" });
            const now = new Date().toISOString();
            const job = {
                id: `caj_${crypto.randomBytes(8).toString("hex")}`,
                kind,
                title: typeof body.title === "string" ? body.title.slice(0, 120) : "",
                prompt: typeof body.prompt === "string" ? body.prompt.slice(0, 40000) : "",
                model: typeof body.model === "string" ? body.model.slice(0, 200) : "",
                mode: typeof body.mode === "string" ? body.mode.slice(0, 100) : "",
                params: body.params && typeof body.params === "object" && !Array.isArray(body.params) ? body.params : {},
                sourceNodeIds: Array.isArray(body.sourceNodeIds)
                    ? body.sourceNodeIds.map((id) => String(id || "").trim()).filter(Boolean).slice(0, 16)
                    : [],
                originWorkerId: typeof body.originWorkerId === "string" ? body.originWorkerId.trim().slice(0, 120) : "",
                originSeenAt: Date.now(),
                expectedCount: Math.max(0, Math.min(30, Number(body.expectedCount) || 0)),
                state: "queued",
                progress: 0,
                phase: null,
                step: null,
                totalSteps: null,
                previewUrl: null,
                previewMime: null,
                previewStep: null,
                previewTotal: null,
                error: null,
                taskId: null,
                media: [],
                lease: null,
                delivered: false,
                createdAt: now,
                updatedAt: now,
            };
            const jobs = loadJobs();
            jobs.push(job);
            saveJobs(jobs);
            ctx.gateway?.logger?.info?.(`[canvas-agent] job ${job.id} queued (${kind})`);
            return res.status(201).json({ ok: true, job: publicJob(job) });
        } catch (error) {
            return res.status(500).json({ ok: false, error: error?.message || String(error) });
        }
    });

    router.get("/api/plugins/canvas-agent/jobs/:id", (req, res) => {
        const job = findJob(loadJobs(), req.params.id);
        if (!job) return res.status(404).json({ ok: false, error: "job_not_found" });
        return res.json({ ok: true, job: publicJob(job) });
    });

    router.get("/api/plugins/canvas-agent/active", (req, res) => {
        try {
            const jobs = loadJobs();
            const now = Date.now();
            const active = jobs.filter((job) => isJobLive(job, now));
            return res.json({
                ok: true,
                active: active.length,
                jobs: active.map((job) => ({
                    id: job.id,
                    kind: job.kind,
                    state: job.state,
                    delivered: job.delivered === true,
                    progress: job.progress,
                    watchOwner: job.watchOwner || null,
                    watchdogPending: job.watchdogPending === true,
                    heartbeatAt: job.heartbeatAt === undefined ? null : Number(job.heartbeatAt),
                })),
                supervisor: videoSupervisor.status(),
            });
        } catch (error) {
            return res.status(500).json({ ok: false, error: error?.message || String(error) });
        }
    });

    router.get("/api/plugins/canvas-agent/jobs/by-task/:taskId", (req, res) => {
        const taskId = String(req.params.taskId || "");
        const job = loadJobs().find((item) => item.taskId && item.taskId === taskId);
        if (!job) return res.status(404).json({ ok: false, error: "job_not_found" });
        return res.json({ ok: true, job: publicJob(job) });
    });

    router.post("/api/plugins/canvas-agent/jobs/:id/update", (req, res) => {
        try {
            const jobs = loadJobs();
            const job = findJob(jobs, req.params.id);
            if (!job) return res.status(404).json({ ok: false, error: "job_not_found" });
            const body = req.body && typeof req.body === "object" ? req.body : {};
            if (body.state !== undefined) {
                if (!STATES.has(body.state)) return res.status(400).json({ ok: false, error: "invalid_state" });
                job.state = body.state;
            }
            if (body.progress !== undefined) {
                const value = Number(body.progress);
                if (Number.isFinite(value)) job.progress = Math.max(0, Math.min(1, value));
            }
            if (body.phase !== undefined) job.phase = body.phase === null ? null : String(body.phase).slice(0, 80);
            if (body.step !== undefined) {
                const value = Number(body.step);
                job.step = Number.isFinite(value) ? Math.max(0, Math.round(value)) : null;
            }
            if (body.totalSteps !== undefined) {
                const value = Number(body.totalSteps);
                job.totalSteps = Number.isFinite(value) ? Math.max(0, Math.round(value)) : null;
            }
            const terminal = TERMINAL_STATES.has(job.state);
            if (!terminal) {
                if (body.previewUrl !== undefined) {
                    const raw = body.previewUrl === null ? "" : String(body.previewUrl || "").trim();
                    job.previewUrl = /^(?:https?:\/\/|\/(?!\/)|data:image\/|blob:)/i.test(raw) && raw.length <= 1000 ? raw : null;
                }
                if (body.previewMime !== undefined) {
                    const raw = body.previewMime === null ? "" : String(body.previewMime || "").trim();
                    job.previewMime = raw && raw.length <= 100 ? raw : null;
                }
                if (body.previewStep !== undefined) {
                    const value = Number(body.previewStep);
                    job.previewStep = Number.isFinite(value) ? Math.max(0, Math.round(value)) : null;
                }
                if (body.previewTotal !== undefined) {
                    const value = Number(body.previewTotal);
                    job.previewTotal = Number.isFinite(value) ? Math.max(0, Math.round(value)) : null;
                }
            }
            if (body.error !== undefined) job.error = body.error === null ? null : String(body.error).slice(0, 2000);
            if (body.taskId !== undefined) job.taskId = body.taskId === null ? null : String(body.taskId).slice(0, 200);
            if (body.title !== undefined && typeof body.title === "string") job.title = body.title.slice(0, 120);
            if (body.resultFiles !== undefined && Array.isArray(body.resultFiles)) {
                job.resultFiles = body.resultFiles.map((value) => String(value || "")).filter(Boolean).slice(0, 30);
            }
            if (body.heartbeatAt !== undefined) {
                const value = Number(body.heartbeatAt);
                if (Number.isFinite(value)) job.heartbeatAt = Math.max(0, Math.round(value));
            }
            if (body.watchOwner !== undefined) {
                const value = body.watchOwner === null ? "" : String(body.watchOwner || "").trim().slice(0, 40);
                job.watchOwner = value || null;
            }
            if (body.watchdogPending !== undefined) job.watchdogPending = body.watchdogPending === true;
            if (TERMINAL_STATES.has(job.state)) {
                job.watchdogPending = false;
                job.heartbeatAt = 0;
                job.watchOwner = null;
                job.previewUrl = null;
                job.previewMime = null;
                job.previewStep = null;
                job.previewTotal = null;
            }
            job.updatedAt = new Date().toISOString();
            saveJobs(jobs);
            return res.json({ ok: true, job: publicJob(job) });
        } catch (error) {
            return res.status(500).json({ ok: false, error: error?.message || String(error) });
        }
    });

    router.put("/api/plugins/canvas-agent/jobs/:id/media/:index", async (req, res) => {
        try {
            const jobs = loadJobs();
            const job = findJob(jobs, req.params.id);
            if (!job) return res.status(404).json({ ok: false, error: "job_not_found" });
            const index = Number(req.params.index);
            if (!Number.isInteger(index) || index < 0 || index > 30) return res.status(400).json({ ok: false, error: "invalid_index" });
            let buffer;
            try {
                buffer = await readRawBody(req, MAX_MEDIA_BYTES);
            } catch (error) {
                return res.status(413).json({ ok: false, error: "media_too_large" });
            }
            if (!buffer.length) return res.status(400).json({ ok: false, error: "empty_media" });
            ensureDirs();
            fs.writeFileSync(mediaPath(job.id, index), buffer);
            const mimeType = String(req.headers["x-media-mime"] || "application/octet-stream").slice(0, 120);
            let fileName = "media.bin";
            try {
                fileName = decodeURIComponent(String(req.headers["x-media-name"] || "media.bin")).slice(0, 200) || "media.bin";
            } catch (error) {
                /* keep default */
            }
            const media = Array.isArray(job.media) ? job.media.filter((item) => Number(item.index) !== index) : [];
            media.push({ index, mimeType, fileName, bytes: buffer.length });
            media.sort((a, b) => a.index - b.index);
            job.media = media;
            job.updatedAt = new Date().toISOString();
            saveJobs(jobs);
            return res.json({ ok: true, media: { index, mimeType, fileName, bytes: buffer.length } });
        } catch (error) {
            return res.status(500).json({ ok: false, error: error?.message || String(error) });
        }
    });

    router.get("/api/plugins/canvas-agent/jobs/:id/media/:index", (req, res) => {
        const job = findJob(loadJobs(), req.params.id);
        if (!job) return res.status(404).json({ ok: false, error: "job_not_found" });
        const index = Number(req.params.index);
        const media = (Array.isArray(job.media) ? job.media : []).find((item) => Number(item.index) === index);
        if (!media) return res.status(404).json({ ok: false, error: "media_not_found" });
        const file = mediaPath(job.id, index);
        let stat;
        try {
            stat = fs.statSync(file);
        } catch (error) {
            return res.status(404).json({ ok: false, error: "media_file_missing" });
        }
        res.status(200);
        res.setHeader("Content-Type", media.mimeType || "application/octet-stream");
        res.setHeader("Content-Length", String(stat.size));
        res.setHeader("Cache-Control", "no-store");
        fs.createReadStream(file).pipe(res);
    });

    const ORIGIN_HOLD_MS = 20000;
    router.post("/api/plugins/canvas-agent/poll", (req, res) => {
        try {
            const body = req.body && typeof req.body === "object" ? req.body : {};
            const workerId = String(body.workerId || "").slice(0, 120);
            if (!workerId) return res.status(400).json({ ok: false, error: "missing_worker" });
            const jobs = loadJobs();
            const now = Date.now();
            const result = [];
            let touched = false;
            for (const job of jobs) {
                if (job.delivered) continue;
                const preferred = String(job.originWorkerId || "");
                if (preferred && preferred !== workerId) {
                    const seen = Number(job.originSeenAt) || 0;
                    if (now - seen <= ORIGIN_HOLD_MS) continue;
                    job.originWorkerId = workerId;
                    job.originSeenAt = now;
                    touched = true;
                } else if (preferred === workerId) {
                    job.originSeenAt = now;
                    touched = true;
                }
                const lease = job.lease;
                if (lease && lease.workerId !== workerId && now - (Number(lease.at) || 0) > LEASE_MS) {
                    job.lease = null;
                    touched = true;
                }
                if (!job.lease || job.lease.workerId === workerId) {
                    job.lease = { workerId, at: now };
                    touched = true;
                    result.push(publicJob(job));
                }
            }
            if (touched) saveJobs(jobs);
            return res.json({ ok: true, jobs: result });
        } catch (error) {
            return res.status(500).json({ ok: false, error: error?.message || String(error) });
        }
    });

    router.post("/api/plugins/canvas-agent/jobs/:id/ack", (req, res) => {
        try {
            const jobs = loadJobs();
            const job = findJob(jobs, req.params.id);
            if (!job) return res.json({ ok: true, alreadyGone: true });
            const body = req.body && typeof req.body === "object" ? req.body : {};
            const workerId = String(body.workerId || "").slice(0, 120);
            if (job.lease && workerId && job.lease.workerId !== workerId) {
                return res.status(409).json({ ok: false, error: "leased_by_other_worker" });
            }
            job.delivered = true;
            job.deliveredAt = Date.now();
            job.lease = null;
            job.updatedAt = new Date().toISOString();
            saveJobs(jobs);
            return res.json({ ok: true });
        } catch (error) {
            return res.status(500).json({ ok: false, error: error?.message || String(error) });
        }
    });

    router.post("/api/plugins/canvas-agent/find-nodes-by-files", (req, res) => {
        try {
            const body = req.body && typeof req.body === "object" ? req.body : {};
            const paths = Array.isArray(body.paths) ? body.paths : [];
            const jobs = loadJobs();
            const results = paths.map((rawPath) => {
                const pathText = String(rawPath || "");
                const target = pathText.toLowerCase();
                for (const job of jobs) {
                    const files = Array.isArray(job.resultFiles) ? job.resultFiles : [];
                    const index = files.findIndex((file) => String(file || "").toLowerCase() === target);
                    if (index >= 0) {
                        return {
                            path: pathText,
                            jobId: job.id,
                            nodeId: index === 0 ? "agent-" + job.id : "agent-" + job.id + "-" + index,
                            title: job.title || "",
                        };
                    }
                }
                return { path: pathText, jobId: null, nodeId: null };
            });
            return res.json({ ok: true, results });
        } catch (error) {
            return res.status(500).json({ ok: false, error: error?.message || String(error) });
        }
    });

    function toolRunnerConfig(req, body) {
        const incoming = body && body.settings && typeof body.settings === "object" && !Array.isArray(body.settings) ? body.settings : {};
        const pickString = (value, fallback) => typeof value === "string" && value.trim() ? value.trim() : fallback;
        const pickPositive = (value, fallback) => {
            const number = Number(value);
            return Number.isFinite(number) && number > 0 ? number : fallback;
        };
        const port = Number(req.socket && req.socket.localPort) || 8190;
        return {
            gateway: `http://127.0.0.1:${port}`,
            workbenchRoot: pickString(incoming.workbenchRoot, TOOL_WORKBENCH_ROOT),
            outputDir: pickString(incoming.outputDir, TOOL_OUTPUT_DIR),
            clientId: String(req.headers["x-canvas-client-id"] || "").trim(),
            requestTimeoutMs: pickPositive(incoming.requestTimeoutMs, 15 * 60 * 1000),
            downloadTimeoutMs: pickPositive(incoming.downloadTimeoutMs, 10 * 60 * 1000),
            pollIntervalMs: Math.max(500, pickPositive(incoming.pollIntervalMs, 2500)),
        };
    }

    router.get("/api/plugins/canvas-agent/tools", async (req, res) => {
        try {
            const runner = (await loadToolRunner())(toolRunnerConfig(req, {}));
            return res.json({
                ok: true,
                plugin: "canvas-agent",
                schemaVersion: 1,
                documentation: "docs/AGENT_TOOLS.md (repository), AGENT_TOOLS.md (ModelScope dataset)",
                guidance: AGENT_GUIDANCE,
                tools: runner.list(),
            });
        } catch (error) {
            return res.status(500).json({ ok: false, error: error?.message || String(error) });
        }
    });

    router.post("/api/plugins/canvas-agent/tools/execute", async (req, res) => {
        const body = req.body && typeof req.body === "object" ? req.body : {};
        const toolName = typeof body.tool === "string" ? body.tool.trim() : "";
        const args = body.args && typeof body.args === "object" && !Array.isArray(body.args) ? body.args : {};
        const sourceNodeIds = Array.isArray(body.sourceNodeIds)
            ? Array.from(new Set(body.sourceNodeIds.map((id) => String(id || "").trim()).filter(Boolean))).slice(0, 16)
            : [];
        const originWorkerId = String(req.headers["x-canvas-agent-worker-id"] || body.workerId || "").trim().slice(0, 120);
        if (!toolName) return res.status(400).json({ ok: false, error: "缺少工具名 tool", code: "MISSING_TOOL" });
        const controller = new AbortController();
        const abortOnDisconnect = () => {
            if (!res.writableEnded) controller.abort();
        };
        res.on("close", abortOnDisconnect);
        req.on("aborted", abortOnDisconnect);
        let releaseHeavy = null;
        try {
            const runner = (await loadToolRunner())(toolRunnerConfig(req, body));
            if (!runner.names.includes(toolName)) {
                return res.status(400).json({ ok: false, error: "未知的画布工具：" + toolName, code: "UNKNOWN_TOOL" });
            }
            if (HEAVY_TOOL_NAMES.has(toolName)) releaseHeavy = await heavyToolLimiter.acquire(controller.signal);
            const result = await runner.execute(toolName, args, controller.signal, { sourceNodeIds, workerId: originWorkerId });
            if (!res.headersSent) return res.json({ ok: true, tool: toolName, result });
        } catch (error) {
            if (controller.signal.aborted) {
                if (!res.headersSent) return res.status(499).json({ ok: false, error: "任务已取消", code: "ABORTED" });
                return undefined;
            }
            const status = Number.isInteger(error?.status) && error.status >= 400 && error.status < 600 ? error.status : 500;
            if (!res.headersSent) return res.status(status).json({ ok: false, error: error?.message || String(error), code: error?.code || undefined });
            return undefined;
        } finally {
            if (releaseHeavy) releaseHeavy();
            res.removeListener("close", abortOnDisconnect);
            req.removeListener("aborted", abortOnDisconnect);
        }
    });

    installAssistantGateway(ctx, router, { dataDir: DATA_DIR, logger: ctx.gateway?.logger });
    ctx.effect(() => ctx.gateway.routes.mount("canvas-agent", router));
    installCanvasSyncGateway(ctx, router);
}

// === merged from canvas-sync: shared gateway snapshot + blob library ===
function installCanvasSyncGateway(pluginCtx, sharedRouter) {
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    const DATA_DIR = path.resolve(__dirname, "..", "..", "..", "canvas-agent-sync-data");
    const BLOBS_DIR = path.join(DATA_DIR, "blobs");
    const BACKUPS_DIR = path.join(DATA_DIR, "backups");
    const SNAPSHOT_FILE = path.join(DATA_DIR, "snapshot.json");
    const STORES = ["image_files", "media_files"];
    const SHA_RE = /^[a-f0-9]{64}$/;
    const MAX_CANVAS_STORE_CHARS = 40 * 1024 * 1024;
    const MAX_BLOB_BYTES = 1024 * 1024 * 1024;
    const MAX_BACKUPS = 25;

    function ensureDirs() {
        fs.mkdirSync(DATA_DIR, { recursive: true });
        fs.mkdirSync(BLOBS_DIR, { recursive: true });
        fs.mkdirSync(BACKUPS_DIR, { recursive: true });
    }

    function emptySnapshot() {
        return {
            rev: 0,
            updatedAt: null,
            canvasStore: null,
            assets: { image_files: [], media_files: [] },
        };
    }

    function loadSnapshot() {
        ensureDirs();
        try {
            const parsed = JSON.parse(fs.readFileSync(SNAPSHOT_FILE, "utf8"));
            if (!parsed || typeof parsed !== "object") return emptySnapshot();
            const assets = parsed.assets && typeof parsed.assets === "object" ? parsed.assets : {};
            return {
                rev: Number.isFinite(Number(parsed.rev)) ? Number(parsed.rev) : 0,
                updatedAt: parsed.updatedAt || null,
                canvasStore: typeof parsed.canvasStore === "string" ? parsed.canvasStore : null,
                assets: {
                    image_files: Array.isArray(assets.image_files) ? assets.image_files : [],
                    media_files: Array.isArray(assets.media_files) ? assets.media_files : [],
                },
            };
        } catch (error) {
            return emptySnapshot();
        }
    }

    function pruneBackups() {
        try {
            const files = fs.readdirSync(BACKUPS_DIR).filter((name) => name.endsWith(".json")).sort();
            while (files.length > MAX_BACKUPS) {
                const old = files.shift();
                fs.rmSync(path.join(BACKUPS_DIR, old), { force: true });
            }
        } catch (error) {
            /* ignore */
        }
    }

    function saveSnapshot(next) {
        ensureDirs();
        if (fs.existsSync(SNAPSHOT_FILE)) {
            const old = loadSnapshot();
            const stamp = new Date().toISOString().replace(/[:.]/g, "-");
            const backup = path.join(BACKUPS_DIR, `snapshot-rev-${String(old.rev).padStart(4, "0")}-${stamp}.json`);
            try {
                fs.copyFileSync(SNAPSHOT_FILE, backup);
                pruneBackups();
            } catch (error) {
                /* ignore backup failure */
            }
        }
        const tmp = `${SNAPSHOT_FILE}.tmp-${process.pid}-${Date.now()}`;
        fs.writeFileSync(tmp, JSON.stringify(next), "utf8");
        fs.renameSync(tmp, SNAPSHOT_FILE);
    }

    function listBlobHashes() {
        ensureDirs();
        try {
            return fs.readdirSync(BLOBS_DIR).filter((name) => SHA_RE.test(name));
        } catch (error) {
            return [];
        }
    }

    function blobPath(sha) {
        return path.join(BLOBS_DIR, sha);
    }

    function normalizeAssets(input) {
        const normalized = { image_files: [], media_files: [] };
        const missing = [];
        const source = input && typeof input === "object" ? input : {};
        for (const store of STORES) {
            const list = Array.isArray(source[store]) ? source[store] : [];
            for (const raw of list) {
                if (!raw || typeof raw !== "object") continue;
                const key = String(raw.k || "");
                if (!key) continue;
                const t = raw.t === "f" || raw.t === "b" || raw.t === "j" ? raw.t : "j";
                if (t === "j") {
                    normalized[store].push({ k: key, t: "j", v: raw.v === undefined ? null : raw.v });
                    continue;
                }
                const hash = String(raw.h || "").toLowerCase();
                if (!SHA_RE.test(hash)) continue;
                if (!fs.existsSync(blobPath(hash))) {
                    missing.push(hash);
                    continue;
                }
                const entry = {
                    k: key,
                    t,
                    h: hash,
                    s: Math.max(0, Number(raw.s) || 0),
                    m: typeof raw.m === "string" ? raw.m : "application/octet-stream",
                    n: typeof raw.n === "string" ? raw.n : "",
                    l: Number.isFinite(Number(raw.l)) ? Number(raw.l) : 0,
                };
                normalized[store].push(entry);
            }
        }
        return { normalized, missing };
    }

    function readRawBody(req, maxBytes) {
        return new Promise((resolve, reject) => {
            const chunks = [];
            let total = 0;
            req.on("data", (chunk) => {
                total += chunk.length;
                if (total > maxBytes) {
                    reject(new Error("blob too large"));
                    try {
                        req.destroy();
                    } catch (error) {
                        /* ignore */
                    }
                    return;
                }
                chunks.push(chunk);
            });
            req.on("end", () => resolve(Buffer.concat(chunks)));
            req.on("error", (error) => reject(error));
        });
    }

    function mountSyncRouter(ctx, routerArg) {
        ensureDirs();
        const router = routerArg || ctx.gateway.createRouter();

        router.get("/api/plugins/canvas-sync/state", (req, res) => {
            const snap = loadSnapshot();
            const sinceRaw = req.query && req.query.since;
            const since = Number(sinceRaw);
            const base = {
                ok: true,
                rev: snap.rev,
                updatedAt: snap.updatedAt,
                blobs: listBlobHashes(),
                serverTime: new Date().toISOString(),
            };
            if (Number.isFinite(since) && since === snap.rev) {
                return res.json({ ...base, unchanged: true });
            }
            return res.json({
                ...base,
                unchanged: false,
                canvasStore: snap.canvasStore,
                assets: snap.assets,
            });
        });

        router.put("/api/plugins/canvas-sync/blob/:sha", async (req, res) => {
            const sha = String(req.params.sha || "").toLowerCase();
            if (!SHA_RE.test(sha)) {
                return res.status(400).json({ ok: false, error: "invalid_sha" });
            }
            ensureDirs();
            const dest = blobPath(sha);
            if (fs.existsSync(dest)) {
                return res.json({ ok: true, existed: true, sha });
            }
            let buffer;
            try {
                buffer = await readRawBody(req, MAX_BLOB_BYTES);
            } catch (error) {
                return res.status(413).json({ ok: false, error: "blob_too_large" });
            }
            const actual = crypto.createHash("sha256").update(buffer).digest("hex");
            if (actual !== sha) {
                return res.status(400).json({ ok: false, error: "sha_mismatch", actual });
            }
            const tmp = `${dest}.tmp-${process.pid}-${Date.now()}`;
            fs.writeFileSync(tmp, buffer);
            fs.renameSync(tmp, dest);
            return res.json({ ok: true, existed: false, sha, size: buffer.length });
        });

        router.get("/api/plugins/canvas-sync/blob/:sha", (req, res) => {
            const sha = String(req.params.sha || "").toLowerCase();
            if (!SHA_RE.test(sha)) {
                return res.status(400).json({ ok: false, error: "invalid_sha" });
            }
            const file = blobPath(sha);
            let stat;
            try {
                stat = fs.statSync(file);
            } catch (error) {
                return res.status(404).json({ ok: false, error: "blob_not_found" });
            }
            res.status(200);
            res.setHeader("Content-Type", "application/octet-stream");
            res.setHeader("Content-Length", String(stat.size));
            res.setHeader("Cache-Control", "no-store");
            fs.createReadStream(file).pipe(res);
        });

        router.post("/api/plugins/canvas-sync/push", (req, res) => {
            try {
                const body = req.body && typeof req.body === "object" ? req.body : {};
                const baseRev = Number(body.baseRev);
                const canvasStore = body.canvasStore;
                if (!Number.isFinite(baseRev)) {
                    return res.status(400).json({ ok: false, error: "missing_base_rev" });
                }
                if (typeof canvasStore !== "string" || !canvasStore.length) {
                    return res.status(400).json({ ok: false, error: "missing_canvas_store" });
                }
                if (canvasStore.length > MAX_CANVAS_STORE_CHARS) {
                    return res.status(413).json({ ok: false, error: "canvas_store_too_large" });
                }
                const current = loadSnapshot();
                if (baseRev !== current.rev) {
                    return res.status(409).json({
                        ok: false,
                        error: "revision_conflict",
                        rev: current.rev,
                        updatedAt: current.updatedAt,
                        canvasStore: current.canvasStore,
                        assets: current.assets,
                        blobs: listBlobHashes(),
                    });
                }
                const { normalized, missing } = normalizeAssets(body.assets);
                if (missing.length) {
                    return res.status(409).json({ ok: false, error: "missing_blobs", missing, rev: current.rev });
                }
                const next = {
                    rev: current.rev + 1,
                    updatedAt: new Date().toISOString(),
                    canvasStore,
                    assets: normalized,
                };
                saveSnapshot(next);
                ctx.gateway?.logger?.info?.(`[canvas-sync] rev ${current.rev} -> ${next.rev} (${canvasStore.length} chars)`);
                return res.json({ ok: true, rev: next.rev, updatedAt: next.updatedAt });
            } catch (error) {
                return res.status(500).json({ ok: false, error: error?.message || String(error) });
            }
        });

        router.post("/api/plugins/canvas-sync/backup", (req, res) => {
            try {
                const body = req.body && typeof req.body === "object" ? req.body : {};
                if (typeof body.canvasStore !== "string" || !body.canvasStore.length) {
                    return res.status(400).json({ ok: false, error: "missing_canvas_store" });
                }
                ensureDirs();
                const stamp = new Date().toISOString().replace(/[:.]/g, "-");
                const label = String(body.label || "local").replace(/[^a-zA-Z0-9_-]+/g, "_").slice(0, 60);
                const file = path.join(BACKUPS_DIR, `local-${stamp}-${label}.json`);
                fs.writeFileSync(file, JSON.stringify({ savedAt: new Date().toISOString(), label, canvasStore: body.canvasStore }), "utf8");
                pruneBackups();
                return res.json({ ok: true, file: path.basename(file) });
            } catch (error) {
                return res.status(500).json({ ok: false, error: error?.message || String(error) });
            }
        });

        if (!routerArg) ctx.effect(() => ctx.gateway.routes.mount("canvas-sync", router));
    }
    mountSyncRouter(pluginCtx, sharedRouter);
}
