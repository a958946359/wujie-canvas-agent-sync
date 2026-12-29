export const id = "canvas-agent";
export const name = "画布代理与同步";
export const version = "2.6.1";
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
    const progress = Number(job.progress);
    const total = Number(job.totalSteps);
    const hasSteps = job.totalSteps !== null && job.totalSteps !== undefined && Number.isFinite(total) && total > 0;
    if ((Number.isFinite(progress) && progress > 0.015) || hasSteps) {
        const percent = Math.min(99, Math.max(0, Math.round((Number.isFinite(progress) ? progress : 0) * 100)));
        const stepText = hasSteps ? " · " + Math.min(Number(job.step) || 0, total) + "/" + total + " 步" : "";
        return base + " · " + percent + "%" + stepText;
    }
    return base + " · 生成中…";
}

const LOADING_IMAGE_PREVIEW = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="512" height="384" viewBox="0 0 512 384">'
    + '<defs><radialGradient id="g" cx="50%" cy="42%" r="68%"><stop offset="0" stop-color="#1f3a2b"/><stop offset="1" stop-color="#0b110e"/></radialGradient></defs>'
    + '<rect width="512" height="384" fill="url(#g)"/>'
    + '<circle cx="256" cy="170" r="42" fill="none" stroke="#274636" stroke-width="6"/>'
    + '<path d="M256 128 A42 42 0 0 1 298 170" fill="none" stroke="#72d6a0" stroke-width="6" stroke-linecap="round">'
    + '<animateTransform attributeName="transform" type="rotate" from="0 256 170" to="360 256 170" dur="1.3s" repeatCount="indefinite"/>'
    + '</path>'
    + '<text x="256" y="258" text-anchor="middle" fill="#cfe6d7" font-family="system-ui, sans-serif" font-size="20" letter-spacing="4">AI 生成中</text>'
    + '</svg>'
);

function resolvePreviewUrl(raw) {
    const text = typeof raw === "string" ? raw.trim() : "";
    if (!text) return "";
    if (/^(?:https?:\/\/|data:|blob:)/i.test(text)) return text;
    try {
        return gatewayRoot() + (text.startsWith("/") ? text : "/" + text);
    } catch (error) {
        return text;
    }
}

function nodeImagePreviewUrl(node) {
    if (!node || node.type !== "image" || !node.metadata) return "";
    const meta = node.metadata;
    if (typeof meta.content === "string" && meta.content) return meta.content;
    const images = Array.isArray(meta.images) ? meta.images : [];
    const primary = images.find((item) => item && item.id === meta.primaryImageId) || images[0];
    return primary && typeof primary.content === "string" ? primary.content : "";
}

function initialImagePreview(host, job) {
    if (job.kind !== "edit") return "";
    const sourceIds = Array.isArray(job.sourceNodeIds) ? job.sourceNodeIds : [];
    for (const sourceId of sourceIds) {
        const source = getNode(host, sourceId);
        const url = nodeImagePreviewUrl(source);
        if (url) return url;
    }
    return "";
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
    const step = job.step === null || job.step === undefined ? null : Number(job.step);
    const total = job.totalSteps === null || job.totalSteps === undefined ? null : Number(job.totalSteps);
    if (step !== null && total !== null && total > 0) return { stepProgress: { step: Math.min(total, Math.max(0, step)), total } };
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
        content: undefined,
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
        job.previewUrl || "",
        job.previewMime || "",
        job.previewStep === null || job.previewStep === undefined ? "" : job.previewStep,
        job.previewTotal === null || job.previewTotal === undefined ? "" : job.previewTotal,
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
        const existingMetadata = existing && existing.metadata ? existing.metadata : {};
        const previewMeta = {};
        const previewStep = job.previewStep === null || job.previewStep === undefined || !Number.isFinite(Number(job.previewStep))
            ? undefined : Math.max(0, Number(job.previewStep));
        const previewTotal = job.previewTotal === null || job.previewTotal === undefined || !Number.isFinite(Number(job.previewTotal))
            ? undefined : Math.max(0, Number(job.previewTotal));
        if (!isVideo) {
            const livePreview = resolvePreviewUrl(job.previewUrl);
            if (livePreview) {
                previewMeta.content = livePreview;
                previewMeta.previewUrl = livePreview;
                previewMeta.previewMime = job.previewMime || "image/jpeg";
                previewMeta.previewStep = previewStep;
                previewMeta.previewTotal = previewTotal;
            } else {
                // Show the reference image immediately for edits; text-to-image
                // starts with a lightweight placeholder until the first sampler
                // frame arrives.
                const existingContent = typeof existingMetadata.content === "string" ? existingMetadata.content : "";
                previewMeta.content = initialImagePreview(host, job) || existingContent || LOADING_IMAGE_PREVIEW;
                previewMeta.previewUrl = undefined;
                previewMeta.previewMime = undefined;
                previewMeta.previewStep = undefined;
                previewMeta.previewTotal = undefined;
            }
        } else {
            previewMeta.previewUrl = resolvePreviewUrl(job.previewUrl) || undefined;
            previewMeta.previewMime = job.previewMime || undefined;
            previewMeta.previewStep = previewStep;
            previewMeta.previewTotal = previewTotal;
        }
        const patch = {
            agentJobId: job.id,
            agentJobKind: job.kind,
            agentJobTitle: baseTitle,
            status: "loading",
            prompt: job.prompt || "",
            model: job.model || "",
            params: job.params || {},
            ...progressFields(job),
            ...previewMeta,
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

// === built-in canvas assistant (2.6.1) ===
// The assistant lives entirely in canvas-agent: the browser owns the canvas
// context and host operations, while the gateway owns the external model API
// key and forwards OpenAI-compatible chat completions.
const ASSISTANT_AC = {
    bg: "#0f1411", panel: "#131a16", card: "#18211c", field: "#101612",
    border: "rgba(255,255,255,0.11)", text: "#e7efe9", muted: "#94a79a",
    accent: "#72d6a0", accentSoft: "rgba(114,214,160,0.13)", danger: "#ff9b9b",
};
const ASSISTANT_SKILLS = [
    { id: "arrange", icon: "⊞", label: "整理画布", desc: "按网格整理全部节点位置", prompt: "请先调用 canvas_get_state 查看当前画布，再调用 canvas_arrange_nodes 按网格整理全部节点位置；只移动位置，不改内容、大小或连线。完成后告诉我整理了多少个节点。" },
    { id: "script", icon: "▤", label: "短片剧本", desc: "把一个想法写成 15–30 秒短片剧本", hint: "短片剧本：先抓前提（主角、目标、障碍、代价），写 15–30 秒、有开头钩子和结尾回扣的可拍剧本。", placeholder: "写下你的想法、主角或想表达的情绪…", prompt: "请帮我写一个 15–30 秒的短片剧本。先提炼故事前提：主角是谁、想要什么、被什么阻挡、失败会失去什么；再设计开头钩子、中段转折和结尾回扣。缺少关键信息时最多问我一个最关键的问题，其余合理补全。然后输出可直接阅读的剧本：片名、一句话梗概、带时长的分场/节拍（约 2–4 个节拍）、画面动作、旁白或对白、结尾钩子。只写能拍出来的画面和声音，不用旁白以外的方式直接写人物内心。\n\n我的想法：" },
    { id: "storyboard", icon: "▦", label: "导演分镜", desc: "拆成可拍的镜头表与逐镜提示词", hint: "导演分镜：3–6 个镜头；每镜写清起点→主要动作→终点、一个主运镜、景别/光线/声音与连戏锁定。", placeholder: "写下故事或场景想法；需要的话先 @ 引用角色或场景参考图…", prompt: "请把我的想法拆成 3–6 个可拍的镜头（如果我还未提供想法，先问我）。先说明这场戏的叙事落点和视觉重点，再逐镜给出：\n1. 镜号、时长、景别、机位角度、构图/焦段；\n2. 起点（定格状态）→ 唯一主要动作（方向、接触物、落点）→ 明确终点；\n3. 一个主运镜（类型、幅度、速度；固定机位直接写固定），不要让多个运镜互相打架；\n4. 光线方向与性质、环境/道具的可见反应、声音（对白/音效/留白）；\n5. 连戏锁定：人物身份、服装、场景方位、光线方向、色彩等跨镜保持一致，必要时逐镜原样重复；\n6. 可直接用于文生图或图生视频的逐镜提示词（H3 模型用 H3 的结构化格式）。\n避免“电影感、史诗、8K”等空泛形容词；每镜只安排一个主要动作，不写没有叙事功能的镜头。缺少关键信息时最多问我一个关键问题，其余合理补全。\n\n我的想法：" },
    { id: "h3", icon: "✦", label: "H3 提示词", desc: "按 H3 结构化格式写视频提示词", hint: "H3 提示词：按 H3 模式输出三段或六段结构化提示词，含镜头、运镜、对白与声景，可用于本地 H3 工作流。", placeholder: "描述主体动作、场景、镜头和声音；有参考图/视频可先 @ 引用…", prompt: "请把我的想法写成可直接用于 MiniMax H3 的视频提示词。先判断输入模式，再按对应结构输出；只输出提示词，不要调用视频生成：\n- 文生视频 T2VA：输出三段字段 integrated_multimodal_description、overall_soundscape、non_diegetic_music；\n- 首帧 I2VA / 首尾帧 FL2VA / 尾帧 L2VA：第一行写素材对齐说明（首帧图对应 0.00 秒，如 For the target video, at 0.00 seconds into the target video, <Picture 1> (from [Shot 1]) is fully referenced.；尾帧图对应成片末段的 S.SS 秒），再输出三段字段；首帧模式从图片已有状态起笔，首尾帧模式描述两帧之间的连续变化；\n- 有参考图/视频/音频 Ref2VA：输出六段字段 subject_definitions、summary、retention_analysis、detailed_description、overall_soundscape、non_diegetic_music，并用 <Subject N>、<Picture N>、<Video N>、<Audio N> 标明主体与素材职责。\n写法要求：\n- 字段名、镜头标记和标签用英文，描述正文用英文写，中文对白保留中文原文；画面内出现的文字用双引号写出原文；\n- 主描述从 [Shot 1] 开始；后续切镜写成 [Shot 2] At 00:03.500, ...，第一镜不写时间戳，切点严格递增且每个切镜带来新信息；\n- 每镜写清风格与起始构图、主体初始状态、一个主要动作（起点→变化→可见终点）、环境反应、运镜和声音；运镜用自然句写出类型 + 幅度 + 速度（幅度/速度无必要时省略），每镜最多一个主运镜；\n- 人物外观、服装、空间方位和光线方向跨镜保持一致；\n- 环境声与动作声写入 overall_soundscape；non_diegetic_music 只写画外配乐，没有就写 N/A；\n- 对白前用固定说话人编号 (S1)、(S2) 标注，台词写成 <d>[Chinese] 逐字台词</d>，保持原文，不编造台词；\n- 不要把时长、分辨率、采样参数当提示词正文；不要声称已经生成视频，不要编造未提供的参考素材。\n如果时长、模式或参考素材决定格式且我还没说明，先问我一个最关键的问题；否则直接给出完整提示词，并在末尾用一两句说明所选模式、需要挂载的素材及对应工作流模式。\n\n我的想法：" },
    { id: "image", icon: "◈", label: "文生图", desc: "一句话生成图片", hint: "文生图：先查可用模型，再按主体、场景、构图、光线、材质、色调和风格分层写提示词并生成。", placeholder: "描述主体、场景、风格、光线、画幅和尺寸…", prompt: "请帮我把想法做成一张图。先调用 wujie_list_models 查看可用图片模型，并用 wujie_model_schema 确认所选模型的模式、尺寸和参数偏好；没有指定模型时先选一个合适的默认模型并简要说明。把想法整理成分层提示词：主体与动作、环境/场景、构图与视角、镜头/焦段、光线、材质与色彩、风格/质感、需要避免的元素；按模型要求使用中文或英文，不堆砌“杰作、8K、大师级”等空词。缺少关键信息时最多问我一个关键问题，其余合理补全。确认后调用 wujie_generate_image 在当前画布生成，并告诉我实际模型、提示词和结果节点。\n\n我的想法：" },
    { id: "video", icon: "▣", label: "图生视频", desc: "参考图生成一段视频", hint: "图生视频：先 @ 引用参考图，再写清首帧锚定→动作→终点、一个主运镜、连戏锁定，并先查模型模式。", placeholder: "先用 @ 引用参考图，再描述动作、镜头、时长和声音…", prompt: "请根据我引用的参考图生成一段视频。先调用 wujie_list_models 查看视频模型，并用 wujie_model_schema 确认可用模式、时长和参数；如果还没有参考图，先让我 @ 一张，不要擅自改成纯文生视频。视频提示词按以下方式组织：\n1. 声明参考图职责（首帧、首尾帧、角色/场景参考），锁定人物身份、服装、场景、光线和色彩；\n2. 首帧锚定画面已有状态 → 一个主要动作（起势、方向、接触物、落点）→ 连续发展 → 明确终点或反应；\n3. 每镜最多一个主运镜（类型 + 幅度 + 速度；固定机位就写固定），环境只写对动作的可见/可听反应；\n4. 补全时长、画幅和声音需求；不要编造缺少的参考素材或额外剧情；\n5. 若所选模型是 H3 系列，按对应的三段/六段结构输出；其他模型按其 schema 或平台要求输出。\n信息不足时最多问我一个关键问题；确认后调用 wujie_generate_video 在当前画布生成并等待完成，并告诉我实际模型、提示词、时长和结果节点。\n\n我的想法：" },
    { id: "edit", icon: "✎", label: "改图", desc: "多图参考修改与合成", hint: "改图：先 @ 引用一张或多张图片，按顺序标明每张的职责；写清修改内容、必须保持的部分和输出要求。", placeholder: "先用 @ 引用主编辑图和参考图，再写修改要求（每张图负责什么、哪些要变/保持不变）…", prompt: "请用 wujie_edit_image 帮我修改图片，支持多图参考。先确认我 @ 引用的全部图片（没有就先让我 @，不要凭空生成），按出现顺序编号为 图1、图2…。先调用 wujie_list_models 与 wujie_model_schema 确认可用编辑模型、模式及最多支持的参考图数量；如果我引用的图超过上限，先告诉我并给出取舍建议。请把我 @ 引用的节点按图1、图2…的顺序写成 node:<nodeId> 传入 wujie_edit_image 的 images 数组。\n把需求整理成明确的编辑指令：\n1. 逐张说明职责：哪张是主编辑图/底图，哪些是角色、服装、风格、场景、构图、姿态或光线参考；\n2. 修改内容：改什么、改哪里、期望结果（位置/区域/材质/光线变化等）；\n3. 必须保持：主体身份、脸、发型、服装、其他人物、背景、构图、光线方向、画幅等不应改动的部分，逐条列出；\n4. 多图冲突时以我的明确说明为准；没有说明时，人物身份优先遵循人物参考图，场景/构图遵循主编辑图；\n5. 只修改指定部分，不重绘整张图；不加入我没有要求的元素，不改变画幅或风格，除非我明确要求。\n缺少关键信息时最多问我一个关键问题，其余合理补全；确认后调用 wujie_edit_image，并告诉我实际模型/模式、每张参考图的用途和结果节点。\n\n修改要求：" },
];
const ASSISTANT_SYSTEM_PROMPT = [
    "你是无界画布内置的创作助手。你可以直接读写当前画布并调用媒体生成/编辑工具。",
    "规则：",
    "1. 需要了解画布内容时，先调用 canvas_get_state，不要猜测节点 ID、位置或标题。",
    "2. 用户明确要求整理画布时，可调用 canvas_arrange_nodes 按网格移动现有节点；它只改位置，不改内容与尺寸。",
    "3. 用户以 @ 引用的画布图片/视频会在消息里给出标题和 nodeId。调用 wujie_edit_image、wujie_generate_video 等需要参考素材的工具时，把 images/videos/audios 参数里的对应素材写成字符串 \"node:<nodeId>\"；不要传本地文件路径。",
    "4. wujie_generate_image、wujie_edit_image、wujie_generate_video 会在当前画布用原生流程执行：实时预览、进度步数、结果节点和引用连线都由画布原生处理，调用会等到结果节点完成。不要调用 wujie_video_status，也不要声称结果保存为本地文件。",
    "5. 使用媒体生成工具前，先查 wujie_list_models 与 wujie_model_schema，按 schema 传参数；不要编造模型或节点。",
    "6. 对不确定或影响较大的修改，先说明计划再执行；完成后简洁汇报实际模型、提示词和结果节点 nodeId（图片可报数量/尺寸，视频可报时长）。回答使用用户的语言。",
].join("\n");

const ASSISTANT_CLIENT_TOOLS = [
    {
        type: "function",
        function: {
            name: "canvas_get_state",
            description: "Read the current Wujie Canvas project: node list with id/type/title/position/size/status, selected node ids and connection count. Call this before referring to canvas nodes.",
            parameters: { type: "object", properties: { limit: { type: "number", description: "Max nodes to return (default 80)" }, includeText: { type: "boolean", description: "Include prompt/text excerpts" } }, additionalProperties: false },
        },
    },
    {
        type: "function",
        function: {
            name: "canvas_arrange_nodes",
            description: "Move existing canvas nodes into an orderly grid. Only changes node positions, never node content or size. Use when the user explicitly asks to tidy/arrange the canvas. Omit nodeIds to arrange all nodes.",
            parameters: { type: "object", properties: { nodeIds: { type: "array", items: { type: "string" } }, columns: { type: "integer", minimum: 1, maximum: 12 }, gapX: { type: "number" }, gapY: { type: "number" }, startX: { type: "number" }, startY: { type: "number" } }, additionalProperties: false },
        },
    },
    {
        type: "function",
        function: {
            name: "canvas_update_node",
            description: "Update allowed presentation fields of one existing canvas node: title or position. Does not change the asset or model parameters.",
            parameters: { type: "object", properties: { nodeId: { type: "string" }, title: { type: "string" }, position: { type: "object", properties: { x: { type: "number" }, y: { type: "number" } }, required: ["x", "y"] } }, required: ["nodeId"], additionalProperties: false },
        },
    },
];

const ASSISTANT_NATIVE_TOOL_DESCRIPTIONS = {
    wujie_generate_image: "在当前画布用无界原生流程生成图片：实时预览、进度步数与结果节点由画布原生处理。参数同网关注入的工具；返回结果节点 nodeId 和图片信息。不要用文件路径代替结果节点。",
    wujie_edit_image: "在当前画布用无界原生流程修改图片。images 必须是按图1、图2…顺序排列的画布节点引用字符串 node:<nodeId>；结果节点会自动连回这些引用节点。返回结果节点 nodeId 和图片信息。",
    wujie_generate_video: "在当前画布用无界原生流程生成视频：实时预览、进度步数和结果节点由画布原生处理。images/videos/audios 使用 node:<nodeId> 引用；调用会等待生成完成后返回结果节点 nodeId、时长与尺寸。忽略 waitSeconds，不要调用 wujie_video_status。",
};

function assistantNativeToolParameters(name, parameters) {
    if (name !== "wujie_edit_image" && name !== "wujie_generate_video") return parameters;
    try {
        const clone = JSON.parse(JSON.stringify(parameters && typeof parameters === "object" ? parameters : { type: "object", properties: {} }));
        const props = clone && clone.properties;
        if (props && props.images) props.images.description = "画布图片节点引用数组（字符串 node:<nodeId>），按图1、图2…顺序；不要传本地文件路径。";
        if (props && props.videos) props.videos.description = "画布视频节点引用数组（node:<nodeId>），最多 1 个。";
        if (props && props.audios) props.audios.description = "画布音频节点引用数组（node:<nodeId>），最多 2 个。";
        if (props && props.waitSeconds) props.waitSeconds.description = "忽略：原生画布调用会等待生成完成。";
        return clone;
    } catch (error) {
        return parameters;
    }
}

function assistantBuildTools(remoteTools) {
    const list = ASSISTANT_CLIENT_TOOLS.map((tool) => ({ ...tool, function: { ...tool.function } }));
    for (const tool of Array.isArray(remoteTools) ? remoteTools : []) {
        if (!tool || typeof tool.name !== "string" || !tool.name) continue;
        const description = ASSISTANT_NATIVE_TOOL_DESCRIPTIONS[tool.name] || tool.description;
        list.push({
            type: "function",
            function: {
                name: tool.name,
                description: String(description || "").slice(0, 1500),
                parameters: assistantNativeToolParameters(tool.name, tool.parameters && typeof tool.parameters === "object" ? tool.parameters : { type: "object", properties: {} }),
            },
        });
    }
    return list;
}

function assistantCurrentProjectId() {
    try {
        const match = /\/canvas\/([^/?#]+)/.exec(window.location.pathname || "");
        return match ? decodeURIComponent(match[1]) : "";
    } catch { return ""; }
}

function assistantCanvasState(host, args = {}) {
    if (!host || typeof host.getNodes !== "function") return { ok: false, error: "画布尚未就绪" };
    const limit = Math.max(1, Math.min(200, Number(args.limit) || 80));
    let selectedIds = [];
    try { selectedIds = (typeof host.getSelectedNodes === "function" ? host.getSelectedNodes() || [] : []).map((node) => node && node.id).filter(Boolean); } catch {}
    let connections = [];
    try { connections = typeof host.getConnections === "function" ? host.getConnections() || [] : []; } catch {}
    let all = [];
    try { all = host.getNodes() || []; } catch {}
    const nodes = all.slice(0, limit).map((node) => {
        const md = node.metadata && typeof node.metadata === "object" ? node.metadata : {};
        const item = {
            id: String(node.id || ""), type: String(node.type || ""), title: String(node.title || ""),
            x: Math.round(Number(node.position?.x) || 0), y: Math.round(Number(node.position?.y) || 0),
            width: Math.round(Number(node.width) || 0), height: Math.round(Number(node.height) || 0),
            selected: selectedIds.includes(node.id), status: String(md.status || ""),
        };
        if (args.includeText === true) {
            if (typeof md.prompt === "string" && md.prompt) item.prompt = md.prompt.slice(0, 400);
            if (typeof md.model === "string" && md.model) item.model = md.model;
        }
        return item;
    }).filter((node) => node.id);
    return { ok: true, projectId: assistantCurrentProjectId(), totalNodes: all.length, selectedIds, connectionCount: connections.length, nodes };
}

function assistantApplyPatch(host, node, patch) {
    if (typeof host.updateNode === "function") return host.updateNode(node.id, patch);
    if (typeof host.applyOps === "function") return host.applyOps([{ type: "update_node", id: node.id, patch }]);
    throw new Error("画布不支持更新节点");
}

function assistantArrangeNodes(host, args = {}) {
    if (!host || typeof host.getNodes !== "function") return { ok: false, error: "画布尚未就绪" };
    const all = (host.getNodes() || []).filter((node) => node && node.id);
    const wanted = Array.isArray(args.nodeIds) && args.nodeIds.length ? new Set(args.nodeIds.map(String)) : null;
    const chosen = all.filter((node) => !wanted || wanted.has(String(node.id))).slice(0, 200);
    if (!chosen.length) return { ok: false, error: "没有找到可整理的节点" };
    chosen.sort((a, b) => (Number(a.position?.y) || 0) - (Number(b.position?.y) || 0) || (Number(a.position?.x) || 0) - (Number(b.position?.x) || 0));
    const columns = Math.max(1, Math.min(12, Math.round(Number(args.columns) || 4)));
    const gapX = Math.max(16, Number.isFinite(Number(args.gapX)) ? Number(args.gapX) : 72);
    const gapY = Math.max(16, Number.isFinite(Number(args.gapY)) ? Number(args.gapY) : 72);
    const maxW = Math.max(...chosen.map((node) => Number(node.width) || 240));
    const maxH = Math.max(...chosen.map((node) => Number(node.height) || 240));
    const startX = Number.isFinite(Number(args.startX)) ? Number(args.startX) : Math.min(...chosen.map((node) => Number(node.position?.x) || 0));
    const startY = Number.isFinite(Number(args.startY)) ? Number(args.startY) : Math.min(...chosen.map((node) => Number(node.position?.y) || 0));
    const ops = chosen.map((node, index) => ({ type: "update_node", id: node.id, patch: { position: { x: Math.round(startX + (index % columns) * (maxW + gapX)), y: Math.round(startY + Math.floor(index / columns) * (maxH + gapY)) } } }));
    if (typeof host.applyOps === "function") host.applyOps(ops);
    else for (let i = 0; i < chosen.length; i++) assistantApplyPatch(host, chosen[i], ops[i].patch);
    return { ok: true, moved: chosen.length, columns, gapX, gapY, startX: Math.round(startX), startY: Math.round(startY) };
}

function assistantUpdateNode(host, args = {}) {
    if (!host || !args.nodeId) return { ok: false, error: "缺少 nodeId" };
    const node = typeof host.getNode === "function" ? host.getNode(args.nodeId) : (host.getNodes?.() || []).find((item) => item.id === args.nodeId);
    if (!node) return { ok: false, error: "节点不存在：" + args.nodeId };
    const patch = {};
    if (typeof args.title === "string" && args.title.trim()) patch.title = args.title.trim();
    if (args.position && Number.isFinite(Number(args.position.x)) && Number.isFinite(Number(args.position.y))) patch.position = { x: Number(args.position.x), y: Number(args.position.y) };
    if (!Object.keys(patch).length) return { ok: false, error: "没有可更新的字段（支持 title、position）" };
    assistantApplyPatch(host, node, patch);
    return { ok: true, nodeId: node.id, updated: Object.keys(patch) };
}

function assistantOpenCanvasDb() {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open("infinite-canvas");
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error || new Error("无法打开画布数据库"));
    });
}
function assistantIdbGet(db, store, key) {
    return new Promise((resolve, reject) => {
        const request = db.transaction(store, "readonly").objectStore(store).get(key);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error || new Error("读取素材失败"));
    });
}
function assistantIdbKeys(db, store) {
    return new Promise((resolve, reject) => {
        const request = db.transaction(store, "readonly").objectStore(store).getAllKeys();
        request.onsuccess = () => resolve(request.result || []);
        request.onerror = () => reject(request.error || new Error("读取素材索引失败"));
    });
}
function assistantBlobToBase64(blob) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || "").replace(/^data:[^,]*,/, ""));
        reader.onerror = () => reject(reader.error || new Error("读取素材失败"));
        reader.readAsDataURL(blob);
    });
}
async function assistantReadNodeFile(node) {
    const md = node && node.metadata && typeof node.metadata === "object" ? node.metadata : {};
    const storageKey = typeof md.storageKey === "string" ? md.storageKey : "";
    let db;
    try {
        db = await assistantOpenCanvasDb();
        if (storageKey && db.objectStoreNames.contains("image_files") || db.objectStoreNames.contains("media_files")) {
            const storeName = /^(video|audio):/.test(storageKey) ? "media_files" : "image_files";
            if (db.objectStoreNames.contains(storeName)) {
                const shortKey = storageKey.includes(":") ? storageKey.slice(storageKey.indexOf(":") + 1) : storageKey;
                let value = null;
                try { value = await assistantIdbGet(db, storeName, storageKey); } catch {}
                if (!(value instanceof Blob)) {
                    const keys = await assistantIdbKeys(db, storeName);
                    const key = keys.find((item) => String(item) === storageKey || String(item) === shortKey || String(item).endsWith(shortKey));
                    if (key !== undefined) value = await assistantIdbGet(db, storeName, key);
                }
                if (value instanceof Blob) return value;
            }
        }
    } catch {} finally { try { if (db) db.close(); } catch {} }
    const candidates = [md.content, md.url, md.imageUrl, md.previewUrl, ...(Array.isArray(md.images) ? md.images.map((img) => img && (img.url || img.src || img)) : [])];
    for (const candidate of candidates) {
        if (typeof candidate === "string" && /^(blob:|data:|https?:)/.test(candidate)) {
            try { const response = await fetch(candidate); if (response.ok) return await response.blob(); } catch {}
        }
    }
    return null;
}

function assistantVideoFrameThumbnail(url) {
    return new Promise((resolve) => {
        const video = document.createElement("video");
        let settled = false;
        let timer = null;
        const finish = (result) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            try { video.pause(); } catch {}
            try { video.removeAttribute("src"); video.load(); } catch {}
            resolve(result);
        };
        const capture = () => {
            try {
                if (!video.videoWidth || !video.videoHeight) return finish(null);
                const width = 240;
                const height = Math.max(1, Math.round(width * video.videoHeight / video.videoWidth));
                const canvas = document.createElement("canvas");
                canvas.width = width;
                canvas.height = height;
                canvas.getContext("2d").drawImage(video, 0, 0, width, height);
                finish(canvas.toDataURL("image/jpeg", 0.74));
            } catch {
                finish(null);
            }
        };
        timer = setTimeout(() => finish(null), 5000);
        video.muted = true;
        video.playsInline = true;
        video.preload = "auto";
        video.addEventListener("loadeddata", () => {
            try {
                if (Number.isFinite(video.duration) && video.duration > 0.25) {
                    video.currentTime = Math.min(0.3, video.duration / 10);
                } else {
                    capture();
                }
            } catch {
                capture();
            }
        }, { once: true });
        video.addEventListener("seeked", capture, { once: true });
        video.addEventListener("error", () => finish(null), { once: true });
        video.src = url;
        try { video.load(); } catch {}
    });
}

async function assistantRefThumbnail(node) {
    if (!node || (node.type !== "image" && node.type !== "video")) return null;
    let blob = null;
    try { blob = await assistantReadNodeFile(node); } catch {}
    if (blob) {
        const url = URL.createObjectURL(blob);
        const isVideo = node.type === "video" || /^video\//i.test(String(blob.type || ""));
        if (isVideo) {
            const frame = await assistantVideoFrameThumbnail(url);
            if (frame) {
                try { URL.revokeObjectURL(url); } catch {}
                return { url: frame, kind: "image", owned: false };
            }
        }
        return { url, kind: isVideo ? "video" : "image", owned: true };
    }
    const md = node.metadata && typeof node.metadata === "object" ? node.metadata : {};
    const pick = (values) => values.find((value) => typeof value === "string" && /^(blob:|data:|https?:)/i.test(value));
    const direct = node.type === "video"
        ? pick([md.poster, md.thumbnail, md.previewUrl, md.preview, md.cover, md.content, md.url])
        : pick([md.thumbnail, md.previewUrl, md.preview, md.content, md.url, md.imageUrl]);
    if (!direct) return null;
    const imageLike = /^data:image\//i.test(direct) || /\.(png|jpe?g|webp|gif)(\?|$)/i.test(direct);
    return { url: direct, kind: node.type === "video" && !imageLike ? "video" : "image", owned: false };
}

async function assistantResolveToolArgs(value, host, signal, referencedNodeIds) {
    if (signal && signal.aborted) throw new DOMException("Aborted", "AbortError");
    if (Array.isArray(value)) return Promise.all(value.map((item) => assistantResolveToolArgs(item, host, signal, referencedNodeIds)));
    if (value && typeof value === "object") {
        const out = {};
        for (const [key, child] of Object.entries(value)) out[key] = await assistantResolveToolArgs(child, host, signal, referencedNodeIds);
        return out;
    }
    if (typeof value === "string" && value.startsWith("node:")) {
        const nodeId = value.slice(5).trim();
        const node = host && typeof host.getNode === "function" ? host.getNode(nodeId) : (host?.getNodes?.() || []).find((item) => item.id === nodeId);
        if (!node) throw new Error("找不到画布节点：" + nodeId);
        if (Array.isArray(referencedNodeIds) && nodeId) referencedNodeIds.push(nodeId);
        const file = await assistantReadNodeFile(node);
        if (!file) throw new Error("无法从画布缓存读取节点素材：" + (node.title || nodeId));
        const dataBase64 = await assistantBlobToBase64(file);
        const response = await api("/api/plugins/canvas-agent/assistant/materialize", {
            method: "POST", headers: { "content-type": "application/json" }, signal,
            body: JSON.stringify({ nodeId, title: node.title || nodeId, fileName: file.name || "", mime: file.type || "application/octet-stream", dataBase64 }),
        });
        const body = await response.json().catch(() => null);
        if (!body || body.ok !== true || typeof body.path !== "string") throw new Error((body && body.error) || "准备画布素材失败");
        return body.path;
    }
    return value;
}

let assistantNativeModelsCache = null;

async function assistantNativeModelMap(signal) {
    if (assistantNativeModelsCache && Date.now() - assistantNativeModelsCache.at < 30000) return assistantNativeModelsCache.map;
    try {
        const response = await api("/v1/models", { signal });
        if (response.ok) {
            const body = await response.json().catch(() => null);
            const items = Array.isArray(body && body.data) ? body.data : Array.isArray(body && body.models) ? body.models : [];
            const map = new Map();
            for (const item of items) {
                if (!item || typeof item.id !== "string") continue;
                map.set(item.id, item.metadata && typeof item.metadata === "object" ? item.metadata : {});
            }
            if (map.size) {
                assistantNativeModelsCache = { at: Date.now(), map };
                return map;
            }
        }
    } catch (error) {
        if (signal && signal.aborted) throw error;
    }
    return assistantNativeModelsCache ? assistantNativeModelsCache.map : new Map();
}

async function assistantNativeImageMode(name, args, signal) {
    const requested = typeof args.mode === "string" ? args.mode.trim() : "";
    if (requested) return requested;
    const meta = (await assistantNativeModelMap(signal)).get(String(args.model || "").trim()) || {};
    const variants = Array.isArray(meta.variantModes) ? meta.variantModes.map(String).filter(Boolean) : [];
    if (name === "wujie_edit_image") {
        if (variants.includes("edit")) return "edit";
        const fallback = variants.find((key) => !["t2i", "txt2img", "text2img", "generate"].includes(key));
        if (fallback) return fallback;
        if (!variants.length) return " ";
        throw new Error(`模型 ${args.model} 只有 ${variants.join(", ")} 模式，不能确定编辑模式；请明确传 mode（如 "edit"）。`);
    }
    if (!variants.length) return " ";
    if (variants.includes("t2i")) return "t2i";
    if (meta.defaultMode && variants.includes(String(meta.defaultMode))) return String(meta.defaultMode);
    return variants[0];
}

async function assistantNativeVideoMode(args, signal) {
    const requested = typeof args.mode === "string" ? args.mode.trim() : "";
    if (["text", "frames", "reference"].includes(requested)) return requested;
    const meta = (await assistantNativeModelMap(signal)).get(String(args.model || "").trim()) || {};
    const panelModes = (meta.videoPanel && Array.isArray(meta.videoPanel.modes) ? meta.videoPanel.modes : [])
        .map((item) => typeof item === "string" ? item : item && (item.value || item.key))
        .filter(Boolean)
        .map(String);
    const variants = Array.isArray(meta.variantModes) ? meta.variantModes.map(String).filter(Boolean) : [];
    const hasImages = Array.isArray(args.images) && args.images.length > 0;
    const hasOther = (Array.isArray(args.videos) && args.videos.length > 0) || (Array.isArray(args.audios) && args.audios.length > 0);
    const allowed = panelModes.length ? panelModes : ["text", "frames", "reference"];
    let selected = "";
    if (hasOther) {
        if (allowed.includes("reference")) selected = "reference";
    } else if (hasImages) {
        if (allowed.includes("reference")) selected = "reference";
        else if (allowed.includes("frames")) selected = "frames";
    } else if (allowed.includes("text")) {
        selected = "text";
    } else if (allowed.includes("reference")) {
        selected = "reference";
    } else {
        selected = allowed[0] || "";
    }
    if (selected) return selected;
    if (variants.length) return variants[0];
    return hasImages || hasOther ? "reference" : "text";
}

function assistantNativeNodeHasContent(node, expectedType) {
    const md = node && node.metadata ? node.metadata : {};
    if (expectedType === "image") {
        if (typeof md.content === "string" && md.content) return true;
        return Array.isArray(md.images) && md.images.some((item) => item && typeof item.content === "string" && item.content);
    }
    return typeof md.content === "string" && Boolean(md.content);
}

function assistantNativeRefs(host, values, expectedType, label, maxCount) {
    const list = Array.isArray(values) ? values : values === undefined || values === null ? [] : [values];
    if (list.length > maxCount) throw new Error(`${label}最多支持 ${maxCount} 个`);
    const typeName = expectedType === "image" ? "图片" : expectedType === "video" ? "视频" : "音频";
    const out = [];
    const seen = new Set();
    for (const entry of list) {
        if (typeof entry !== "string" || !entry.trim().startsWith("node:")) {
            throw new Error(`${label}需要使用画布节点引用（node:<nodeId>），收到：${typeof entry === "string" ? entry.slice(0, 80) : typeof entry}`);
        }
        const nodeId = entry.trim().slice(5).trim();
        if (!nodeId) throw new Error(`${label}缺少节点 ID`);
        if (seen.has(nodeId)) continue;
        const node = typeof host.getNode === "function" ? host.getNode(nodeId) : null;
        if (!node) throw new Error(`找不到画布节点：${nodeId}`);
        if (node.type !== expectedType) throw new Error(`节点「${node.title || nodeId}」不是${typeName}节点`);
        if (!assistantNativeNodeHasContent(node, expectedType)) throw new Error(`节点「${node.title || nodeId}」没有可用${typeName}素材`);
        seen.add(nodeId);
        out.push(nodeId);
    }
    return out;
}

function assistantNativeParams(args) {
    const input = args.params && typeof args.params === "object" && !Array.isArray(args.params) ? args.params : {};
    const params = { ...input };
    if (Array.isArray(args.loras) && args.loras.length) params.loras = args.loras;
    return params;
}

function assistantNativeApplySeed(metadata, params) {
    if (params && Object.prototype.hasOwnProperty.call(params, "seed")) {
        const raw = params.seed;
        if (raw !== undefined && raw !== null && String(raw).trim() !== "") {
            metadata.seed = String(raw).trim();
            metadata.seedFixed = "true";
        }
    }
}

function assistantNativeTruthyFlag(value) {
    if (typeof value === "boolean") return value;
    if (typeof value === "number") return value !== 0;
    if (typeof value === "string") {
        const text = value.trim().toLowerCase();
        if (["true", "1", "yes", "on"].includes(text)) return true;
        if (["false", "0", "no", "off"].includes(text)) return false;
    }
    return undefined;
}

function assistantNativeParsedDims(text) {
    const match = /^(\d{1,5})\s*[x:]\s*(\d{1,5})$/i.exec(String(text || "").trim());
    if (!match) return null;
    const width = Number(match[1]);
    const height = Number(match[2]);
    return width > 0 && height > 0 ? { width, height } : null;
}

function assistantNativeNodeDimensions(host, refs, sizeText, fallbackWidth, fallbackHeight, maxWidth, maxHeight) {
    let width = 0;
    let height = 0;
    const parsed = assistantNativeParsedDims(sizeText);
    if (parsed) {
        width = parsed.width;
        height = parsed.height;
    }
    if ((!width || !height) && Array.isArray(refs) && refs.length) {
        const source = typeof host.getNode === "function" ? host.getNode(refs[0]) : null;
        if (source) {
            const md = source.metadata || {};
            width = Number(md.naturalWidth) || Number(md.width) || Number(source.width) || 0;
            height = Number(md.naturalHeight) || Number(md.height) || Number(source.height) || 0;
        }
    }
    if (!width || !height) return { width: fallbackWidth, height: fallbackHeight };
    return fitWithin(width, height, maxWidth, maxHeight);
}

function assistantNativeNewNodeId(host, prefix) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
        const id = `assistant-${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
        let exists = false;
        try { exists = typeof host.getNode === "function" && Boolean(host.getNode(id)); } catch (error) { exists = false; }
        if (!exists) return id;
    }
    return `assistant-${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function assistantNativeAbortError() {
    try { return new DOMException("Aborted", "AbortError"); }
    catch (error) { const fallback = new Error("Aborted"); fallback.name = "AbortError"; return fallback; }
}

function assistantNativeImageResult(node, model, mode, requestedCount) {
    const md = node && node.metadata ? node.metadata : {};
    const entries = Array.isArray(md.images) && md.images.length
        ? md.images
        : [{ id: "", status: md.content ? "success" : "", content: md.content, naturalWidth: md.naturalWidth, naturalHeight: md.naturalHeight, bytes: md.bytes, mimeType: md.mimeType }];
    const successes = [];
    const failures = [];
    entries.forEach((item, index) => {
        if (!item) return;
        if (item.status === "error") {
            failures.push({ index, error: String(item.errorDetails || "生成失败") });
            return;
        }
        if (typeof item.content === "string" && item.content) {
            successes.push({ index, id: String(item.id || ""), width: Number(item.naturalWidth) || undefined, height: Number(item.naturalHeight) || undefined, bytes: Number(item.bytes) || undefined, mimeType: item.mimeType || undefined });
        }
    });
    const primaryId = String(md.primaryImageId || (successes[0] && successes[0].id) || "");
    const images = successes.map((item, index) => ({
        index,
        imageId: item.id,
        primary: primaryId ? item.id === primaryId : index === 0,
        width: item.width,
        height: item.height,
        bytes: item.bytes,
        mimeType: item.mimeType,
    }));
    const result = {
        ok: true,
        nodeId: node.id,
        title: String(node.title || ""),
        model: String(md.model || model || ""),
        mode: String(md.imageMode !== undefined ? md.imageMode : mode || "").trim(),
        requestedCount: Math.max(1, Number(requestedCount) || images.length),
        imageCount: images.length,
        images,
    };
    if (failures.length) {
        result.failedCount = failures.length;
        result.failures = failures;
    }
    return result;
}

function assistantNativeVideoResult(node, model, mode) {
    const md = node && node.metadata ? node.metadata : {};
    return {
        ok: true,
        nodeId: node.id,
        title: String(node.title || ""),
        status: "completed",
        model: String(md.model || model || ""),
        mode: String(md.videoMode || mode || "").trim(),
        videoTaskId: md.videoTaskId || undefined,
        width: Number(md.naturalWidth) || undefined,
        height: Number(md.naturalHeight) || undefined,
        durationMs: md.durationMs === undefined ? undefined : Number(md.durationMs),
        bytes: md.bytes === undefined ? undefined : Number(md.bytes),
        mimeType: md.mimeType || undefined,
    };
}

async function assistantRunNativeGeneration(host, name, args, signal) {
    if (!host || typeof host.getNode !== "function" || typeof host.applyOps !== "function" || typeof host.generateNode !== "function") {
        throw new Error("当前画布版本不支持原生生成接口（host.generateNode），无法在画布内执行该技能");
    }
    if (signal && signal.aborted) throw assistantNativeAbortError();
    const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
    const model = typeof args.model === "string" ? args.model.trim() : "";
    if (!model) throw new Error("缺少 model");
    if (!prompt) throw new Error("缺少 prompt");
    const isVideo = name === "wujie_generate_video";
    const nodeKind = isVideo ? "video" : "image";
    let metadata;
    let refs = [];
    let mode = "";
    let dims;
    let requestedCount = 1;

    if (isVideo) {
        const images = assistantNativeRefs(host, args.images, "image", "参考图片", 8);
        const videos = assistantNativeRefs(host, args.videos, "video", "参考视频", 1);
        const audios = assistantNativeRefs(host, args.audios, "audio", "参考音频", 2);
        refs = [...images, ...videos, ...audios];
        const params = assistantNativeParams(args);
        mode = await assistantNativeVideoMode(args, signal);
        metadata = { prompt, model, videoMode: mode, params };
        if (args.seconds !== undefined && args.seconds !== null && Number.isFinite(Number(args.seconds))) metadata.seconds = String(Number(args.seconds));
        const sizeText = typeof args.size === "string" && args.size.trim()
            ? args.size.trim()
            : typeof args.ratio === "string" && args.ratio.trim() ? args.ratio.trim() : "";
        if (sizeText) metadata.size = sizeText;
        if (typeof args.resolution_name === "string" && args.resolution_name.trim()) metadata.vquality = args.resolution_name.trim();
        if (typeof args.interpolation === "string" && args.interpolation.trim()) metadata.videoInterpolation = args.interpolation.trim();
        if (typeof params.frameMode === "string" && ["first", "last", "both"].includes(params.frameMode.trim())) metadata.frameMode = params.frameMode.trim();
        const audioFlag = assistantNativeTruthyFlag(params.generateAudio);
        if (audioFlag !== undefined) metadata.generateAudio = String(audioFlag);
        const watermarkFlag = assistantNativeTruthyFlag(params.watermark);
        if (watermarkFlag !== undefined) metadata.watermark = String(watermarkFlag);
        assistantNativeApplySeed(metadata, params);
        dims = assistantNativeNodeDimensions(host, refs, sizeText, 480, 270, 480, 320);
    } else if (name === "wujie_edit_image") {
        refs = assistantNativeRefs(host, args.images, "image", "参考图片", 8);
        if (!refs.length) throw new Error("缺少参考图：请用 @ 引用画布图片，并作为 node:<nodeId> 传入 images");
        const params = assistantNativeParams(args);
        mode = await assistantNativeImageMode(name, args, signal);
        requestedCount = Math.max(1, Math.min(15, Math.round(Number(args.n) || 1)));
        metadata = { prompt, model, imageMode: mode, count: String(requestedCount), params };
        if (typeof args.size === "string" && args.size.trim()) metadata.size = args.size.trim();
        if (typeof args.background === "string" && args.background.trim()) metadata.background = args.background.trim();
        if (typeof args.quality === "string" && args.quality.trim()) metadata.quality = args.quality.trim();
        assistantNativeApplySeed(metadata, params);
        dims = assistantNativeNodeDimensions(host, refs, args.size, 420, 420, 420, 420);
    } else {
        const params = assistantNativeParams(args);
        mode = await assistantNativeImageMode(name, args, signal);
        requestedCount = Math.max(1, Math.min(15, Math.round(Number(args.n) || 1)));
        metadata = { prompt, model, imageMode: mode, count: String(requestedCount), params };
        if (typeof args.size === "string" && args.size.trim()) metadata.size = args.size.trim();
        if (typeof args.background === "string" && args.background.trim()) metadata.background = args.background.trim();
        if (typeof args.quality === "string" && args.quality.trim()) metadata.quality = args.quality.trim();
        assistantNativeApplySeed(metadata, params);
        dims = assistantNativeNodeDimensions(host, [], args.size, 420, 420, 420, 420);
    }

    const targetId = assistantNativeNewNodeId(host, isVideo ? "video" : "img");
    const title = prompt.slice(0, 32) || (isVideo ? "AI 视频" : "AI 图片");
    const ops = [{ type: "add_node", id: targetId, nodeType: nodeKind, title, width: dims.width, height: dims.height, metadata }];
    for (const sourceId of refs) ops.push({ type: "connect_nodes", fromNodeId: sourceId, toNodeId: targetId });
    try {
        host.applyOps(ops);
    } catch (error) {
        throw new Error("创建原生生成节点失败：" + (error && error.message ? error.message : String(error)));
    }

    let generationSettled = false;
    let generationError = null;
    let generationSettledAt = 0;
    const generation = Promise.resolve().then(
        () => host.generateNode(targetId, nodeKind, prompt)
    ).then(
        () => { generationSettled = true; generationSettledAt = Date.now(); },
        (error) => { generationSettled = true; generationSettledAt = Date.now(); generationError = error; }
    );
    const onAbort = () => {
        try { if (typeof host.stopGeneration === "function") host.stopGeneration(targetId); } catch (error) { /* ignore */ }
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    const startedAt = Date.now();
    const timeoutMs = isVideo ? 60 * 60 * 1000 : 20 * 60 * 1000;
    let node = null;
    let sawLoading = false;
    try {
        for (;;) {
            if (signal && signal.aborted) throw assistantNativeAbortError();
            node = host.getNode(targetId);
            const status = node && node.metadata ? String(node.metadata.status || "") : "";
            if (status === "loading") sawLoading = true;
            if (status === "success" || status === "error") break;
            if (Date.now() - startedAt > timeoutMs) {
                throw new Error(`等待原生${isVideo ? "视频" : "图片"}生成超时`);
            }
            if (generationSettled) {
                if (generationError) {
                    if (Date.now() - generationSettledAt > 1200) throw generationError;
                } else if (!sawLoading && Date.now() - generationSettledAt > 1500) {
                    try { host.applyOps([{ type: "delete_node", ids: [targetId] }]); } catch (error) { /* ignore */ }
                    throw new Error("原生生成未启动：请确认模型可用、配置完整后重试");
                }
            }
            await new Promise((resolve) => setTimeout(resolve, 200));
        }
    } finally {
        if (signal) signal.removeEventListener("abort", onAbort);
    }
    node = host.getNode(targetId) || node;
    if (!node) throw new Error("原生生成结束后找不到结果节点");
    const finalStatus = String(node.metadata && node.metadata.status || "");
    if (finalStatus !== "success") throw new Error(String(node.metadata && node.metadata.errorDetails || "原生生成失败"));
    return isVideo ? assistantNativeVideoResult(node, model, mode) : assistantNativeImageResult(node, model, mode, requestedCount);
}

async function assistantExecuteTool(name, args, host, signal) {
    if (name === "canvas_get_state") return assistantCanvasState(host, args);
    if (name === "canvas_arrange_nodes") return assistantArrangeNodes(host, args);
    if (name === "canvas_update_node") return assistantUpdateNode(host, args);
    if (name === "wujie_generate_image" || name === "wujie_edit_image" || name === "wujie_generate_video") {
        return await assistantRunNativeGeneration(host, name, args || {}, signal);
    }
    if (typeof name === "string" && name.startsWith("wujie_")) {
        const referencedNodeIds = [];
        const resolved = await assistantResolveToolArgs(args || {}, host, signal, referencedNodeIds);
        const sourceNodeIds = Array.from(new Set(referencedNodeIds)).slice(0, 16);
        const response = await api("/api/plugins/canvas-agent/tools/execute", {
            method: "POST", headers: { "content-type": "application/json", "x-canvas-agent-worker-id": workerId() }, signal,
            body: JSON.stringify({ tool: name, args: resolved, ...(sourceNodeIds.length ? { sourceNodeIds } : {}) }),
        });
        const body = await response.json().catch(() => null);
        if (!body || body.ok !== true) throw new Error((body && body.error) || ("工具调用失败（HTTP " + response.status + "）"));
        return body.result === undefined ? body : body.result;
    }
    throw new Error("未知工具：" + name);
}

function installAssistantStyle() {
    if (typeof document === "undefined") return () => {};
    const id = "canvas-agent-assistant-style";
    let style = document.getElementById(id);
    if (!style) {
        style = document.createElement("style");
        style.id = id;
        style.textContent = [
            'button[aria-label="打开 AI 助手"], button[title="打开 AI 助手"],',
            'button[aria-label="Open AI assistant"], button[title="Open AI assistant"],',
            'div.fixed:has(> button[aria-label="打开 AI 助手"]), div.fixed:has(> button[title="打开 AI 助手"]) { display: none !important; }',
        ].join("\n");
        document.head.appendChild(style);
    }
    return () => { try { style.remove(); } catch {} };
}

async function assistantDshConfig() {
    try {
        const response = await fetch(window.location.origin + "/__assistant/config", {
            cache: "no-store", headers: { accept: "application/json" },
        });
        if (!response.ok) return null;
        const type = String(response.headers.get("content-type") || "");
        if (!type.includes("json")) return null;
        const body = await response.json();
        if (body && body.ok === true && body.mode === "dsh" && body.model) return body;
    } catch {}
    return null;
}

const ASSISTANT_WIDTH_KEY = "canvas-agent-assistant-width";
const ASSISTANT_DEFAULT_WIDTH = 420;
const ASSISTANT_MIN_WIDTH = 320;
const ASSISTANT_MAX_WIDTH = 960;
function assistantMaxPanelWidth() {
    try {
        return Math.max(ASSISTANT_MIN_WIDTH, Math.min(ASSISTANT_MAX_WIDTH, Math.floor(window.innerWidth * 0.92)));
    } catch {
        return ASSISTANT_MAX_WIDTH;
    }
}
function assistantClampPanelWidth(width) {
    const numeric = Number(width);
    const max = assistantMaxPanelWidth();
    return Math.max(ASSISTANT_MIN_WIDTH, Math.min(Number.isFinite(numeric) ? numeric : ASSISTANT_DEFAULT_WIDTH, max));
}
function assistantStoredPanelWidth() {
    try {
        const stored = Number(window.localStorage.getItem(ASSISTANT_WIDTH_KEY));
        if (Number.isFinite(stored) && stored > 0) return assistantClampPanelWidth(stored);
    } catch {}
    return ASSISTANT_DEFAULT_WIDTH;
}

const ASSISTANT_SESSION_PREFIX = "canvas-agent-assistant-session-v1:";
function assistantSessionKey() {
    return ASSISTANT_SESSION_PREFIX + (assistantCurrentProjectId() || "unknown");
}
function assistantSafeTranscript(transcript) {
    return (Array.isArray(transcript) ? transcript : [])
        .filter((item) => item && typeof item === "object" && typeof item.role === "string" && typeof item.content === "string")
        .slice(-200)
        .map((item) => ({ role: item.role, content: item.content }));
}
function assistantCompactHistory(history) {
    const list = [];
    for (const item of Array.isArray(history) ? history : []) {
        if (!item || typeof item !== "object" || typeof item.role !== "string") continue;
        if (!["user", "assistant", "tool"].includes(item.role)) continue;
        list.push(item);
    }
    // Drop a dangling assistant tool-call turn when a page refresh interrupted
    // the tool loop before every requested tool result was recorded.
    for (let index = list.length - 1; index >= 0; index -= 1) {
        const message = list[index];
        if (message.role !== "assistant" || !Array.isArray(message.tool_calls) || message.tool_calls.length === 0) continue;
        const expected = new Set(message.tool_calls.map((call) => String(call && call.id || "")).filter(Boolean));
        const answered = new Set();
        for (let next = index + 1; next < list.length; next += 1) {
            const candidate = list[next];
            if (candidate.role === "tool" && candidate.tool_call_id) answered.add(String(candidate.tool_call_id));
        }
        let complete = true;
        for (const id of expected) {
            if (!answered.has(id)) { complete = false; break; }
        }
        if (!complete) {
            list.splice(index);
            break;
        }
    }
    let kept = list.slice(-160);
    while (kept.length && kept[0].role === "tool") kept = kept.slice(1);
    while (kept.length > 100 || (kept.length > 0 && JSON.stringify(kept).length > 2500000)) {
        kept = kept.slice(1);
        while (kept.length && kept[0].role === "tool") kept = kept.slice(1);
    }
    return kept;
}
function assistantLoadSession() {
    try {
        const raw = window.sessionStorage.getItem(assistantSessionKey());
        if (!raw) return {};
        const data = JSON.parse(raw);
        return data && typeof data === "object" ? data : {};
    } catch {
        return {};
    }
}
function assistantSaveSession(snapshot) {
    try {
        window.sessionStorage.setItem(assistantSessionKey(), JSON.stringify(snapshot));
    } catch {}
}

function AssistantOverlay({ host, snapshot }) {
    const runtime = getRuntime();
    const React = runtime.React;
    const createPortal = runtime.createPortal;
    const h = React.createElement;
    const initialSession = React.useMemo(() => assistantLoadSession(), []);
    const initialHistory = React.useMemo(() => assistantCompactHistory(initialSession.history), [initialSession]);
    const initialDshSelection = React.useMemo(() => {
        const value = initialSession.dshSelected;
        if (!value || typeof value !== "object" || !value.provider || !value.model) return null;
        return { provider: String(value.provider), model: String(value.model), name: String(value.name || value.model) };
    }, [initialSession]);
    const initialPendingSkill = React.useMemo(() => {
        const id = String(initialSession.pendingSkillId || "");
        return ASSISTANT_SKILLS.find((skill) => skill.id === id && skill.id !== "arrange") || null;
    }, [initialSession]);
    const initialRefs = React.useMemo(() => {
        const list = Array.isArray(initialSession.refs) ? initialSession.refs : [];
        return list.filter((item) => item && typeof item === "object" && typeof item.nodeId === "string" && item.nodeId)
            .slice(-50)
            .map((item) => ({ nodeId: item.nodeId, title: String(item.title || item.nodeId), kind: String(item.kind || "image") }));
    }, [initialSession]);
    const [open, setOpen] = React.useState(() => initialSession.open === true);
    const [panelWidth, setPanelWidth] = React.useState(assistantStoredPanelWidth);
    const [config, setConfig] = React.useState(null);
    const [dsh, setDsh] = React.useState(null);
    const [dshModels, setDshModels] = React.useState(null);
    const [dshModelsLoading, setDshModelsLoading] = React.useState(false);
    const [dshModelsError, setDshModelsError] = React.useState("");
    const [dshSelected, setDshSelected] = React.useState(() => initialDshSelection);
    const [refThumbs, setRefThumbs] = React.useState({});
    const [pickHint, setPickHint] = React.useState("");
    const [showSettings, setShowSettings] = React.useState(false);
    const [cfgForm, setCfgForm] = React.useState({ baseUrl: "https://api.openai.com/v1", model: "", apiKey: "" });
    const [input, setInput] = React.useState(() => typeof initialSession.input === "string" ? initialSession.input.slice(0, 20000) : "");
    const [transcript, setTranscript] = React.useState(() => assistantSafeTranscript(initialSession.transcript));
    const [busy, setBusy] = React.useState(false);
    const [status, setStatus] = React.useState("");
    const [panelError, setPanelError] = React.useState("");
    const [pickMode, setPickMode] = React.useState("");
    const [refs, setRefs] = React.useState(() => initialRefs);
    const [pendingSkill, setPendingSkill] = React.useState(() => initialPendingSkill);
    const [tools, setTools] = React.useState(null);
    const historyRef = React.useRef(initialHistory);
    const abortRef = React.useRef(null);
    const scrollRef = React.useRef(null);
    const rootRef = React.useRef(null);
    const inputRef = React.useRef(null);
    const dshRef = React.useRef(null);
    const dshModelsLoadingRef = React.useRef(false);
    const refThumbUrlsRef = React.useRef([]);
    const resizingRef = React.useRef(false);
    const resizeStartRef = React.useRef({ startX: 0, startWidth: ASSISTANT_DEFAULT_WIDTH });
    const C = ASSISTANT_AC;

    const loadConfig = async (autoSettings) => {
        try {
            const response = await api("/api/plugins/canvas-agent/assistant/config");
            const body = await response.json();
            if (dshRef.current) return null;
            if (body && body.ok) {
                setConfig(body);
                setCfgForm({ baseUrl: body.baseUrl || "https://api.openai.com/v1", model: body.model || "", apiKey: "" });
                if (autoSettings && (!body.hasKey || !body.model)) setShowSettings(true);
                return body;
            }
        } catch {}
        return null;
    };
    const loadTools = async () => {
        try {
            const response = await api("/api/plugins/canvas-agent/tools");
            const body = await response.json();
            const list = body && Array.isArray(body.tools) ? body.tools : [];
            setTools(list);
            return list;
        } catch { return tools || []; }
    };
    const loadDshModels = async () => {
        if (dshModelsLoadingRef.current) return;
        dshModelsLoadingRef.current = true;
        setDshModelsLoading(true);
        setDshModelsError("");
        try {
            const response = await fetch(window.location.origin + "/__assistant/models", {
                cache: "no-store", headers: { accept: "application/json" },
            });
            const type = String(response.headers.get("content-type") || "");
            const body = type.includes("json") ? await response.json().catch(() => null) : null;
            if (!response.ok || !body || body.ok !== true || !Array.isArray(body.models)) {
                throw new Error((body && body.error) || ("读取 DSH 模型列表失败（HTTP " + response.status + "）"));
            }
            setDshModels(body.models);
        } catch (error) {
            setDshModelsError(error && error.message ? error.message : String(error));
        } finally {
            dshModelsLoadingRef.current = false;
            setDshModelsLoading(false);
        }
    };
    const applyDshInfo = (info) => {
        if (!info) return;
        dshRef.current = info;
        setDsh(info);
        setConfig({ ok: true, baseUrl: "dsh", model: info.model, hasKey: true, keyHint: "", configured: true, provider: info.provider || "", fromDsh: true });
        setShowSettings(false);
    };
    React.useEffect(() => {
        let cancelled = false;
        (async () => {
            const info = await assistantDshConfig();
            if (cancelled) return;
            if (info) { applyDshInfo(info); return; }
            await loadConfig(false);
        })();
        void loadTools();
        return () => { cancelled = true; };
    }, []);
    React.useEffect(() => {
        if (!open || dsh) return undefined;
        let cancelled = false;
        (async () => {
            const info = await assistantDshConfig();
            if (cancelled) return;
            if (info) { applyDshInfo(info); return; }
            await loadConfig(true);
        })();
        return () => { cancelled = true; };
    }, [open, dsh]);
    React.useEffect(() => {
        if (!open || !dsh || dshModels !== null || dshModelsLoading || dshModelsError) return;
        void loadDshModels();
    }, [open, dsh, dshModels, dshModelsLoading, dshModelsError]);
    React.useEffect(() => {
        if (pickMode !== "pick") return undefined;
        const onKeyDown = (event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            setPickMode("");
            setPickHint("");
        };
        window.addEventListener("keydown", onKeyDown, true);
        return () => window.removeEventListener("keydown", onKeyDown, true);
    }, [pickMode]);
    React.useEffect(() => () => {
        for (const url of refThumbUrlsRef.current) {
            try { URL.revokeObjectURL(url); } catch {}
        }
        refThumbUrlsRef.current = [];
    }, []);
    React.useEffect(() => {
        const onWindowResize = () => setPanelWidth((prev) => assistantClampPanelWidth(prev));
        window.addEventListener("resize", onWindowResize);
        return () => window.removeEventListener("resize", onWindowResize);
    }, []);
    React.useEffect(() => {
        assistantSaveSession({
            open,
            input,
            transcript: assistantSafeTranscript(transcript),
            history: assistantCompactHistory(historyRef.current),
            pendingSkillId: pendingSkill ? pendingSkill.id : "",
            refs: refs.map((item) => ({ nodeId: item.nodeId, title: item.title, kind: item.kind })),
            dshSelected: dshSelected ? { provider: dshSelected.provider, model: dshSelected.model, name: dshSelected.name || dshSelected.model } : null,
        });
    }, [open, input, transcript, pendingSkill, refs, dshSelected, busy, status]);
    React.useEffect(() => {
        const el = scrollRef.current;
        if (el) el.scrollTop = el.scrollHeight;
    }, [transcript, busy, showSettings]);
    // The overlay is portaled to document.body but stays inside Wujie's React
    // tree, so pointer and wheel events otherwise bubble to the canvas
    // pan/zoom surface. That surface prevents default pointerdown and captures
    // the pointer, which suppresses click on our buttons; it also treats wheel
    // as canvas zoom. Isolate pointerdown at our own native DOM root before
    // Wujie's bubble handler runs, pin the pointer to the pressed control so
    // click/focus work normally, and stop wheel bubbling so panel scrolling
    // keeps its default scroll action without zooming the canvas.
    React.useEffect(() => {
        const root = rootRef.current;
        if (!root) return undefined;
        const isolatePointer = (event) => {
            const target = event.target;
            if (!(target instanceof Element)) return;
            if (event.button === 0) {
                const resizer = target.closest("[data-assistant-resize]");
                if (resizer) {
                    const panel = resizer.closest("[data-assistant-panel]");
                    resizingRef.current = true;
                    resizeStartRef.current = {
                        startX: event.clientX,
                        startWidth: panel ? panel.getBoundingClientRect().width : ASSISTANT_DEFAULT_WIDTH,
                    };
                    try { document.body.style.userSelect = "none"; } catch {}
                }
            }
            event.stopPropagation();
            try {
                if (typeof target.setPointerCapture === "function" && event.pointerId !== undefined) {
                    target.setPointerCapture(event.pointerId);
                }
            } catch (error) {
                /* pointer capture is best-effort */
            }
        };
        root.addEventListener("pointerdown", isolatePointer, true);
        const isolateWheel = (event) => {
            event.stopPropagation();
        };
        root.addEventListener("wheel", isolateWheel, false);
        return () => {
            root.removeEventListener("pointerdown", isolatePointer, true);
            root.removeEventListener("wheel", isolateWheel, false);
            resizingRef.current = false;
            try { document.body.style.userSelect = ""; } catch {}
        };
    }, [open]);

    const saveConfig = async () => {
        setPanelError("");
        try {
            const response = await api("/api/plugins/canvas-agent/assistant/config", {
                method: "POST", headers: { "content-type": "application/json" },
                body: JSON.stringify({ baseUrl: cfgForm.baseUrl, model: cfgForm.model, apiKey: cfgForm.apiKey }),
            });
            const body = await response.json();
            if (!body || body.ok !== true) throw new Error((body && body.error) || "保存失败");
            setConfig(body);
            setCfgForm({ baseUrl: body.baseUrl || cfgForm.baseUrl, model: body.model || cfgForm.model, apiKey: "" });
            setPanelError("");
            if (body.hasKey && body.model) setShowSettings(false);
        } catch (error) { setPanelError(error && error.message ? error.message : String(error)); }
    };

    const send = async (overrideText, skillOverride, refsOverride) => {
        if (busy) return;
        if (!dsh && (!config || !config.hasKey || !config.model)) { setShowSettings(true); setPanelError("请先配置外部模型 API 地址、API Key 与模型名称。"); return; }
        const text = (overrideText !== undefined ? overrideText : input).trim();
        const skill = skillOverride !== undefined ? skillOverride : pendingSkill;
        const useRefs = refsOverride !== undefined ? refsOverride : refs;
        if (!text && !skill) return;
        setPanelError("");
        setShowSettings(false);
        setPickMode("");
        const parts = [];
        if (skill) parts.push(skill.prompt);
        if (text) parts.push(text);
        if (useRefs.length) parts.push("[画布引用]\n" + useRefs.map((ref, index) => "- @" + (ref.kind === "video" ? "视频" : ref.kind === "text" ? "文本" : "图片") + (index + 1) + " " + ref.title + " (nodeId: " + ref.nodeId + ")").join("\n"));
        const full = parts.join("\n\n").trim();
        let history = [...historyRef.current, { role: "user", content: full }];
        historyRef.current = history;
        setTranscript((prev) => [...prev, { role: "user", content: text || (skill && skill.label) || "开始创作" }]);
        setInput("");
        setRefs([]);
        setPendingSkill(null);
        setBusy(true);
        setStatus("正在思考…");
        const controller = new AbortController();
        abortRef.current = controller;
        try {
            let currentTools = tools;
            if (!currentTools) currentTools = await loadTools();
            const dshSelection = dsh && dshSelected ? { provider: dshSelected.provider, model: dshSelected.model } : null;
            for (let round = 0; round < 8; round += 1) {
                let response;
                let body;
                if (dsh) {
                    response = await fetch(window.location.origin + "/__assistant/chat", {
                        method: "POST", headers: { "content-type": "application/json" }, signal: controller.signal,
                        body: JSON.stringify({ ...(dshSelection || {}), messages: [{ role: "system", content: ASSISTANT_SYSTEM_PROMPT }, ...history], tools: assistantBuildTools(currentTools) }),
                    });
                    body = await response.json().catch(() => null);
                } else {
                    response = await api("/api/plugins/canvas-agent/assistant/chat", {
                        method: "POST", headers: { "content-type": "application/json" }, signal: controller.signal,
                        body: JSON.stringify({ model: config.model, messages: [{ role: "system", content: ASSISTANT_SYSTEM_PROMPT }, ...history], tools: assistantBuildTools(currentTools) }),
                    });
                    body = await response.json().catch(() => null);
                }
                if (!body || body.ok !== true) throw new Error((body && body.error) || ("模型调用失败（HTTP " + response.status + "）"));
                const assistant = body.message || { role: "assistant", content: "" };
                history = [...history, assistant];
                historyRef.current = history;
                const calls = Array.isArray(assistant.tool_calls) ? assistant.tool_calls : [];
                if (calls.length) {
                    if (assistant.content && assistant.content.trim()) setTranscript((prev) => [...prev, { role: "assistant", content: assistant.content }]);
                    for (const call of calls) {
                        const name = call.function?.name || "";
                        let args = {};
                        try { args = JSON.parse(call.function?.arguments || "{}"); } catch {}
                        setStatus("正在执行：" + name + "…");
                        let result;
                        try { result = await assistantExecuteTool(name, args, host, controller.signal); }
                        catch (error) { result = { ok: false, error: error && error.message ? error.message : String(error) }; }
                        const output = typeof result === "string" ? result : JSON.stringify(result);
                        history = [...history, { role: "tool", tool_call_id: call.id, name, content: output.length > 24000 ? output.slice(0, 24000) + "…" : output }];
                        historyRef.current = history;
                        const failed = result && typeof result === "object" && result.ok === false;
                        setTranscript((prev) => [...prev, { role: "tool", content: name + " · " + (failed ? "失败：" + String(result.error || "") : "完成") }]);
                    }
                    setStatus("继续思考…");
                    continue;
                }
                const content = String(assistant.content || "").trim();
                if (content) setTranscript((prev) => [...prev, { role: "assistant", content }]);
                break;
            }
        } catch (error) {
            if (error && error.name === "AbortError") setTranscript((prev) => [...prev, { role: "assistant", content: "已停止。" }]);
            else {
                const message = error && error.message ? error.message : String(error);
                setPanelError(message);
                setTranscript((prev) => [...prev, { role: "assistant", content: "请求失败：" + message }]);
            }
        } finally {
            setBusy(false);
            setStatus("");
            abortRef.current = null;
        }
    };

    const newChat = () => {
        if (busy) return;
        historyRef.current = [];
        setTranscript([]);
        setPanelError("");
        setInput("");
        setRefs([]);
        setPendingSkill(null);
        setPickMode("");
        setShowSettings(false);
    };
    const arrangeCanvas = () => {
        if (busy) return;
        setShowSettings(false);
        setPickMode("");
        setPickHint("");
        setPanelError("");
        let result;
        try {
            result = assistantArrangeNodes(host, {});
        } catch (error) {
            result = { ok: false, error: error && error.message ? error.message : String(error) };
        }
        const message = result && result.ok
            ? "已按网格整理画布：" + result.moved + " 个节点，分为 " + result.columns + " 列。只调整了节点位置，内容和尺寸未变；如不满意可用画布撤销恢复。"
            : "整理画布失败：" + (result && result.error ? result.error : "未知错误");
        historyRef.current = [...historyRef.current, { role: "user", content: "整理画布" }, { role: "assistant", content: message }];
        setTranscript((prev) => [...prev, { role: "user", content: "整理画布" }, { role: "assistant", content: message }]);
    };
    const selectSkill = (skill) => {
        if (!skill) return;
        if (skill.id === "arrange") {
            arrangeCanvas();
            return;
        }
        setPendingSkill(skill);
        setPickMode("");
        setShowSettings(false);
        window.setTimeout(() => {
            try { inputRef.current?.focus(); } catch {}
        }, 0);
    };
    const stop = () => { try { abortRef.current?.abort(); } catch {} };
    const iconBtn = (label, glyph, onClick, active) => h("button", {
        type: "button", onClick, title: label, "aria-label": label,
        style: { width: 28, height: 28, display: "inline-flex", alignItems: "center", justifyContent: "center", borderRadius: 8, border: "1px solid " + (active ? C.border : "transparent"), background: active ? C.card : "transparent", color: active ? C.text : C.muted, cursor: "pointer", fontSize: 15, fontFamily: "inherit", padding: 0 },
    }, glyph);
    const chips = [];
    if (pendingSkill) chips.push({ key: "skill", label: pendingSkill.icon + " " + pendingSkill.label, remove: () => setPendingSkill(null) });
    for (const ref of refs) chips.push({ key: "ref:" + ref.nodeId, label: "@" + ref.title, remove: () => setRefs((prev) => prev.filter((item) => item.nodeId !== ref.nodeId)) });
    const refNodes = (host && typeof host.getNodes === "function" ? host.getNodes() || [] : []).filter((node) => node && node.id).slice(0, 120);
    const refNodesKey = refNodes.map((node) => node.id + ":" + (node.type || "")).join("|");
    React.useEffect(() => {
        if (pickMode !== "ref") return undefined;
        let cancelled = false;
        void Promise.all(refNodes.map(async (node) => {
            if (cancelled) return;
            if (node.type !== "image" && node.type !== "video") {
                if (!refThumbs[node.id]) setRefThumbs((prev) => prev[node.id] ? prev : { ...prev, [node.id]: { kind: "text", none: true } });
                return;
            }
            if (refThumbs[node.id]) return;
            const thumb = await assistantRefThumbnail(node);
            if (cancelled) {
                if (thumb && thumb.owned) { try { URL.revokeObjectURL(thumb.url); } catch {} }
                return;
            }
            if (thumb && thumb.owned) refThumbUrlsRef.current.push(thumb.url);
            setRefThumbs((prev) => ({ ...prev, [node.id]: thumb || { kind: "missing", none: true } }));
        })).catch(() => {});
        return () => { cancelled = true; };
    }, [pickMode, refNodesKey]);
    const addRefNode = (node) => {
        if (!node || !node.id) return;
        setRefs((prev) => prev.some((item) => item.nodeId === node.id) ? prev : [...prev, { nodeId: node.id, title: node.title || node.id, kind: node.type || "image" }]);
    };
    const cancelCanvasPick = () => {
        setPickMode("");
        setPickHint("");
    };
    const startCanvasPick = () => {
        setPickMode("pick");
        setPickHint("点击画布上的图片或视频节点，可连续选择多个；完成后点「完成」或按 Esc");
    };
    const pickCanvasNode = (event) => {
        let nodeId = "";
        try {
            const elements = document.elementsFromPoint(event.clientX, event.clientY);
            for (const el of elements) {
                const hit = el && typeof el.closest === "function" ? el.closest("[data-node-id]") : null;
                if (hit) {
                    nodeId = hit.getAttribute("data-node-id") || "";
                    if (nodeId) break;
                }
            }
        } catch {}
        const node = nodeId ? refNodes.find((item) => item.id === nodeId) : null;
        if (!node) {
            setPickHint("没有点到画布节点，请点击图片或视频卡片再试一次");
            return;
        }
        if (node.type !== "image" && node.type !== "video" && node.type !== "text") {
            setPickHint("这个节点暂时不支持引用，请点击图片或视频");
            return;
        }
        const already = refs.some((item) => item.nodeId === node.id);
        if (!already) addRefNode(node);
        setPickHint(already ? "该节点已引用，可继续点击其他节点；完成后点「完成」" : "已添加引用，可继续点击多个节点；完成后点「完成」");
    };
    const fieldInputStyle = { width: "100%", boxSizing: "border-box", border: "1px solid " + C.border, borderRadius: 9, background: C.field, color: C.text, padding: "8px 10px", fontSize: 12, outline: "none", fontFamily: "inherit" };
    const popoverStyle = { position: "absolute", left: 12, right: 12, bottom: "calc(100% + 6px)", zIndex: 20, maxHeight: 300, overflowY: "auto", background: C.panel, border: "1px solid " + C.border, borderRadius: 12, padding: 6, boxShadow: "0 16px 36px rgba(0,0,0,0.38)" };
    const activeDshModel = dsh ? (dshSelected ? dshSelected.model : dsh.model) : "";
    const activeDshProvider = dsh ? (dshSelected ? dshSelected.provider : dsh.provider) : "";
    const activeModelText = dsh ? ("DSH · " + (activeDshModel || "已连接")) : (config && config.hasKey ? (config.model || "已配置") : "未配置 API");
    const activeModelTitle = dsh ? ("使用 DSH 模型" + (activeDshProvider ? "（" + activeDshProvider + " / " + activeDshModel + "）" : "（" + activeDshModel + "）")) : (config && config.hasKey ? "已配置外部模型" : "未配置外部模型");
    const toggleSettings = () => {
        setPickMode("");
        setShowSettings((value) => !value);
    };
    const closePanel = () => {
        setOpen(false);
        setPickMode("");
        setPickHint("");
    };
    const resizeMove = (event) => {
        if (!resizingRef.current) return;
        event.preventDefault();
        event.stopPropagation();
        const next = assistantClampPanelWidth(resizeStartRef.current.startWidth + (resizeStartRef.current.startX - event.clientX));
        setPanelWidth(next);
        try { localStorage.setItem(ASSISTANT_WIDTH_KEY, String(next)); } catch {}
    };
    const finishResize = (event) => {
        if (!resizingRef.current) return;
        resizingRef.current = false;
        try { document.body.style.userSelect = ""; } catch {}
        try {
            if (event && event.currentTarget && event.pointerId !== undefined) {
                event.currentTarget.releasePointerCapture(event.pointerId);
            }
        } catch {}
    };
    const resetPanelWidth = () => {
        setPanelWidth(assistantClampPanelWidth(ASSISTANT_DEFAULT_WIDTH));
        try { localStorage.removeItem(ASSISTANT_WIDTH_KEY); } catch {}
    };

    const header = h("div", { style: { display: "flex", alignItems: "center", gap: 6, padding: "12px 12px", borderBottom: "1px solid " + C.border, flexShrink: 0 } },
        h("span", { style: { flex: 1, minWidth: 0, fontSize: 13.5, fontWeight: 700, letterSpacing: 0.2, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" } }, "无界创作助手"),
        h("span", { title: status || activeModelTitle, style: { fontSize: 11, color: busy ? C.accent : C.muted, maxWidth: 120, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" } }, busy ? (status || "思考中…") : activeModelText),
        iconBtn("整理画布", "⊞", arrangeCanvas),
        iconBtn("新对话", "＋", newChat),
        iconBtn("设置", "⚙", toggleSettings, showSettings),
        iconBtn("收起", "›", closePanel)
    );

    const welcome = h("div", { style: { flex: 1, minHeight: 0, overflowY: "auto", padding: "28px 18px 18px", display: "flex", flexDirection: "column", alignItems: "center", textAlign: "center" } },
        h("div", { style: { fontSize: 22, fontWeight: 700, lineHeight: 1.4 } }, "今天想在画布上创作什么？"),
        h("div", { style: { marginTop: 8, maxWidth: 310, fontSize: 12.5, lineHeight: 1.7, color: C.muted } }, "整理画布、写剧本、拆分镜、写 H3 提示词，也可以直接生成图片和视频。"),
        config && config.hasKey && config.model ? null : h("button", { type: "button", onClick: () => setShowSettings(true), style: { marginTop: 16, padding: "8px 14px", borderRadius: 10, border: "1px solid " + C.accent, background: C.accentSoft, color: C.accent, cursor: "pointer", fontSize: 12.5, fontFamily: "inherit" } }, "先配置外部模型 API"),
        h("div", { style: { width: "100%", maxWidth: 370, marginTop: 22, display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 } },
            ASSISTANT_SKILLS.map((skill) => h("button", {
                key: skill.id, type: "button", title: skill.desc, onClick: () => selectSkill(skill),
                style: { display: "flex", alignItems: "center", gap: 8, textAlign: "left", padding: "10px 11px", borderRadius: 12, border: "1px solid " + C.border, background: C.card, color: C.text, cursor: "pointer", fontSize: 12.5, fontFamily: "inherit", minWidth: 0 },
            }, h("span", { style: { color: C.accent, fontSize: 14, width: 18, flexShrink: 0, textAlign: "center" } }, skill.icon), h("span", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, skill.label)))
        )
    );

    const transcriptView = h("div", { ref: scrollRef, style: { flex: 1, minHeight: 0, overflowY: "auto", padding: "14px 14px", display: "flex", flexDirection: "column", gap: 10 } },
        transcript.map((item, index) => {
            if (item.role === "tool") return h("div", { key: index, style: { alignSelf: "flex-start", maxWidth: "94%", padding: "4px 8px", borderRadius: 8, border: "1px solid " + C.border, background: C.card, color: C.muted, fontSize: 11, lineHeight: 1.5 } }, item.content);
            const isUser = item.role === "user";
            return h("div", { key: index, style: { alignSelf: isUser ? "flex-end" : "stretch", maxWidth: isUser ? "88%" : "100%", padding: isUser ? "8px 11px" : "2px 0", borderRadius: isUser ? "12px 12px 4px 12px" : 0, border: isUser ? "1px solid " + C.border : "none", background: isUser ? C.card : "transparent", color: isUser ? C.text : "#dbe7df", fontSize: 12.5, lineHeight: 1.65, whiteSpace: "pre-wrap", wordBreak: "break-word" } }, item.content);
        }),
        panelError && busy ? null : null
    );

    const settingsView = h("div", { style: { flex: 1, minHeight: 0, overflowY: "auto", padding: "16px 16px", display: "flex", flexDirection: "column", gap: 8 } },
        h("div", { style: { fontSize: 13, fontWeight: 600 } }, "外部模型 API"),
        h("div", { style: { fontSize: 11.5, lineHeight: 1.7, color: C.muted } }, "支持 OpenAI 兼容的 Chat Completions 接口（带 tools 调用）。API Key 只保存在本机无界网关的 canvas-agent 插件数据中，不写入画布项目，也不会返回给页面。"),
        h("label", { style: { fontSize: 11.5, color: C.muted } }, "接口地址 Base URL"),
        h("input", { value: cfgForm.baseUrl, onChange: (event) => setCfgForm((prev) => ({ ...prev, baseUrl: event.target.value })), placeholder: "https://api.openai.com/v1", style: fieldInputStyle }),
        h("label", { style: { fontSize: 11.5, color: C.muted } }, "API Key"),
        h("input", { type: "password", value: cfgForm.apiKey, onChange: (event) => setCfgForm((prev) => ({ ...prev, apiKey: event.target.value })), placeholder: config && config.hasKey ? "已保存 " + config.keyHint + "（留空保持不变）" : "sk-…", style: fieldInputStyle }),
        h("label", { style: { fontSize: 11.5, color: C.muted } }, "模型名称"),
        h("input", { value: cfgForm.model, onChange: (event) => setCfgForm((prev) => ({ ...prev, model: event.target.value })), placeholder: "例如 gpt-4.1 / claude-sonnet-4-5 / deepseek-chat", style: fieldInputStyle }),
        panelError ? h("div", { style: { fontSize: 12, lineHeight: 1.6, color: C.danger } }, panelError) : null,
        h("div", { style: { display: "flex", gap: 8, marginTop: 6 } },
            h("button", { type: "button", onClick: () => { void saveConfig(); }, style: { padding: "8px 14px", borderRadius: 9, border: "none", background: C.accent, color: "#0b1a12", fontWeight: 600, fontSize: 12.5, cursor: "pointer", fontFamily: "inherit" } }, "保存"),
            h("button", { type: "button", onClick: () => { if (!busy) { setShowSettings(false); setPanelError(""); } }, style: { padding: "8px 14px", borderRadius: 9, border: "1px solid " + C.border, background: "transparent", color: C.muted, fontSize: 12.5, cursor: "pointer", fontFamily: "inherit" } }, "取消")
        )
    );
    const dshSettingsView = h("div", { style: { flex: 1, minHeight: 0, overflowY: "auto", padding: "16px 16px", display: "flex", flexDirection: "column", gap: 10 } },
        h("div", { style: { fontSize: 13, fontWeight: 600 } }, "DSH 模型"),
        h("div", { style: { fontSize: 11.5, lineHeight: 1.7, color: C.muted } }, "当前画布运行在 DSH 页面内，创作助手直接使用 DSH 的模型，不需要填写 API 地址或 Key。"),
        h("div", { style: { padding: "12px 12px", borderRadius: 12, border: "1px solid " + C.border, background: C.card, display: "flex", flexDirection: "column", gap: 4 } },
            h("div", { style: { fontSize: 12, fontWeight: 600, color: C.accent } }, dshSelected ? (dshSelected.name || dshSelected.model) : (dsh && dsh.model ? dsh.model : "DSH 默认模型")),
            h("div", { style: { fontSize: 11, color: C.muted, lineHeight: 1.6 } }, "提供方：" + (activeDshProvider || "DSH") + (dshSelected ? " · 画布助手内选择" : " · 跟随 DSH 默认") + (!dshSelected && dsh && dsh.reasoningEffort ? " · 推理强度 " + dsh.reasoningEffort : ""))
        ),
        h("div", { style: { fontSize: 11.5, lineHeight: 1.7, color: C.muted } }, "可以在画布助手输入框右下角切换 DSH 提供的模型，或继续跟随 DSH 默认模型。这里的选择只影响画布助手，不会改动 DSH 会话或全局默认模型。"),
        h("div", { style: { display: "flex", gap: 8, marginTop: 6 } },
            h("button", { type: "button", onClick: () => { if (!busy) { setShowSettings(false); setPickMode("model"); } }, style: { padding: "8px 14px", borderRadius: 9, border: "none", background: C.accent, color: "#0b1a12", fontWeight: 600, fontSize: 12.5, cursor: "pointer", fontFamily: "inherit" } }, "选择模型"),
            h("button", { type: "button", onClick: () => { if (!busy) { setShowSettings(false); setPickMode(""); } }, style: { padding: "8px 14px", borderRadius: 9, border: "1px solid " + C.border, background: "transparent", color: C.muted, fontSize: 12.5, cursor: "pointer", fontFamily: "inherit" } }, "关闭")
        )
    );

    const skillPicker = pickMode === "skill" ? h("div", { style: popoverStyle },
        h("div", { style: { padding: "4px 8px 6px", fontSize: 11.5, color: C.muted } }, "选择技能"),
        ASSISTANT_SKILLS.map((skill) => h("button", { key: skill.id, type: "button", onClick: () => selectSkill(skill), style: { display: "flex", alignItems: "center", gap: 8, width: "100%", textAlign: "left", border: "none", background: "transparent", color: C.text, padding: "8px 8px", borderRadius: 8, cursor: "pointer", fontFamily: "inherit", fontSize: 12.5 } },
            h("span", { style: { color: C.accent, width: 18, textAlign: "center" } }, skill.icon),
            h("span", { style: { minWidth: 0, display: "flex", flexDirection: "column", gap: 2 } },
                h("span", { style: { fontWeight: 600 } }, skill.label),
                h("span", { style: { fontSize: 11, color: C.muted } }, skill.desc)
            )
        ))
    ) : null;
    const refPicker = pickMode === "ref" ? h("div", { style: { ...popoverStyle, maxHeight: 370 } },
        h("div", { style: { padding: "4px 8px 8px", fontSize: 11.5, color: C.muted } }, "引用当前画布节点（" + refNodes.length + "）"),
        refNodes.length === 0 ? h("div", { style: { padding: "10px 8px", fontSize: 12, color: C.muted } }, "当前画布没有可引用的节点")
            : h("div", { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, padding: "2px 2px 4px" } },
                refNodes.map((node) => {
                    const thumb = refThumbs[node.id];
                    const already = refs.some((item) => item.nodeId === node.id);
                    const thumbBox = h("div", { style: { position: "relative", width: "100%", height: 84, borderRadius: 8, overflow: "hidden", background: "#0a100d", border: "1px solid " + C.border, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 } },
                        thumb && thumb.kind === "image"
                            ? h("img", { src: thumb.url, alt: node.title || node.id, decoding: "async", draggable: false, style: { width: "100%", height: "100%", objectFit: "cover", display: "block" } })
                            : thumb && thumb.kind === "video"
                                ? h("video", {
                                    src: thumb.url, muted: true, playsInline: true, preload: "metadata", title: "视频预览",
                                    onLoadedMetadata: (event) => {
                                        try {
                                            const video = event.currentTarget;
                                            if (Number.isFinite(video.duration) && video.duration > 0.25) {
                                                video.currentTime = Math.min(0.3, video.duration / 10);
                                            }
                                        } catch {}
                                    },
                                    style: { width: "100%", height: "100%", objectFit: "cover", display: "block", background: "#000" },
                                })
                                : h("span", { style: { color: node.type === "text" ? C.accent : C.muted, fontSize: node.type === "text" ? 22 : 20, fontWeight: 700 } }, node.type === "text" ? "T" : node.type === "video" ? "▶" : "▧"),
                        node.type === "video" ? h("span", { style: { position: "absolute", right: 5, bottom: 5, padding: "1px 5px", borderRadius: 5, background: "rgba(0,0,0,0.68)", color: "#fff", fontSize: 10, lineHeight: 1.4 } }, "▶") : null
                    );
                    return h("button", {
                        key: node.id, type: "button", title: node.title || node.id,
                        onClick: () => {
                            addRefNode(node);
                            setPickMode("");
                        },
                        style: { display: "flex", flexDirection: "column", gap: 5, padding: 6, borderRadius: 10, border: "1px solid " + (already ? C.accent : C.border), background: C.card, color: C.text, cursor: "pointer", textAlign: "left", fontFamily: "inherit", fontSize: 11.5, minWidth: 0 },
                    },
                        thumbBox,
                        h("span", { style: { overflow: "hidden", textOverflow: "ellipsis", display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical", lineHeight: 1.35, wordBreak: "break-word", minHeight: "2.7em" } }, node.title || node.id)
                    );
                })
            )
    ) : null;
    const modelPickRowStyle = (selected) => ({
        display: "flex", alignItems: "center", gap: 8, width: "100%", textAlign: "left",
        border: "1px solid " + (selected ? C.accent : "transparent"),
        background: selected ? C.accentSoft : "transparent", color: C.text,
        padding: "8px 8px", borderRadius: 8, cursor: busy ? "default" : "pointer",
        fontFamily: "inherit", fontSize: 12.5, opacity: busy ? 0.6 : 1,
    });
    const modelPicker = dsh && pickMode === "model" ? h("div", { style: popoverStyle },
        h("div", { style: { display: "flex", alignItems: "center", gap: 6, padding: "4px 8px 6px", fontSize: 11.5, color: C.muted } },
            h("span", { style: { flex: 1 } }, "选择 DSH 模型" + (Array.isArray(dshModels) ? "（" + dshModels.length + "）" : "")),
            dshModelsLoading ? h("span", null, "读取中…") : h("button", { type: "button", onClick: () => { setDshModelsError(""); void loadDshModels(); }, style: { border: "none", background: "transparent", color: C.accent, cursor: "pointer", fontSize: 11, fontFamily: "inherit", padding: 0 } }, "刷新")
        ),
        h("button", { type: "button", disabled: busy, onClick: () => { setDshSelected(null); setPickMode(""); }, style: modelPickRowStyle(!dshSelected) },
            h("span", { style: { minWidth: 0, flex: 1, display: "flex", flexDirection: "column", gap: 2 } },
                h("span", { style: { fontWeight: 600 } }, "跟随 DSH 默认"),
                h("span", { style: { fontSize: 11, color: C.muted, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, (dsh.provider || "DSH") + " · " + (dsh.model || ""))
            ),
            !dshSelected ? h("span", { style: { marginLeft: "auto", color: C.accent } }, "✓") : null
        ),
        dshModelsError ? h("button", { type: "button", onClick: () => { setDshModelsError(""); void loadDshModels(); }, style: { display: "block", width: "100%", textAlign: "left", padding: "8px", borderRadius: 8, border: "1px solid " + C.border, background: "transparent", color: C.danger, fontSize: 11.5, lineHeight: 1.6, cursor: "pointer", fontFamily: "inherit" } }, dshModelsError + "（点击重试）") : null,
        dshModelsLoading && !dshModels ? h("div", { style: { padding: "10px 8px", fontSize: 12, color: C.muted } }, "正在读取 DSH 模型列表…") : null,
        Array.isArray(dshModels) && dshModels.length === 0 ? h("div", { style: { padding: "10px 8px", fontSize: 12, color: C.muted } }, "DSH 没有返回可用的模型") : null,
        Array.isArray(dshModels) ? dshModels.map((item) => {
            const selected = Boolean(dshSelected && dshSelected.provider === item.provider && dshSelected.model === item.id);
            const displayName = item.name && item.name !== item.id ? item.name : item.id;
            return h("button", {
                key: item.provider + "::" + item.id, type: "button", disabled: busy,
                onClick: () => { setDshSelected({ provider: item.provider, model: item.id, name: item.name || item.id }); setPickMode(""); },
                style: modelPickRowStyle(selected),
            },
                h("span", { style: { minWidth: 0, flex: 1, display: "flex", flexDirection: "column", gap: 2 } },
                    h("span", { style: { fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, displayName),
                    h("span", { style: { fontSize: 11, color: C.muted, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, (item.providerName || item.provider) + (displayName !== item.id ? " · " + item.id : ""))
                ),
                selected ? h("span", { style: { marginLeft: "auto", color: C.accent } }, "✓") : null
            );
        }) : null
    ) : null;

    const composer = h("div", { style: { position: "relative", padding: "10px 12px 12px", borderTop: "1px solid " + C.border, flexShrink: 0 } },
        skillPicker, refPicker, modelPicker,
        chips.length ? h("div", { style: { display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 8 } }, chips.map((chip) => h("span", { key: chip.key, style: { display: "inline-flex", alignItems: "center", gap: 5, maxWidth: "100%", padding: "3px 7px", borderRadius: 999, border: "1px solid " + C.border, background: C.card, fontSize: 11.5, color: C.text } },
            h("span", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 240 } }, chip.label),
            h("button", { type: "button", onClick: chip.remove, "aria-label": "移除", title: "移除", style: { border: "none", background: "transparent", color: C.muted, cursor: "pointer", padding: "0 2px", fontSize: 13, lineHeight: 1 } }, "×")))) : null,
        h("div", { style: { display: "flex", flexDirection: "column", gap: 6, border: "1px solid " + C.border, borderRadius: 14, background: C.panel, padding: "8px 10px" } },
            pendingSkill ? h("div", { style: { display: "flex", alignItems: "flex-start", gap: 6, padding: "1px 1px 2px", fontSize: 11.5, lineHeight: 1.55, color: C.muted } },
                h("span", { style: { color: C.accent, flexShrink: 0 } }, pendingSkill.icon),
                h("span", null, pendingSkill.hint || ("已选择技能：" + pendingSkill.label + "。"))
            ) : null,
            h("textarea", { ref: inputRef, value: input, onChange: (event) => setInput(event.target.value), onKeyDown: (event) => { if (event.key === "Enter" && !event.shiftKey) { if (event.nativeEvent && event.nativeEvent.isComposing) return; event.preventDefault(); if (!busy) void send(); } }, placeholder: pendingSkill ? (pendingSkill.placeholder || pendingSkill.desc || "描述你的想法…") : "描述你的想法，@ 引用画布，/ 选择技能", rows: 3, style: { width: "100%", boxSizing: "border-box", border: "none", outline: "none", resize: "none", background: "transparent", color: C.text, fontFamily: "inherit", fontSize: 13, lineHeight: 1.65, minHeight: 64, padding: "2px 1px" } }),
            h("div", { style: { display: "flex", alignItems: "center", gap: 5, minWidth: 0 } },
                h("span", { style: { display: "inline-flex", alignItems: "center", height: 24, lineHeight: 0, flexShrink: 0 } },
                    h("button", {
                        type: "button",
                        onClick: () => { if (pickMode === "pick") cancelCanvasPick(); else startCanvasPick(); },
                        title: "点击画布选择引用节点（可多选）",
                        style: { height: 24, boxSizing: "border-box", display: "inline-flex", alignItems: "center", justifyContent: "center", padding: "0 7px", borderRadius: "8px 0 0 8px", border: "1px solid " + C.border, borderRight: "none", background: pickMode === "pick" ? C.card : "transparent", color: pickMode === "pick" ? C.accent : C.muted, cursor: "pointer", fontSize: 11.5, lineHeight: 1, fontFamily: "inherit", whiteSpace: "nowrap" },
                    }, "@ 引用"),
                    h("button", {
                        type: "button",
                        onClick: () => setPickMode((value) => value === "ref" ? "" : "ref"),
                        title: "引用当前画布节点（缩略图列表）",
                        "aria-label": "引用当前画布节点",
                        style: { height: 24, width: 22, boxSizing: "border-box", display: "inline-flex", alignItems: "center", justifyContent: "center", padding: 0, borderRadius: "0 8px 8px 0", border: "1px solid " + C.border, background: pickMode === "ref" ? C.card : "transparent", color: pickMode === "ref" ? C.accent : C.muted, cursor: "pointer", fontSize: 10, lineHeight: 1, fontFamily: "inherit" },
                    }, "▾")
                ),
                h("button", { type: "button", onClick: () => setPickMode((value) => value === "skill" ? "" : "skill"), title: "选择技能", style: { height: 24, boxSizing: "border-box", display: "inline-flex", alignItems: "center", justifyContent: "center", padding: "0 8px", borderRadius: 8, border: "1px solid " + C.border, background: pickMode === "skill" ? C.card : "transparent", color: C.muted, cursor: "pointer", fontSize: 11.5, lineHeight: 1, fontFamily: "inherit", whiteSpace: "nowrap", flexShrink: 0 } }, "/ 技能"),
                dsh ? h("button", {
                    type: "button", title: activeModelTitle + " · 点击切换 DSH 模型",
                    onClick: () => setPickMode((value) => value === "model" ? "" : "model"),
                    style: { marginLeft: "auto", flex: "1 1 70px", minWidth: 0, maxWidth: 150, display: "inline-flex", alignItems: "center", gap: 3, padding: "4px 6px", borderRadius: 8, border: "1px solid " + (pickMode === "model" ? C.border : "transparent"), background: pickMode === "model" ? C.card : "transparent", color: C.text, cursor: "pointer", fontSize: 11, fontFamily: "inherit", whiteSpace: "nowrap", overflow: "hidden" },
                },
                    h("span", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 } }, "DSH · " + (activeDshModel || "已连接")),
                    h("span", { style: { flexShrink: 0 } }, "▾")
                ) : h("span", { title: activeModelTitle, style: { marginLeft: "auto", flex: "1 1 70px", minWidth: 0, maxWidth: 150, textAlign: "right", fontSize: 11, color: C.muted, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" } }, config && config.model ? config.model : "未配置模型"),
                busy ? h("button", { type: "button", onClick: stop, title: "停止", "aria-label": "停止", style: { width: 30, height: 30, flexShrink: 0, borderRadius: 999, border: "none", background: C.accent, color: "#0b1a12", cursor: "pointer", fontSize: 13, display: "inline-flex", alignItems: "center", justifyContent: "center" } }, "■")
                    : h("button", { type: "button", onClick: () => { void send(); }, disabled: !input.trim() && !pendingSkill, title: "发送", "aria-label": "发送", style: { width: 30, height: 30, flexShrink: 0, borderRadius: 999, border: "none", background: input.trim() || pendingSkill ? C.accent : C.card, color: input.trim() || pendingSkill ? "#0b1a12" : C.muted, cursor: input.trim() || pendingSkill ? "pointer" : "default", fontSize: 16, fontWeight: 700, display: "inline-flex", alignItems: "center", justifyContent: "center" } }, "↑")
            )
        )
    );

    const pickLayer = open && pickMode === "pick" ? h("div", {
        key: "pick-layer",
        onClick: pickCanvasNode,
        onContextMenu: (event) => { event.preventDefault(); cancelCanvasPick(); },
        style: { pointerEvents: "auto", position: "absolute", inset: 0, zIndex: 0, cursor: "crosshair", background: "rgba(0,0,0,0.01)" },
    },
        h("div", {
            onClick: (event) => event.stopPropagation(),
            style: { position: "absolute", top: 14, left: "50%", transform: "translateX(-50%)", maxWidth: "calc(100vw - 40px)", display: "flex", alignItems: "center", gap: 10, padding: "9px 12px", borderRadius: 12, border: "1px solid " + C.accent, background: "rgba(15,20,17,0.96)", color: C.text, boxShadow: "0 10px 30px rgba(0,0,0,0.45)", fontSize: 12.5, zIndex: 2 },
        },
            h("span", { style: { lineHeight: 1.5 } }, pickHint || "点击画布上的图片或视频节点，可连续选择多个；完成后点「完成」或按 Esc"),
            h("span", { style: { color: C.accent, fontWeight: 600, whiteSpace: "nowrap" } }, "已选 " + refs.length + " 个"),
            h("button", { type: "button", onClick: cancelCanvasPick, style: { padding: "4px 9px", borderRadius: 7, border: "1px solid " + C.border, background: "transparent", color: C.muted, cursor: "pointer", fontSize: 11.5, fontFamily: "inherit", flexShrink: 0 } }, "完成")
        )
    ) : null;
    const overlay = h("div", { ref: rootRef, style: { position: "fixed", inset: 0, zIndex: 2147483000, pointerEvents: "none", fontFamily: "system-ui, -apple-system, 'Segoe UI', sans-serif" } },
        pickLayer,
        !open ? h("button", { key: "launcher", type: "button", title: "打开无界创作助手", "aria-label": "打开无界创作助手", onClick: () => setOpen(true), style: { pointerEvents: "auto", position: "absolute", right: 22, bottom: 24, width: 48, height: 48, borderRadius: "50%", border: "1px solid " + C.accent, background: "#111a14", color: C.accent, fontSize: 21, boxShadow: "0 8px 24px rgba(0,0,0,0.4)", cursor: "pointer" } }, "✦")
            : h("div", { key: "panel", "data-assistant-panel": "1", style: { pointerEvents: "auto", position: "absolute", top: 0, right: 0, bottom: 0, width: panelWidth, maxWidth: "92vw", zIndex: 1, display: "flex", flexDirection: "column", background: C.bg, borderLeft: "1px solid " + C.border, boxShadow: "-12px 0 32px rgba(0,0,0,0.4)", color: C.text } },
                h("div", {
                    "data-assistant-resize": "1",
                    role: "separator",
                    "aria-orientation": "vertical",
                    "aria-label": "调整创作助手宽度",
                    "aria-valuemin": ASSISTANT_MIN_WIDTH,
                    "aria-valuemax": assistantMaxPanelWidth(),
                    "aria-valuenow": Math.round(panelWidth),
                    title: "拖动调整宽度，双击恢复默认",
                    onPointerMove: resizeMove,
                    onPointerUp: finishResize,
                    onPointerCancel: finishResize,
                    onLostPointerCapture: finishResize,
                    onDoubleClick: resetPanelWidth,
                    style: { position: "absolute", left: 0, top: 0, bottom: 0, width: 10, zIndex: 4, pointerEvents: "auto", cursor: "col-resize", touchAction: "none", display: "flex", alignItems: "center", justifyContent: "center", background: "transparent" },
                }, h("div", { style: { width: 3, height: 46, borderRadius: 999, background: C.border, pointerEvents: "none" } })),
                header,
                showSettings ? (dsh ? dshSettingsView : settingsView) : (transcript.length === 0 ? welcome : transcriptView),
                showSettings ? null : composer
            )
    );
    return createPortal ? createPortal(overlay, document.body) : overlay;
}


export function apply(ctx) {
    installCanvasSync(ctx);
    ctx.effect(() => ctx.canvas.canvasOverlays.register({
        id: "canvas-agent-host",
        layer: "screen",
        Component: AgentOverlay,
    }));
    ctx.effect(() => installAssistantStyle());
    ctx.effect(() => ctx.canvas.canvasOverlays.register({
        id: "canvas-agent-assistant",
        layer: "screen",
        Component: AssistantOverlay,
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
