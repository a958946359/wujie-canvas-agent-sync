import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

/**
 * Built-in canvas assistant gateway support.
 *
 * The API key never reaches the browser: the canvas client talks only to these
 * local gateway routes, and the gateway calls the configured OpenAI-compatible
 * provider. Configuration is stored in the plugin data directory, not in the
 * plugin installation directory or in a canvas project.
 */
export function installAssistantGateway(ctx, router, options = {}) {
    const dataDir = path.resolve(String(options.dataDir || path.join(process.cwd(), "canvas-agent-data")));
    const dir = path.join(dataDir, "assistant");
    const configFile = path.join(dir, "config.json");
    const refsDir = path.join(dir, "refs");
    const logger = options.logger || ctx?.gateway?.logger || console;
    const DEFAULT_BASE = "https://api.openai.com/v1";
    const MIME_EXT = {
        "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif",
        "video/mp4": ".mp4", "video/webm": ".webm", "audio/mpeg": ".mp3", "audio/wav": ".wav",
    };

    function ensureDirs() {
        fs.mkdirSync(dir, { recursive: true });
        fs.mkdirSync(refsDir, { recursive: true });
    }

    function normalizeBase(value) {
        let v = String(value || "").trim().replace(/\/+$/, "");
        if (!v) return "";
        try {
            const u = new URL(v);
            if (u.protocol !== "http:" && u.protocol !== "https:") return "";
        } catch {
            return "";
        }
        v = v.replace(/\/chat\/completions$/i, "");
        return v.replace(/\/+$/, "");
    }

    function readRaw() {
        try {
            const parsed = JSON.parse(fs.readFileSync(configFile, "utf8"));
            return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
        } catch {
            return {};
        }
    }

    function currentConfig() {
        const raw = readRaw();
        return {
            baseUrl: normalizeBase(raw.baseUrl) || DEFAULT_BASE,
            model: String(raw.model || "").trim(),
            apiKey: String(raw.apiKey || "").trim(),
        };
    }

    function publicConfig() {
        const c = currentConfig();
        return {
            ok: true,
            baseUrl: c.baseUrl,
            model: c.model,
            hasKey: Boolean(c.apiKey),
            keyHint: c.apiKey ? "••••" + c.apiKey.slice(-4) : "",
            configured: Boolean(c.apiKey && c.model),
        };
    }

    function saveConfig(patch) {
        const cur = currentConfig();
        const next = { ...cur };
        if (patch && patch.baseUrl !== undefined) {
            const base = normalizeBase(patch.baseUrl);
            if (!base) {
                const error = new Error("接口地址必须是 http(s) 地址，例如 https://api.openai.com/v1");
                error.status = 400;
                error.code = "invalid_base_url";
                throw error;
            }
            next.baseUrl = base;
        }
        if (patch && typeof patch.model === "string") next.model = patch.model.trim();
        if (patch && typeof patch.apiKey === "string" && patch.apiKey.trim() !== "") next.apiKey = patch.apiKey.trim();
        if (patch && patch.clearKey === true) next.apiKey = "";
        ensureDirs();
        const tmp = configFile + ".tmp-" + process.pid + "-" + Date.now();
        fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
        fs.renameSync(tmp, configFile);
        try { fs.chmodSync(configFile, 0o600); } catch {}
        return next;
    }

    function sendError(res, status, code, message) {
        if (!res.headersSent) res.status(status).json({ ok: false, error: message, code });
    }

    async function fetchJson(url, init, timeoutMs = 120000) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(new Error("request timed out")), timeoutMs);
        try {
            const response = await fetch(url, { ...init, signal: controller.signal });
            const text = await response.text();
            let data = null;
            try { data = JSON.parse(text); } catch {}
            return { response, text, data };
        } finally {
            clearTimeout(timer);
        }
    }

    function upstreamErrorText(status, text) {
        let detail = "";
        try {
            const parsed = JSON.parse(text);
            detail = parsed?.error?.message || parsed?.message || parsed?.error || "";
        } catch {
            detail = String(text || "").slice(0, 300);
        }
        if (typeof detail !== "string") detail = JSON.stringify(detail).slice(0, 300);
        if (status === 401 || status === 403) return "API Key 被上游拒绝，请检查 Key 是否有效（HTTP " + status + "）";
        if (status === 429) return "上游限流或额度不足（HTTP 429）" + (detail ? "：" + detail : "");
        return "上游返回 HTTP " + status + (detail ? "：" + detail : "");
    }

    router.get("/api/plugins/canvas-agent/assistant/config", (_req, res) => {
        res.json(publicConfig());
    });

    router.post("/api/plugins/canvas-agent/assistant/config", (req, res) => {
        try {
            const body = req.body && typeof req.body === "object" ? req.body : {};
            saveConfig(body);
            res.json(publicConfig());
        } catch (error) {
            sendError(res, error.status || 400, error.code || "config_failed", error.message || String(error));
        }
    });

    router.post("/api/plugins/canvas-agent/assistant/models", async (_req, res) => {
        const cfg = currentConfig();
        if (!cfg.apiKey) return sendError(res, 400, "key_missing", "请先填写并保存 API Key");
        try {
            const { response, text, data } = await fetchJson(cfg.baseUrl + "/models", {
                method: "GET",
                headers: { authorization: "Bearer " + cfg.apiKey, accept: "application/json" },
            }, 30000);
            if (!response.ok) return sendError(res, 502, "upstream_error", upstreamErrorText(response.status, text));
            const rows = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [];
            const models = rows.map((row) => row?.id || row?.name || row?.model).filter((id) => typeof id === "string" && id.trim());
            res.json({ ok: true, models: Array.from(new Set(models)).sort() });
        } catch (error) {
            sendError(res, 502, "network_error", "无法连接模型服务：" + (error?.message || String(error)));
        }
    });

    router.post("/api/plugins/canvas-agent/assistant/chat", async (req, res) => {
        const body = req.body && typeof req.body === "object" ? req.body : {};
        const messages = Array.isArray(body.messages) ? body.messages : [];
        if (!messages.length) return sendError(res, 400, "messages_required", "缺少对话消息");
        const cfg = currentConfig();
        if (!cfg.apiKey) return sendError(res, 400, "key_missing", "请先在助手设置里填写 API Key");
        const model = String(body.model || cfg.model || "").trim();
        if (!model) return sendError(res, 400, "model_missing", "请先在助手设置里填写模型名称");
        const payload = {
            model,
            messages,
            stream: false,
            temperature: Number.isFinite(Number(body.temperature)) ? Number(body.temperature) : 0.7,
            max_tokens: Number.isFinite(Number(body.max_tokens)) ? Math.max(64, Math.min(32000, Math.round(Number(body.max_tokens)))) : 4096,
        };
        if (Array.isArray(body.tools) && body.tools.length > 0) {
            payload.tools = body.tools;
            payload.tool_choice = "auto";
        }
        try {
            const { response, text, data } = await fetchJson(cfg.baseUrl + "/chat/completions", {
                method: "POST",
                headers: { "content-type": "application/json", authorization: "Bearer " + cfg.apiKey },
                body: JSON.stringify(payload),
            }, 120000);
            if (!response.ok) return sendError(res, 502, "upstream_error", upstreamErrorText(response.status, text));
            if (!data || typeof data !== "object") return sendError(res, 502, "empty_response", "上游返回了无法解析的响应");
            const choice = Array.isArray(data.choices) ? data.choices[0] : null;
            const message = choice?.message;
            if (!message || typeof message !== "object") return sendError(res, 502, "empty_response", "上游返回了空内容");
            let content = "";
            if (typeof message.content === "string") content = message.content;
            else if (Array.isArray(message.content)) content = message.content.map((part) => typeof part === "string" ? part : part?.text || part?.content || "").join("");
            const calls = Array.isArray(message.tool_calls) ? message.tool_calls.map((call, index) => ({
                id: String(call?.id || ("call_" + Date.now() + "_" + index)),
                type: "function",
                function: {
                    name: String(call?.function?.name || call?.name || ""),
                    arguments: typeof call?.function?.arguments === "string" ? call.function.arguments : JSON.stringify(call?.function?.arguments ?? call?.arguments ?? {}),
                },
            })).filter((call) => call.function.name) : [];
            const contentString = content || (calls.length ? "" : " ");
            res.json({
                ok: true,
                message: { role: "assistant", content: contentString, ...(calls.length ? { tool_calls: calls } : {}) },
                model: data.model || model,
                usage: data.usage || null,
            });
        } catch (error) {
            logger?.warn?.("[canvas-agent] assistant chat failed: " + (error?.message || error));
            sendError(res, 502, "network_error", "无法连接模型服务：" + (error?.message || String(error)));
        }
    });

    router.post("/api/plugins/canvas-agent/assistant/materialize", async (req, res) => {
        const body = req.body && typeof req.body === "object" ? req.body : {};
        let bytes;
        try {
            bytes = Buffer.from(String(body.dataBase64 || ""), "base64");
        } catch {
            bytes = null;
        }
        if (!bytes || bytes.length === 0) return sendError(res, 400, "empty_asset", "缺少素材数据");
        if (bytes.length > 128 * 1024 * 1024) return sendError(res, 413, "asset_too_large", "素材超过 128 MB 上限");
        const mime = /^(image|video|audio)\//i.test(String(body.mime || "")) ? String(body.mime) : "application/octet-stream";
        const rawName = String(body.fileName || body.title || "canvas-asset");
        const extFromName = path.extname(rawName).toLowerCase();
        const ext = MIME_EXT[mime.toLowerCase()] || (/^\.[a-z0-9]{1,8}$/.test(extFromName) ? extFromName : ".bin");
        const stem = rawName.replace(/\.[A-Za-z0-9]{1,8}$/, "").replace(/[^\w.\-\u4e00-\u9fff]+/g, "_").slice(0, 48) || "canvas-asset";
        const hash = crypto.createHash("sha256").update(bytes).digest("hex").slice(0, 16);
        ensureDirs();
        const target = path.join(refsDir, hash + "-" + stem + ext);
        if (!fs.existsSync(target)) fs.writeFileSync(target, bytes);
        res.json({ ok: true, path: target, bytes: bytes.length, mime, fileName: path.basename(target) });
    });
}
