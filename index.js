export const id = "canvas-agent";
export const name = "画布代理与同步";
export const version = "2.1.4";
export const inject = ["canvas"];

const POLL_MS = 650;
const WORKER_KEY = "infinite-canvas:canvas-agent-worker";
const CLIENT_KEY = "infinite-canvas:canvas-agent-client";

function getRuntime() {
    return globalThis.InfiniteCanvasRuntime;
}

function log(...args) {
    try {
        console.info("[canvas-agent]", ...args);
    } catch (error) {
        /* ignore */
    }
}

function warn(...args) {
    try {
        console.warn("[canvas-agent]", ...args);
    } catch (error) {
        /* ignore */
    }
}

function makeId(prefix) {
    try {
        if (crypto && typeof crypto.randomUUID === "function") return prefix + "-" + crypto.randomUUID();
    } catch (error) {
        /* ignore */
    }
    return prefix + "-" + Math.random().toString(36).slice(2) + Date.now().toString(36);
}

let cachedWorkerId = null;
function workerId() {
    if (cachedWorkerId) return cachedWorkerId;
    try {
        let value = sessionStorage.getItem(WORKER_KEY);
        if (!value) {
            value = makeId("worker");
            sessionStorage.setItem(WORKER_KEY, value);
        }
        cachedWorkerId = value;
        return value;
    } catch (error) {
        cachedWorkerId = makeId("worker");
        return cachedWorkerId;
    }
}

let cachedClientId = null;
function clientId() {
    if (cachedClientId) return cachedClientId;
    try {
        let value = localStorage.getItem(CLIENT_KEY);
        if (!value) {
            value = "canvas-agent-" + workerId().slice(0, 40);
            localStorage.setItem(CLIENT_KEY, value);
        }
        cachedClientId = value;
        return value;
    } catch (error) {
        cachedClientId = "canvas-agent-" + Math.random().toString(36).slice(2);
        return cachedClientId;
    }
}

let agreementCache = null;
function gatewayRoot() {
    try {
        const cfg = window.__RUNTIME_CONFIG__ || {};
        const url = new URL(cfg.LOCAL_GATEWAY_URL || window.location.origin);
        return url.origin;
    } catch (error) {
        return window.location.origin;
    }
}

async function api(pathname, options = {}) {
    if (!agreementCache) {
        const response = await fetch(gatewayRoot() + "/api/agreement", { cache: "no-store" });
        if (!response.ok) throw new Error("读取协议信息失败: " + response.status);
        const info = await response.json();
        agreementCache = { version: String(info.version || ""), sha256: String(info.sha256 || "") };
    }
    const headers = new Headers(options.headers || {});
    headers.set("x-canvas-agreement-version", agreementCache.version);
    headers.set("x-canvas-agreement-sha256", agreementCache.sha256);
    headers.set("x-canvas-client-id", clientId());
    if (typeof options.body === "string" && !headers.has("Content-Type")) {
        headers.set("Content-Type", "application/json");
    }
    const response = await fetch(gatewayRoot() + pathname, { ...options, headers, cache: "no-store" });
    if (response.status === 403) agreementCache = null;
    return response;
}

const shared = {
    host: null,
    snapshot: null,
    busy: false,
    started: false,
    applied: new Map(),
    retryAfter: new Map(),
};

function fitWithin(width, height, maxWidth, maxHeight) {
    const w = Math.max(1, Number(width) || 1);
    const h = Math.max(1, Number(height) || 1);
    const scale = Math.min(1, maxWidth / w, maxHeight / h);
    return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) };
}

function AgentOverlay({ host, snapshot }) {
    const React = getRuntime().React;
    shared.host = host || null;
    shared.snapshot = snapshot || null;
    React.useEffect(() => {
        shared.host = host || null;
        shared.snapshot = snapshot || null;
        return () => {
            if (shared.host === host) {
                shared.host = null;
                shared.snapshot = null;
            }
        };
    }, [host]);
    return null;
}

function nodeIdFor(job) {
    return "agent-" + job.id;
}

function getNode(host, id) {
    try {
        if (typeof host.getNode === "function") return host.getNode(id) || null;
        const list = typeof host.getNodes === "function" ? host.getNodes() : [];
        return (list || []).find((node) => node && node.id === id) || null;
    } catch (error) {
        return null;
    }
}

function baseTitleOf(job) {
    if (job.title) return job.title;
    if (job.kind === "video") return "AI 视频";
    if (job.kind === "edit") return "AI 图片编辑";
    return "AI 图片";
}

function loadingTitle(job) {
    const base = baseTitleOf(job);
    if (job.kind === "video" && Number.isFinite(Number(job.progress)) && Number(job.progress) > 0.015) {
        const total = job.totalSteps !== null && job.totalSteps !== undefined && Number(job.totalSteps) > 0
            ? " · " + Math.min(Number(job.step) || 0, Number(job.totalSteps)) + "/" + Number(job.totalSteps) + " 步"
            : "";
        return base + " · " + Math.min(99, Math.round(Number(job.progress) * 100)) + "%" + total;
    }
    return base + " · 生成中…";
}

function computePosition(host, snapshot, width, height) {
    const vp = (snapshot && snapshot.viewport) || { x: 0, y: 0, k: 1 };
    const k = Number(vp.k) > 0 ? Number(vp.k) : 1;
    const viewW = window.innerWidth || 1280;
    const viewH = window.innerHeight || 800;
    let x = Math.round((viewW / k - width) / 2 - (Number(vp.x) || 0) / k);
    let y = Math.round((viewH / k - height) / 2 - (Number(vp.y) || 0) / k);
    let nodes = [];
    try {
        nodes = typeof host.getNodes === "function" ? host.getNodes() || [] : [];
    } catch (error) {
        nodes = [];
    }
    const stagger = (nodes.length % 6) * 30;
    x += stagger;
    y += stagger;
    for (let guard = 0; guard < 24; guard += 1) {
        const occupied = nodes.some((node) => node && node.position
            && Math.abs(Number(node.position.x) - x) < 24 && Math.abs(Number(node.position.y) - y) < 24);
        if (!occupied) break;
        x += Math.round(width * 0.35) + 24;
        y += 28;
    }
    return { x, y };
}

function progressFields(job) {
    if (job.kind !== "video") return { stepProgress: undefined };
    const step = job.step === null || job.step === undefined ? null : Number(job.step);
    const total = job.totalSteps === null || job.totalSteps === undefined ? null : Number(job.totalSteps);
    if (step !== null && total !== null && total > 0) return { stepProgress: { step, total } };
    return { stepProgress: undefined };
}

function linkJobSources(host, job, nodeId, existingNode) {
    const sources = Array.isArray(job.sourceNodeIds)
        ? job.sourceNodeIds.map((id) => String(id || "")).filter((id) => id && id !== nodeId)
        : [];
    if (!sources.length) return false;
    if (existingNode && existingNode.metadata && existingNode.metadata.agentJobLinked) return true;
    try {
        host.applyOps(sources.map((sourceId) => ({ type: "connect_nodes", fromNodeId: sourceId, toNodeId: nodeId })));
        host.updateMetadata(nodeId, { agentJobLinked: true, agentSourceNodeIds: sources });
        return true;
    } catch (error) {
        warn("连线失败:", error && error.message ? error.message : error);
        return false;
    }
}

async function applySuccessNode(host, snapshot, job, item, index, primaryId) {
    const isVideo = job.kind === "video";
    const baseTitle = baseTitleOf(job);
    const response = await api(`/api/plugins/canvas-agent/jobs/${encodeURIComponent(job.id)}/media/${encodeURIComponent(String(item.index))}`);
    if (!response.ok) throw new Error("下载生成结果失败 HTTP " + response.status);
    const bytes = await response.arrayBuffer();
    const mime = item.mimeType || (isVideo ? "video/mp4" : "image/png");
    const fileName = item.fileName || ("agent-" + job.id + "-" + index + (isVideo ? ".mp4" : ".png"));
    const file = new File([bytes], fileName, { type: mime });
    const uploaded = isVideo ? await host.uploadMedia(file, "video") : await host.uploadImage(file);
    const width = Number(uploaded && uploaded.width) || (isVideo ? 480 : 420);
    const height = Number(uploaded && uploaded.height) || (isVideo ? 270 : 420);
    const size = fitWithin(width, height, 420, 420);
    const nodeId = index === 0 ? primaryId : primaryId + "-" + index;
    const existing = getNode(host, nodeId);
    const metadata = {
        agentJobId: index === 0 ? job.id : job.id + "#" + index,
        agentJobKind: job.kind,
        agentJobTitle: baseTitle,
        content: uploaded.url,
        storageKey: uploaded.storageKey,
        status: "success",
        naturalWidth: uploaded.width,
        naturalHeight: uploaded.height,
        bytes: uploaded.bytes,
        mimeType: uploaded.mimeType || mime,
        prompt: job.prompt || "",
        model: job.model || "",
        params: job.params || {},
        stepProgress: undefined,
        previewUrl: undefined,
        previewMime: undefined,
        previewStep: undefined,
        previewTotal: undefined,
        errorDetails: undefined,
    };
    if (index === 0) metadata.agentJobMediaCount = 1;
    if (isVideo && uploaded.durationMs !== undefined) metadata.durationMs = uploaded.durationMs;
    if (existing) {
        host.updateNode(nodeId, { title: baseTitle, width: size.width, height: size.height });
        host.updateMetadata(nodeId, metadata);
    } else {
        host.addNode({
            id: nodeId,
            type: isVideo ? "video" : "image",
            title: baseTitle,
            position: computePosition(host, snapshot, size.width, size.height),
            width: size.width,
            height: size.height,
            metadata,
        });
    }
    return size;
}

function applyErrorNode(host, snapshot, job, nodeId, existing) {
    const isVideo = job.kind === "video";
    const baseTitle = baseTitleOf(job);
    const message = job.error || (job.state === "cancelled" ? "生成已取消" : "生成失败");
    const metadata = {
        agentJobId: job.id,
        agentJobKind: job.kind,
        agentJobTitle: baseTitle,
        status: "error",
        errorDetails: message,
        prompt: job.prompt || "",
        model: job.model || "",
        params: job.params || {},
        stepProgress: undefined,
        previewUrl: undefined,
        previewMime: undefined,
        previewStep: undefined,
        previewTotal: undefined,
    };
    if (existing) {
        host.updateNode(nodeId, { title: baseTitle + " · 失败" });
        host.updateMetadata(nodeId, metadata);
    } else {
        const width = isVideo ? 420 : 360;
        const height = isVideo ? 236 : 240;
        host.addNode({
            id: nodeId,
            type: isVideo ? "video" : "image",
            title: baseTitle + " · 失败",
            position: computePosition(host, snapshot, width, height),
            width,
            height,
            metadata,
        });
    }
}

async function applyJob(host, snapshot, job) {
    const nodeId = nodeIdFor(job);
    const existing = getNode(host, nodeId);
    const baseTitle = baseTitleOf(job);
    const media = Array.isArray(job.media) ? job.media.slice().sort((a, b) => Number(a.index) - Number(b.index)) : [];
    const sig = [
        job.state,
        Math.round((Number(job.progress) || 0) * 1000),
        job.step === null || job.step === undefined ? "" : job.step,
        job.totalSteps === null || job.totalSteps === undefined ? "" : job.totalSteps,
        media.length,
        job.error || "",
    ].join("|");
    const existingCount = existing && existing.metadata && existing.metadata.status === "success"
        ? Number(existing.metadata.agentJobMediaCount) || 0 : 0;
    if (job.state === "succeeded" && existing && existing.metadata && existing.metadata.status === "success" && existingCount >= media.length) {
        return { ack: true };
    }
    const last = shared.applied.get(job.id);
    if (last === sig && existing) {
        return { ack: job.state === "failed" || job.state === "cancelled" };
    }

    if (job.state === "queued" || job.state === "running") {
        const isVideo = job.kind === "video";
        const width = isVideo ? 420 : 360;
        const height = isVideo ? 236 : 240;
        const title = loadingTitle(job);
        const patch = {
            agentJobId: job.id,
            agentJobKind: job.kind,
            agentJobTitle: baseTitle,
            status: "loading",
            prompt: job.prompt || "",
            model: job.model || "",
            params: job.params || {},
            ...progressFields(job),
        };
        if (existing) {
            host.updateMetadata(nodeId, patch);
            host.updateNode(nodeId, { title });
        } else {
            host.addNode({
                id: nodeId,
                type: isVideo ? "video" : "image",
                title,
                position: computePosition(host, snapshot, width, height),
                width,
                height,
                metadata: patch,
            });
        }
        linkJobSources(host, job, nodeId, existing);
        shared.applied.set(job.id, sig);
        return { ack: false };
    }

    if (job.state === "succeeded") {
        if (!media.length) throw new Error("任务已成功但没有收到素材");
        for (let i = 0; i < media.length; i += 1) {
            await applySuccessNode(host, snapshot, job, media[i], i, nodeId);
        }
        if (media.length > 1) host.updateMetadata(nodeId, { agentJobMediaCount: media.length });
        linkJobSources(host, job, nodeId, existing);
        shared.applied.set(job.id, sig);
        return { ack: true };
    }

    applyErrorNode(host, snapshot, job, nodeId, existing);
    linkJobSources(host, job, nodeId, existing);
    shared.applied.set(job.id, sig);
    return { ack: true };
}

async function pollOnce() {
    if (shared.busy || !shared.started) return;
    const host = shared.host;
    if (!host || typeof host.addNode !== "function") return;
    const now = Date.now();
    if (now - (shared.retryAfter.get("poll") || 0) < 0) return;
    shared.busy = true;
    try {
        const response = await api("/api/plugins/canvas-agent/poll", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ workerId: workerId(), origin: window.location.origin }),
        });
        if (!response.ok) {
            if (response.status === 404) shared.retryAfter.set("poll", Date.now() + 5000);
            return;
        }
        const data = await response.json();
        if (!data || !data.ok || !Array.isArray(data.jobs)) return;
        for (const job of data.jobs) {
            if (!job || !job.id) continue;
            const retryAt = shared.retryAfter.get(job.id) || 0;
            if (now < retryAt) continue;
            let shouldAck = false;
            try {
                const result = await applyJob(shared.host || host, shared.snapshot || {}, job);
                shouldAck = Boolean(result && result.ack);
            } catch (error) {
                shared.retryAfter.set(job.id, Date.now() + 2500);
                warn("应用任务失败:", job.id, error && error.message ? error.message : error);
            }
            if (shouldAck) {
                try {
                    const ack = await api(`/api/plugins/canvas-agent/jobs/${encodeURIComponent(job.id)}/ack`, {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ workerId: workerId() }),
                    });
                    if (ack.ok || ack.status === 404) {
                        shared.applied.delete(job.id);
                        shared.retryAfter.delete(job.id);
                        log("任务已交付画布:", job.id, job.state);
                    }
                } catch (error) {
                    /* retry next poll */
                }
            }
        }
    } catch (error) {
        /* gateway unavailable: retry next poll */
    } finally {
        shared.busy = false;
    }
}

export function apply(ctx) {
    installCanvasSync(ctx);
    ctx.effect(() => ctx.canvas.canvasOverlays.register({
        id: "canvas-agent-host",
        layer: "screen",
        Component: AgentOverlay,
    }));
    ctx.effect(() => {
        if (!shared.started) {
            shared.started = true;
            shared.timer = setInterval(() => {
                void pollOnce();
            }, POLL_MS);
            log("客户端启动:", window.location.origin, "->", gatewayRoot());
        }
        return () => {
            shared.started = false;
            if (shared.timer) {
                clearInterval(shared.timer);
                shared.timer = null;
            }
            shared.host = null;
            shared.snapshot = null;
        };
    });
}


// === merged from canvas-sync: local browser dual-way synchronizer ===
function installCanvasSync(ctx) {
    const DB_NAME = "infinite-canvas";
    const STATE_KEY = "infinite-canvas:canvas_store";
    const SYNC_KEY = "infinite-canvas:canvas-sync-state";
    const LEADER_KEY = "infinite-canvas:canvas-sync-leader";
    const CLIENT_KEY = "infinite-canvas:canvas-sync-client";
    const STORES = ["image_files", "media_files"];
    const POLL_MS = 1500;
    const SETTLE_MS = 1300;
    const INTERACTION_QUIET_MS = 2200;
    const TAB_ID = "tab-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);

    let agreementCache = null;

    function log(...args) {
        try {
            console.info("[canvas-sync]", ...args);
        } catch (error) {
            /* ignore */
        }
    }

    function warn(...args) {
        try {
            console.warn("[canvas-sync]", ...args);
        } catch (error) {
            /* ignore */
        }
    }

    function gatewayRoot() {
        try {
            const cfg = window.__RUNTIME_CONFIG__ || {};
            const url = new URL(cfg.LOCAL_GATEWAY_URL || window.location.origin);
            return url.origin;
        } catch (error) {
            return window.location.origin;
        }
    }

    function loadSyncState() {
        try {
            const value = JSON.parse(localStorage.getItem(SYNC_KEY) || "null");
            if (value && typeof value === "object" && value.v === 2) {
                return { rev: Number(value.rev) || 0, hash: typeof value.hash === "string" ? value.hash : null };
            }
        } catch (error) {
            /* ignore */
        }
        return { rev: -1, hash: null };
    }

    function saveSyncState(state) {
        try {
            localStorage.setItem(SYNC_KEY, JSON.stringify({ v: 2, rev: Number(state.rev) || 0, hash: state.hash || null, at: Date.now() }));
        } catch (error) {
            /* ignore */
        }
    }

    function ensureClientId() {
        try {
            let value = localStorage.getItem(CLIENT_KEY);
            if (!value) {
                value = "canvas-sync-" + (crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2) + Date.now().toString(36));
                localStorage.setItem(CLIENT_KEY, value);
            }
            return value;
        } catch (error) {
            return "canvas-sync-" + Math.random().toString(36).slice(2);
        }
    }

    const CLIENT_ID = ensureClientId();

    async function api(pathname, options = {}) {
        if (!agreementCache) {
            const response = await fetch(gatewayRoot() + "/api/agreement", { cache: "no-store" });
            if (!response.ok) throw new Error("读取协议信息失败: " + response.status);
            const info = await response.json();
            agreementCache = { version: String(info.version || ""), sha256: String(info.sha256 || "") };
        }
        const headers = new Headers(options.headers || {});
        headers.set("x-canvas-agreement-version", agreementCache.version);
        headers.set("x-canvas-agreement-sha256", agreementCache.sha256);
        headers.set("x-canvas-client-id", CLIENT_ID);
        if (typeof options.body === "string" && !headers.has("Content-Type")) {
            headers.set("Content-Type", "application/json");
        }
        const response = await fetch(gatewayRoot() + pathname, { ...options, headers, cache: "no-store" });
        if (response.status === 403) {
            agreementCache = null;
        }
        return response;
    }

    async function sha256Hex(data) {
        let bytes;
        if (typeof data === "string") bytes = new TextEncoder().encode(data);
        else if (data instanceof Uint8Array) bytes = data;
        else if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
        else bytes = new Uint8Array(data);
        const digest = await crypto.subtle.digest("SHA-256", bytes);
        const view = new Uint8Array(digest);
        let out = "";
        for (let i = 0; i < view.length; i += 1) out += view[i].toString(16).padStart(2, "0");
        return out;
    }

    // 修复：已有数据库缺少素材仓库时，旧实现不会再触发 onupgradeneeded。
    // 先以当前版本打开；如缺少 image_files/media_files 等仓库，关闭连接后提升版本补建，保留原有 app_state。
    const REQUIRED_STORES = ["app_state", "image_files", "image_previews", "media_files"];
    function openDbAtVersion(version) {
        return new Promise((resolve, reject) => {
            let settled = false;
            const request = version === undefined ? indexedDB.open(DB_NAME) : indexedDB.open(DB_NAME, version);
            request.onupgradeneeded = () => {
                const db = request.result;
                for (const store of REQUIRED_STORES) {
                    if (!db.objectStoreNames.contains(store)) db.createObjectStore(store);
                }
            };
            const timer = version === undefined ? null : setTimeout(() => {
                if (settled) return;
                settled = true;
                reject(new Error("升级画布数据库超时：仍有其他连接未关闭"));
            }, 8000);
            request.onblocked = () => {
                warn("等待其他画布连接关闭以升级数据库…");
            };
            request.onsuccess = () => {
                if (timer) clearTimeout(timer);
                const db = request.result;
                if (settled) {
                    try { db.close(); } catch (error) { /* ignore */ }
                    return;
                }
                settled = true;
                db.onversionchange = () => {
                    try { db.close(); } catch (error) { /* ignore */ }
                };
                resolve(db);
            };
            request.onerror = () => {
                if (timer) clearTimeout(timer);
                if (settled) return;
                settled = true;
                reject(request.error || new Error("打开画布数据库失败"));
            };
        });
    }
    async function openDb() {
        const db = await openDbAtVersion();
        const missing = REQUIRED_STORES.filter((store) => !db.objectStoreNames.contains(store));
        if (!missing.length) return db;
        const nextVersion = db.version + 1;
        db.close();
        log("补建画布素材仓库:", missing.join(", "), "数据库版本", db.version, "->", nextVersion);
        return openDbAtVersion(nextVersion);
    }
    function idbGet(db, store, key) {
        if (!db.objectStoreNames.contains(store)) return Promise.resolve(undefined);
        return new Promise((resolve, reject) => {
            const request = db.transaction(store, "readonly").objectStore(store).get(key);
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error || new Error("读取 " + store + " 失败"));
        });
    }

    function idbPut(db, store, key, value) {
        return new Promise((resolve, reject) => {
            if (!db.objectStoreNames.contains(store)) {
                reject(new Error("缺少对象仓库 " + store));
                return;
            }
            const tx = db.transaction(store, "readwrite");
            tx.objectStore(store).put(value, key);
            tx.oncomplete = () => resolve(true);
            tx.onerror = () => reject(tx.error || new Error("写入 " + store + " 失败"));
            tx.onabort = () => reject(tx.error || new Error("写入 " + store + " 中止"));
        });
    }

    function idbGetAll(db, store) {
        if (!db.objectStoreNames.contains(store)) return Promise.resolve({ keys: [], values: [] });
        return new Promise((resolve, reject) => {
            const tx = db.transaction(store, "readonly");
            const objectStore = tx.objectStore(store);
            const keyRequest = objectStore.getAllKeys();
            const valueRequest = objectStore.getAll();
            tx.oncomplete = () => resolve({ keys: keyRequest.result || [], values: valueRequest.result || [] });
            tx.onerror = () => reject(tx.error || new Error("枚举 " + store + " 失败"));
        });
    }

    function parseStore(raw) {
        try {
            const value = JSON.parse(raw);
            return value && typeof value === "object" ? value : null;
        } catch (error) {
            return null;
        }
    }

    function hasLoadingAgentTask(parsed) {
        const projects = parsed && parsed.state && Array.isArray(parsed.state.projects) ? parsed.state.projects : [];
        for (const project of projects) {
            const nodes = project && Array.isArray(project.nodes) ? project.nodes : [];
            for (const node of nodes) {
                const metadata = node && node.metadata;
                if (!metadata || !metadata.agentJobId) continue;
                if (metadata.status === "loading" || metadata.status === "queued" || metadata.status === "running") return true;
            }
        }
        return false;
    }

    function isEmptyCanvas(raw) {
        const parsed = parseStore(raw);
        const state = parsed && parsed.state && typeof parsed.state === "object" ? parsed.state : null;
        if (!state) return true;
        const projects = Array.isArray(state.projects) ? state.projects.length : 0;
        const deleted = Array.isArray(state.deletedProjects) ? state.deletedProjects.length : 0;
        return projects === 0 && deleted === 0;
    }

    function canonicalizeValue(value) {
        if (typeof value === "string") {
            // Blob URL 每次页面加载都会重新生成，不能作为同步内容比较。
            if (value.startsWith("blob:")) return "blob:*";
            return value;
        }
        if (Array.isArray(value)) return value.map((item) => canonicalizeValue(item));
        if (value && typeof value === "object") {
            const out = {};
            const isAgentLoadingNode = Boolean(
                value.metadata && typeof value.metadata === "object"
                && value.metadata.agentJobId
                && value.metadata.status === "loading"
            );
            for (const key of Object.keys(value)) {
                // updatedAt 会被画布在本地重建预览 URL 时顺带刷新；viewport 是本地视角。
                if (key === "updatedAt" || key === "viewport") continue;
                // 生成中节点的进度/标题/预览只是本地瞬时 UI 状态，不能触发对端刷新。
                if (key === "stepProgress" || key === "previewStep" || key === "previewTotal" || key === "previewUrl" || key === "previewMime") continue;
                if (isAgentLoadingNode && key === "title") continue;
                out[key] = canonicalizeValue(value[key]);
            }
            return out;
        }
        return value;
    }

    function canonicalJson(value) {
        return JSON.stringify(canonicalizeValue(value));
    }

    function projectTime(project) {
        const value = Date.parse(project && (project.updatedAt || project.createdAt || ""));
        return Number.isFinite(value) ? value : 0;
    }

    function normalizeDeletions(list) {
        const map = new Map();
        for (const item of Array.isArray(list) ? list : []) {
            if (!item || typeof item !== "object" || !item.id) continue;
            const time = Date.parse(item.deletedAt || "") || 0;
            const previous = map.get(String(item.id));
            if (!previous || time > previous.t) {
                map.set(String(item.id), { id: String(item.id), deletedAt: item.deletedAt || new Date(time || Date.now()).toISOString(), t: time });
            }
        }
        return map;
    }

    function mergeCanvasStores(remoteRaw, localRaw) {
        const remote = parseStore(remoteRaw) || {};
        const local = parseStore(localRaw) || {};
        const rState = remote.state && typeof remote.state === "object" ? remote.state : {};
        const lState = local.state && typeof local.state === "object" ? local.state : {};
        const rProjects = Array.isArray(rState.projects) ? rState.projects : [];
        const lProjects = Array.isArray(lState.projects) ? lState.projects : [];
        const byId = new Map();
        const order = [];
        let conflicts = 0;
        for (const project of rProjects) {
            if (!project || !project.id) continue;
            if (!byId.has(project.id)) order.push(project.id);
            byId.set(project.id, project);
        }
        for (const project of lProjects) {
            if (!project || !project.id) continue;
            if (!byId.has(project.id)) {
                byId.set(project.id, project);
                order.push(project.id);
                continue;
            }
            const existing = byId.get(project.id);
            if (canonicalJson(existing) === canonicalJson(project)) continue;
            conflicts += 1;
            if (projectTime(project) > projectTime(existing)) byId.set(project.id, project);
        }
        const tombstones = new Map();
        for (const source of [rState.deletedProjects, lState.deletedProjects]) {
            for (const [id, item] of normalizeDeletions(source)) {
                const previous = tombstones.get(id);
                if (!previous || item.t > previous.t) tombstones.set(id, item);
            }
        }
        const active = [];
        for (const id of order) {
            const project = byId.get(id);
            const tomb = tombstones.get(id);
            if (tomb && tomb.t >= projectTime(project)) continue;
            active.push(project);
        }
        const deletedProjects = [...tombstones.values()]
            .sort((a, b) => (a.t - b.t) || a.id.localeCompare(b.id))
            .map((item) => ({ id: item.id, deletedAt: item.deletedAt }));
        const mergedState = { ...lState, ...rState, projects: active, deletedProjects };
        const mergedStore = { ...local, ...remote, state: mergedState };
        const mergedRaw = JSON.stringify(mergedStore);
        return { raw: mergedRaw, changed: canonicalJson(mergedStore) !== canonicalJson(remote), conflicts };
    }

    async function buildManifest(db) {
        const manifest = { image_files: [], media_files: [] };
        for (const store of STORES) {
            const { keys, values } = await idbGetAll(db, store);
            const entries = [];
            for (let i = 0; i < keys.length; i += 1) {
                const key = String(keys[i]);
                const value = values[i];
                if (value instanceof File) {
                    const bytes = await value.arrayBuffer();
                    entries.push({
                        k: key, t: "f", h: await sha256Hex(bytes), s: value.size,
                        m: value.type || "application/octet-stream", n: value.name || key, l: value.lastModified || 0,
                    });
                } else if (value instanceof Blob) {
                    const bytes = await value.arrayBuffer();
                    entries.push({
                        k: key, t: "b", h: await sha256Hex(bytes), s: value.size,
                        m: value.type || "application/octet-stream", n: "", l: 0,
                    });
                } else if (value !== undefined) {
                    entries.push({ k: key, t: "j", v: value });
                }
            }
            entries.sort((a, b) => a.k.localeCompare(b.k));
            manifest[store] = entries;
        }
        return manifest;
    }

    async function uploadMissingBlobs(db, manifest, alreadyOnServer) {
        const have = new Set(Array.isArray(alreadyOnServer) ? alreadyOnServer : []);
        for (const store of STORES) {
            for (const entry of manifest[store] || []) {
                if (entry.t === "j" || have.has(entry.h)) continue;
                const value = await idbGet(db, store, entry.k);
                if (!(value instanceof Blob)) continue;
                const bytes = await value.arrayBuffer();
                const response = await api("/api/plugins/canvas-sync/blob/" + entry.h, {
                    method: "PUT",
                    headers: { "Content-Type": "application/octet-stream" },
                    body: bytes,
                });
                if (!response.ok) throw new Error("上传素材失败 HTTP " + response.status + " (" + entry.k + ")");
                have.add(entry.h);
            }
        }
        return have;
    }

    async function ensureRemoteAssets(db, assets) {
        for (const store of STORES) {
            const list = assets && Array.isArray(assets[store]) ? assets[store] : [];
            for (const entry of list) {
                if (!entry || typeof entry !== "object" || !entry.k) continue;
                const key = String(entry.k);
                if (entry.t === "j") {
                    const current = await idbGet(db, store, key);
                    if (JSON.stringify(current) !== JSON.stringify(entry.v)) await idbPut(db, store, key, entry.v);
                    continue;
                }
                const current = await idbGet(db, store, key);
                let same = false;
                if (current instanceof Blob) {
                    same = (await sha256Hex(await current.arrayBuffer())) === entry.h;
                }
                if (same) continue;
                const response = await api("/api/plugins/canvas-sync/blob/" + entry.h);
                if (!response.ok) throw new Error("下载素材失败 HTTP " + response.status + " (" + key + ")");
                const bytes = await response.arrayBuffer();
                let value;
                if (entry.t === "f") {
                    value = new File([bytes], entry.n || key, { type: entry.m || "application/octet-stream", lastModified: Number(entry.l) || Date.now() });
                } else {
                    value = new Blob([bytes], { type: entry.m || "application/octet-stream" });
                }
                await idbPut(db, store, key, value);
            }
        }
    }

    async function saveLocalBackup(db, localRaw, label) {
        try {
            const response = await api("/api/plugins/canvas-sync/backup", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ canvasStore: localRaw, label }),
            });
            if (response.ok) log("本地快照已备份:", label);
        } catch (error) {
            warn("备份失败（继续）:", error && error.message ? error.message : error);
        }
    }

    function startSync() {
        let stopped = false;
        let reloading = false;
        let busy = false;
        let timer = null;
        let reloadTimer = null;
        let lastLocalHash = null;
        let lastLocalChangeAt = Date.now();
        let lastInteractionAt = 0;
        let lastBusyNoticeAt = 0;

        function pauseForBusy(reason) {
            lastLocalChangeAt = Date.now();
            if (Date.now() - lastBusyNoticeAt > 5000) {
                lastBusyNoticeAt = Date.now();
                log("生成任务进行中，暂停画布同步:", reason);
            }
        }

        const markInteraction = () => {
            lastInteractionAt = Date.now();
        };
        const interactionEvents = ["pointerdown", "keydown", "wheel", "touchstart", "dragstart"];
        for (const eventName of interactionEvents) window.addEventListener(eventName, markInteraction, true);

        function ensureLeader(now) {
            try {
                const raw = localStorage.getItem(LEADER_KEY);
                const lock = raw ? JSON.parse(raw) : null;
                if (lock && lock.id === TAB_ID) {
                    localStorage.setItem(LEADER_KEY, JSON.stringify({ id: TAB_ID, ts: now }));
                    return true;
                }
                if (!lock || now - (Number(lock.ts) || 0) > 7000) {
                    localStorage.setItem(LEADER_KEY, JSON.stringify({ id: TAB_ID, ts: now }));
                    const check = JSON.parse(localStorage.getItem(LEADER_KEY) || "null");
                    if (check && check.id === TAB_ID) return true;
                }
            } catch (error) {
                return true;
            }
            return false;
        }

        function releaseLeader() {
            try {
                const lock = JSON.parse(localStorage.getItem(LEADER_KEY) || "null");
                if (lock && lock.id === TAB_ID) localStorage.removeItem(LEADER_KEY);
            } catch (error) {
                /* ignore */
            }
        }

        const onPageHide = () => releaseLeader();
        window.addEventListener("pagehide", onPageHide);

        function requestReload(reason) {
            if (reloading || stopped) return;
            reloading = true;
            if (timer) {
                clearTimeout(timer);
                timer = null;
            }
            log("刷新画布以应用同步:", reason);
            reloadTimer = setTimeout(() => {
                try {
                    window.location.reload();
                } catch (error) {
                    /* ignore */
                }
            }, 120);
        }

        async function doPush(db, localRaw, localHash, baseRev, remoteBlobs) {
            const manifest = await buildManifest(db);
            await uploadMissingBlobs(db, manifest, remoteBlobs);
            const response = await api("/api/plugins/canvas-sync/push", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ baseRev, canvasStore: localRaw, assets: manifest }),
            });
            if (response.ok) {
                const result = await response.json();
                if (result && result.ok) {
                    saveSyncState({ rev: Number(result.rev) || baseRev + 1, hash: localHash });
                    log("已推送本地改动 -> rev", result.rev);
                    return true;
                }
            }
            if (response.status === 409) {
                log("推送遇到版本冲突或缺素材，下一轮重试");
                return false;
            }
            const detail = await response.text().catch(() => "");
            throw new Error("push HTTP " + response.status + " " + detail.slice(0, 200));
        }

        async function applyRemote(db, srv, remoteHash, localRaw) {
            await saveLocalBackup(db, localRaw, "before-pull-rev" + srv.rev);
            await ensureRemoteAssets(db, srv.assets || {});
            await idbPut(db, "app_state", STATE_KEY, srv.canvasStore);
            saveSyncState({ rev: Number(srv.rev) || 0, hash: remoteHash });
            requestReload("pull remote rev " + srv.rev);
        }

        async function applyMergedAndPush(db, mergedRaw, localRaw, srv, mergedHash) {
            await saveLocalBackup(db, localRaw, "before-merge-rev" + srv.rev);
            await ensureRemoteAssets(db, srv.assets || {});
            const manifest = await buildManifest(db);
            await uploadMissingBlobs(db, manifest, srv.blobs || []);
            const response = await api("/api/plugins/canvas-sync/push", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ baseRev: Number(srv.rev) || 0, canvasStore: mergedRaw, assets: manifest }),
            });
            if (response.ok) {
                const result = await response.json();
                if (result && result.ok) {
                    await idbPut(db, "app_state", STATE_KEY, mergedRaw);
                    saveSyncState({ rev: Number(result.rev) || (Number(srv.rev) || 0) + 1, hash: mergedHash });
                    requestReload("merged -> rev " + result.rev);
                    return true;
                }
            }
            if (response.status === 409) {
                log("合并推送发生竞争，下一轮重试");
                return false;
            }
            const detail = await response.text().catch(() => "");
            throw new Error("merge push HTTP " + response.status + " " + detail.slice(0, 200));
        }

        async function tick() {
            const now = Date.now();
            if (!ensureLeader(now)) return;
            // 生成任务未交付/仍在执行时暂停整个同步：不推送、不拉取、不触发刷新。
            try {
                const activityResponse = await api("/api/plugins/canvas-agent/active");
                if (activityResponse.ok) {
                    const activity = await activityResponse.json();
                    const activeCount = Number(activity && activity.active) || 0;
                    if (activeCount > 0) {
                        pauseForBusy("网关有 " + activeCount + " 个进行中的任务");
                        return;
                    }
                }
            } catch (error) {
                /* 活跃检查失败不阻断正常同步 */
            }
            const db = await openDb();
            try {
                const localRaw = await idbGet(db, "app_state", STATE_KEY);
                if (typeof localRaw !== "string" || !localRaw) return;
                const localParsed = parseStore(localRaw);
                if (!localParsed) return;
                const localHash = await sha256Hex(canonicalJson(localParsed));
                if (localHash !== lastLocalHash) {
                    lastLocalHash = localHash;
                    lastLocalChangeAt = Date.now();
                }
                const st = loadSyncState();
                const response = await api("/api/plugins/canvas-sync/state?since=" + encodeURIComponent(String(st.rev)));
                if (!response.ok) throw new Error("state HTTP " + response.status);
                const srv = await response.json();
                if (!srv || !srv.ok) throw new Error("state error " + (srv && srv.error));
                const serverRev = Number(srv.rev) || 0;
                const localRev = Number(st.rev) || 0;
                const localChanged = st.hash !== localHash;
                const idleQuiet = Date.now() - lastInteractionAt > INTERACTION_QUIET_MS;
                if (serverRev > localRev) {
                    const remoteRaw = typeof srv.canvasStore === "string" ? srv.canvasStore : "";
                    if (!remoteRaw) {
                        if (localChanged && Date.now() - lastLocalChangeAt >= SETTLE_MS) {
                            await doPush(db, localRaw, localHash, serverRev, srv.blobs || []);
                        }
                        return;
                    }
                    const remoteParsed = parseStore(remoteRaw);
                    if (!remoteParsed) return;
                    const remoteHash = await sha256Hex(canonicalJson(remoteParsed));
                    if (localHash === remoteHash) {
                        saveSyncState({ rev: serverRev, hash: localHash });
                        log("本地与远端内容等价（仅 blob URL/时间戳差异），只更新版本 -> rev", serverRev);
                        return;
                    }
                    if (!localChanged) {
                        if (!idleQuiet) return;
                        await applyRemote(db, srv, remoteHash, localRaw);
                        return;
                    }
                    if (Date.now() - lastLocalChangeAt < SETTLE_MS) return;
                    if (!idleQuiet) return;
                    const merged = mergeCanvasStores(remoteRaw, localRaw);
                    log("合并本地与远端: rev", serverRev, "changed=", merged.changed, "conflicts=", merged.conflicts);
                    if (!merged.changed) {
                        await applyRemote(db, srv, remoteHash, localRaw);
                        return;
                    }
                    const mergedParsed = parseStore(merged.raw) || {};
                    const mergedHash = await sha256Hex(canonicalJson(mergedParsed));
                    if (mergedHash === remoteHash) {
                        saveSyncState({ rev: serverRev, hash: remoteHash });
                        log("差异仅为临时 blob URL/时间戳，无需推送 -> rev", serverRev);
                        return;
                    }
                    await applyMergedAndPush(db, merged.raw, localRaw, srv, mergedHash);
                    return;
                }
                if (serverRev < localRev) {
                    log("服务端版本回退，重置本地同步标记");
                    saveSyncState({ rev: serverRev, hash: null });
                    return;
                }
                if (localChanged) {
                    if (Date.now() - lastLocalChangeAt < SETTLE_MS) return;
                    if (serverRev === 0 && isEmptyCanvas(localRaw)) {
                        saveSyncState({ rev: 0, hash: localHash });
                        return;
                    }
                    await doPush(db, localRaw, localHash, serverRev, srv.blobs || []);
                }
            } finally {
                db.close();
            }
        }

        function schedule(delay) {
            if (stopped || reloading) return;
            if (timer) clearTimeout(timer);
            timer = setTimeout(run, delay);
        }

        async function run() {
            timer = null;
            if (stopped || reloading) return;
            if (busy) {
                schedule(POLL_MS);
                return;
            }
            busy = true;
            try {
                await tick();
            } catch (error) {
                warn("同步失败:", error && error.message ? error.message : error);
            } finally {
                busy = false;
                if (!stopped && !reloading) schedule(POLL_MS);
            }
        }

        log("客户端启动:", window.location.origin, "->", gatewayRoot());
        schedule(800);

        function stop() {
            stopped = true;
            if (timer) clearTimeout(timer);
            if (reloadTimer) clearTimeout(reloadTimer);
            for (const eventName of interactionEvents) window.removeEventListener(eventName, markInteraction, true);
            window.removeEventListener("pagehide", onPageHide);
            releaseLeader();
        }
        return stop;
    }

    ctx.effect(() => startSync());
}
