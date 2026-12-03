/* ==========================================================================
   百货 · 行式批量出图
   每一行 = 模型 + 模型版本 + 提示词 + 参考图 + 比例 + 分辨率 + 次数。
   提交后按 row_key 把后端子任务状态聚合回对应行；行数据存在 localStorage。
   ========================================================================== */

(function () {
  "use strict";

  const STORAGE_KEY = "batch-image-baihuo-v1";
  const MAX_ROWS = 50;
  const MAX_COUNT = 50;
  //: 后端单次任务最多 200 张，前端提前拦住，避免提交后才报错
  const MAX_TOTAL_IMAGES = 200;
  const MAX_FILE_BYTES = 25 * 1024 * 1024;
  //: 缩略图加载前的透明占位，避免出现浏览器默认的破图图标
  const BLANK_IMG = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";

  const FALLBACK_MODELS = [
    { id: "GPT Image 2.5 sunburst", name: "GPT Image 2.5 sunburst", aspect_ratios: ["auto", "1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "21:9", "9:21", "2:1", "1:2", "3:1", "1:3"], image_sizes: [], supports_quality: true },
    { id: "gpt-image-2.5-flare-1K", name: "gpt-image-2.5-flare-1K", aspect_ratios: ["auto", "1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "21:9", "9:21", "2:1", "1:2", "3:1", "1:3"], image_sizes: [], supports_quality: true },
    { id: "GPT-Image-2-L", name: "GPT-Image-2-L", aspect_ratios: ["auto", "1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "21:9", "9:21", "2:1", "1:2", "3:1", "1:3"], image_sizes: [], supports_quality: true },
    { id: "nano-banana-2", name: "nano-banana-2", aspect_ratios: ["auto", "1:1", "3:2", "2:3", "16:9", "9:16", "21:9", "5:4", "4:5", "1:4", "4:1", "1:8", "8:1", "4:3", "3:4"], image_sizes: ["1K", "2K", "4K"], supports_quality: false },
    { id: "Nano Banana 2.1", name: "Nano Banana 2.1", aspect_ratios: ["auto", "1:1", "3:2", "2:3", "16:9", "9:16", "21:9", "5:4", "4:5", "1:4", "4:1", "1:8", "8:1", "4:3", "3:4"], image_sizes: ["1K", "2K", "4K"], supports_quality: false },
    { id: "nano-banana-pro", name: "nano-banana-pro", aspect_ratios: ["auto", "1:1", "16:9", "9:16", "21:9", "2:3", "3:2", "4:3", "3:4", "4:5", "5:4"], image_sizes: ["1K", "2K", "4K"], supports_quality: false },
  ];

  const PROVIDERS = [
    { id: "gpt", label: "GPT" },
    { id: "nano", label: "Nano" },
  ];

  const state = {
    rows: [],
    selected: new Set(),
    // 百货全局保存地址（空 = 回退到设置里的输出目录\百货）
    outputDir: "",
    // 结果目录结构：row = 一行一个文件夹，flat = 全部放一个文件夹
    folderMode: "row",
    models: FALLBACK_MODELS,
    prices: {},
    settings: null,
    credit: null,
    jobId: null,
    jobStatus: "",
    jobSummary: "",
    jobCounts: { success: 0, failed: 0, total: 0 },
    pollTimer: null,
    pollInFlight: false,
    pollFailures: 0,
    lastSig: "",
    lastFocused: null,
    initialized: false,
    initPromise: null,
    activeRowId: null,
    uploadRowId: "",
    pathRowId: "",
    refBusyRowId: "",
    picker: { mode: "", rowId: "" },
    resultsRowId: "",
    submitting: false,
    clearArmed: false,
    clearTimer: null,
    toastTimer: null,
    thumbCache: new Map(),
    rawCache: new Map(),
    newRowIds: new Set(),
    focusRowId: "",
    listenersBound: false,
    bulk: { model: "", ratio: "", size: "", count: 1 },
    lastDeleted: null,
    saveWarned: false,
    saveTimer: null,
    savePending: false,
  };

  /* ---------- 小工具 ---------- */

  const $ = (id) => document.getElementById(id);
  const token = () => window.__APP_TOKEN__ || "";

  function uid() {
    return "r" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  }

  function escapeHtml(value) {
    return String(value ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;");
  }

  function basename(path) {
    const text = String(path || "");
    const parts = text.split(/[\\/]/);
    return parts[parts.length - 1] || text;
  }

  function formatInt(value) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.round(number).toLocaleString("zh-CN") : "0";
  }

  function currentView() {
    return location.hash.replace(/^#\/?/, "") === "baihuo" ? "baihuo" : "batch";
  }

  async function bhApi(path, options = {}) {
    const { timeoutMs = 20000, ...rest } = options;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetch(path, {
        ...rest,
        signal: controller.signal,
        headers: {
          "Content-Type": "application/json",
          "X-Auth-Token": token(),
          ...(rest.headers || {}),
        },
      });
    } catch (err) {
      if (err && err.name === "AbortError") throw new Error("请求超时，请检查网络或上游服务");
      throw err;
    } finally {
      clearTimeout(timer);
    }
    let payload = null;
    try {
      payload = await response.json();
    } catch (_) {
      payload = null;
    }
    if (!response.ok) {
      if (response.status === 401) {
        throw new Error("访问令牌已失效，请刷新页面（服务重启后令牌会更新）");
      }
      const detail = (payload ? (payload.detail || payload.message) : null) || `请求失败 (${response.status})`;
      throw new Error(formatErrorDetail(detail));
    }
    return payload;
  }

  function formatErrorDetail(detail) {
    if (typeof detail === "string") return detail;
    if (Array.isArray(detail) && detail.length) {
      const first = detail[0];
      if (first && typeof first.msg === "string") {
        return first.msg.replace(/^Value error,\s*/, "");
      }
    }
    try {
      return JSON.stringify(detail);
    } catch (_) {
      return "请求失败";
    }
  }

  function toast(message, kind = "", action = null, duration = 0) {
    const node = $("bh-toast");
    if (!node) return;
    node.replaceChildren();
    const text = document.createElement("span");
    text.className = "bh-toast-text";
    text.textContent = message;
    node.appendChild(text);
    if (action && typeof action.onClick === "function") {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "bh-toast-action";
      button.textContent = action.label || "撤销";
      button.addEventListener("click", () => {
        node.hidden = true;
        action.onClick();
      });
      node.appendChild(button);
    }
    node.classList.toggle("is-error", kind === "error");
    node.classList.toggle("is-success", kind === "success");
    node.hidden = false;
    clearTimeout(state.toastTimer);
    const ttl = duration || (kind === "error" ? 5200 : action ? 6000 : 3200);
    state.toastTimer = setTimeout(() => {
      node.hidden = true;
    }, ttl);
  }

  function refreshIcons() {
    if (typeof window.refreshIcons === "function") window.refreshIcons();
  }

  /* ---------- 模型 ---------- */

  function providerOf(modelId) {
    return /nano/i.test(String(modelId || "")) ? "nano" : "gpt";
  }

  function modelInfo(modelId) {
    return state.models.find((item) => item.id === modelId) || state.models[0] || FALLBACK_MODELS[0];
  }

  function modelsOf(provider) {
    const list = state.models.filter((item) => providerOf(item.id) === provider);
    return list.length ? list : state.models;
  }

  function ratiosOf(modelId) {
    const ratios = modelInfo(modelId).aspect_ratios || ["1:1"];
    return ratios.length ? ratios : ["1:1"];
  }

  function sizesOf(modelId) {
    return modelInfo(modelId).image_sizes || [];
  }

  function defaultModel() {
    const fromSettings = state.settings && state.settings.model;
    if (fromSettings && state.models.some((item) => item.id === fromSettings)) return fromSettings;
    return (state.models[0] || FALLBACK_MODELS[0]).id;
  }

  function makeRow(seed = {}) {
    const model = seed.model && state.models.some((item) => item.id === seed.model)
      ? seed.model
      : defaultModel();
    const ratios = ratiosOf(model);
    const sizes = sizesOf(model);
    const ratio = seed.ratio && ratios.includes(seed.ratio)
      ? seed.ratio
      : (ratios.includes("9:16") ? "9:16" : ratios[0]);
    const size = sizes.length
      ? (seed.size && sizes.includes(seed.size) ? seed.size : sizes[0])
      : "";
    return {
      id: seed.id || uid(),
      model,
      ratio,
      size,
      count: clampCount(seed.count),
      prompt: String(seed.prompt || ""),
      // 本行专属保存地址（空 = 跟随百货全局地址）
      outputDir: String(seed.outputDir || ""),
      refs: Array.isArray(seed.refs)
        ? seed.refs
            .filter((ref) => ref && ref.path)
            .map((ref) => ({ path: String(ref.path), name: String(ref.name || basename(ref.path)) }))
        : [],
      status: ["ready", "submitting", "generating", "success", "failed", "cancelled"].includes(seed.status)
        ? seed.status
        : "ready",
      message: String(seed.message || ""),
      jobId: String(seed.jobId || ""),
      outputs: Array.isArray(seed.outputs)
        ? seed.outputs
            .filter((item) => item && item.path)
            .map((item) => ({ path: String(item.path), name: String(item.name || basename(item.path)), url: String(item.url || "") }))
        : [],
      // 重试失败行时暂时保留旧结果，等新任务结束后与新增结果合并
      retainedOutputs: Array.isArray(seed.retainedOutputs)
        ? seed.retainedOutputs
            .filter((item) => item && item.path)
            .map((item) => ({ path: String(item.path), name: String(item.name || basename(item.path)), url: String(item.url || "") }))
        : [],
    };
  }

  function clampCount(value) {
    const number = Math.round(Number(value));
    if (!Number.isFinite(number)) return 1;
    return Math.max(1, Math.min(number, MAX_COUNT));
  }

  /* ---------- 持久化 ---------- */

  function loadStored() {
    let parsed = null;
    try {
      parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
    } catch (_) {
      parsed = null;
    }
    if (Array.isArray(parsed)) {
      // 早期结构：直接存了数组
      return {
        rows: parsed.slice(0, MAX_ROWS).map((item) => makeRow(item)),
        jobId: null,
        outputDir: "",
        folderMode: "row",
      };
    }
    if (parsed && Array.isArray(parsed.rows)) {
      return {
        rows: parsed.rows.slice(0, MAX_ROWS).map((item) => makeRow(item)),
        jobId: parsed.jobId ? String(parsed.jobId) : null,
        outputDir: parsed.outputDir ? String(parsed.outputDir) : "",
        folderMode: parsed.folderMode === "flat" ? "flat" : "row",
      };
    }
    return { rows: null, jobId: null, outputDir: "", folderMode: "row" };
  }

  function saveRows() {
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          rows: state.rows.map((row) => ({
            id: row.id,
            model: row.model,
            ratio: row.ratio,
            size: row.size,
            count: row.count,
            prompt: row.prompt,
            outputDir: row.outputDir,
            refs: row.refs,
            status: row.status,
            message: row.message,
            jobId: row.jobId,
            outputs: row.outputs,
            retainedOutputs: row.retainedOutputs,
          })),
          jobId: state.jobId,
          outputDir: state.outputDir,
          folderMode: state.folderMode,
          savedAt: Date.now(),
        })
      );
    } catch (_) {
      // localStorage 满了不打断出图，但必须让用户知道刷新会丢内容
      if (!state.saveWarned) {
        state.saveWarned = true;
        toast("浏览器本地存储写入失败，刷新后表格可能丢失，请先提交或减少行数", "error", null, 7000);
      }
    }
  }

  function scheduleSaveRows() {
    clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(() => {
      state.saveTimer = null;
      saveRows();
    }, 250);
  }

  function flushRows() {
    if (state.saveTimer) {
      clearTimeout(state.saveTimer);
      state.saveTimer = null;
      saveRows();
    }
  }

  /* ---------- 选择状态 ---------- */

  function selectedRows() {
    return state.rows.filter((row) => state.selected.has(row.id));
  }

  function readyRows() {
    return state.rows.filter((row) => row.status === "ready" && row.prompt.trim());
  }

  function willGenerate() {
    return readyRows().reduce((sum, row) => sum + row.count, 0);
  }

  function isJobRunning() {
    return !!state.jobId && !["completed", "failed", "cancelled"].includes(state.jobStatus);
  }

  function rowIsActive(row) {
    return row.status === "submitting" || row.status === "generating";
  }

  /* ---------- 渲染 ---------- */

  const el = {
    rows: $("bh-rows"),
    empty: $("bh-empty"),
    table: document.querySelector(".bh-table"),
    summary: $("bh-summary"),
    selectedCount: $("bh-selected-count"),
    deleteCount: $("bh-delete-count"),
    successCount: $("bh-success-count"),
    failedCount: $("bh-failed-count"),
    checkAll: $("bh-check-all"),
    duplicate: $("bh-duplicate"),
    deleteSelected: $("bh-delete-selected"),
    clear: $("bh-clear"),
    clearLabel: $("bh-clear-label"),
    clearSuccess: $("bh-clear-success"),
    clearFailed: $("bh-clear-failed"),
    retryFailed: $("bh-retry-failed"),
    retryCount: $("bh-retry-count"),
    bulk: $("bh-bulk-open"),
    add1: $("bh-add-1"),
    add5: $("bh-add-5"),
    submit: $("bh-submit"),
    submitLabel: $("bh-submit-label"),
    cancel: $("bh-cancel"),
    cost: $("bh-cost-text"),
    outputDir: $("bh-output-dir"),
    outputPick: $("bh-output-pick"),
    outputClear: $("bh-output-clear"),
    folders: $("bh-folders"),
    toast: $("bh-toast"),
    fileInput: $("bh-file-input"),
  };

  function providerOptionsHtml(provider) {
    return PROVIDERS.map(
      (item) => `<option value="${item.id}"${item.id === provider ? " selected" : ""}>${item.label}</option>`
    ).join("");
  }

  // 模型价格与「批量出图」页对齐：下拉里带（N积分/次），选中后下面再标一次
  function modelPriceText(modelId) {
    const entry = state.prices && state.prices[modelId];
    if (!entry) return "";
    const text = entry.price_text || entry.priceText;
    if (typeof text === "string" && text.trim()) return text.trim();
    const once = Number(entry.price_once);
    if (entry.price_type === "per_request" && Number.isFinite(once) && once > 0) {
      return `${once} 积分/次`;
    }
    return "";
  }

  function versionOptionLabel(modelId) {
    const price = modelPriceText(modelId);
    return price ? `${modelId}（${price}）` : modelId;
  }

  function versionOptionsHtml(row) {
    return modelsOf(providerOf(row.model))
      .map((item) => `<option value="${escapeHtml(item.id)}"${item.id === row.model ? " selected" : ""}>${escapeHtml(versionOptionLabel(item.id))}</option>`)
      .join("");
  }

  function priceHintText(modelId) {
    const price = modelPriceText(modelId);
    // 价格没取到就留空，和「批量出图」页一致；页脚会提示「部分模型价格未知」
    return price ? `当前价格：${price}` : "";
  }

  // 价格是异步补齐的：只改选项文字和提示，不重绘表格，避免打断正在输入的内容
  function refreshPriceLabels() {
    if (!el.rows) return;
    state.rows.forEach((row) => {
      const tr = el.rows.querySelector(`tr[data-row-id="${CSS.escape(row.id)}"]`);
      if (!tr) return;
      const select = tr.querySelector('[data-role="version"]');
      if (select) {
        Array.from(select.options).forEach((option) => {
          option.textContent = versionOptionLabel(option.value);
        });
      }
      const hint = tr.querySelector(".bh-model-price");
      if (hint) {
        hint.textContent = priceHintText(row.model);
        hint.classList.toggle("is-unknown", !modelPriceText(row.model));
      }
    });
  }

  function ratioOptionsHtml(row) {
    return ratiosOf(row.model)
      .map((value) => `<option value="${escapeHtml(value)}"${value === row.ratio ? " selected" : ""}>${escapeHtml(value)}</option>`)
      .join("");
  }

  function sizeOptionsHtml(row) {
    const sizes = sizesOf(row.model);
    if (!sizes.length) return `<option value="">—</option>`;
    return sizes.map((value) => `<option value="${escapeHtml(value)}"${value === row.size ? " selected" : ""}>${escapeHtml(value)}</option>`).join("");
  }

  function refsHtml(row) {
    const list = row.refs
      .map((ref, index) => {
        const isSource = index === 0;
        const label = ref.name || basename(ref.path);
        return `
        <li class="bh-ref${isSource ? " is-source" : ""}">
          <img class="bh-ref-thumb" src="${BLANK_IMG}" data-thumb="${escapeHtml(ref.path)}" alt="" loading="lazy" />
          <span class="bh-ref-role">${isSource ? "源图" : `图${index + 1}`}</span>
          <span class="bh-ref-name" title="${escapeHtml(ref.path)}">${escapeHtml(label)}</span>
          ${
            isSource
              ? ""
              : `<button class="bh-ref-promote" type="button" data-act="make-source" data-ref-index="${index}" title="把这张移到第一位，作为源图和结果命名依据" aria-label="把 ${escapeHtml(label)} 设为源图">设为源图</button>`
          }
          <button class="bh-ref-remove" type="button" data-act="remove-ref" data-ref-index="${index}" title="移除这张参考图" aria-label="移除 ${escapeHtml(label)}">
            <i data-lucide="x"></i>
          </button>
        </li>`;
      })
      .join("");

    const empty = row.refs.length
      ? ""
      : `<div class="bh-ref-empty" title="张数不限；第一张作为源图，用于结果命名">拖入 / 粘贴图片，张数不限；第一张为源图</div>`;
    const busy = state.refBusyRowId === row.id ? " is-busy" : "";
    const pathOpen = state.pathRowId === row.id;
    const pathForm = pathOpen
      ? `<div class="bh-ref-path">
          <input type="text" data-role="ref-path" placeholder="粘贴本机图片完整路径" value="" />
          <button class="btn secondary" type="button" data-act="path-confirm">确定</button>
          <button class="btn ghost" type="button" data-act="path-cancel">取消</button>
        </div>`
      : "";

    return `
      <div class="bh-refs${busy}" data-drop-row="${row.id}">
        ${list ? `<ul class="bh-ref-list">${list}</ul>` : ""}
        ${empty}
        <div class="bh-ref-actions">
          <button class="bh-ref-action" type="button" data-act="upload">上传</button>
          <span class="bh-ref-sep" aria-hidden="true">|</span>
          <button class="bh-ref-action" type="button" data-act="gallery">画廊选图</button>
          <span class="bh-ref-sep" aria-hidden="true">|</span>
          <button class="bh-ref-action" type="button" data-act="used">已用图片</button>
          <span class="bh-ref-sep" aria-hidden="true">|</span>
          <button class="bh-ref-action" type="button" data-act="path">输入</button>
          <span class="bh-ref-sep" aria-hidden="true">|</span>
          <button class="bh-ref-action is-danger" type="button" data-act="clear-refs"${row.refs.length ? "" : " disabled"}>清空</button>
        </div>
        ${pathForm}
      </div>`;
  }

  function statusHtml(row) {
    const labels = {
      ready: "就绪",
      submitting: "提交中",
      generating: "生成中",
      success: "成功",
      failed: "失败",
      cancelled: "已取消",
    };
    const status = row.status || "ready";
    // 提示词为空的行不参与提交，标签也要和汇总的「就绪」口径一致
    const draft = status === "ready" && !String(row.prompt || "").trim();
    const cssStatus = draft ? "draft" : status;
    const label = draft ? "待填写" : (labels[status] || "就绪");
    const sub = draft ? "" : statusSubText(row);
    return `
      <span class="bh-status ${cssStatus}">
        <span class="bh-status-dot" aria-hidden="true"></span>
        <span>${label}</span>
      </span>
      ${sub ? `<span class="bh-status-sub${status === "failed" ? " is-error" : ""}" title="${escapeHtml(sub)}">${escapeHtml(sub)}</span>` : ""}`;
  }

  function updateStatusCell(row) {
    if (!el.rows) return;
    const tr = el.rows.querySelector(`tr[data-row-id="${CSS.escape(row.id)}"]`);
    if (!tr) return;
    const cell = tr.querySelector(".bh-cell-status");
    if (cell) cell.innerHTML = statusHtml(row);
  }

  function announce(text) {
    const node = $("bh-live");
    if (!node) return;
    node.textContent = "";
    window.setTimeout(() => {
      node.textContent = text;
    }, 30);
  }

  function statusSubText(row) {
    if (row.status === "failed") {
      return shorten(row.message || "生成失败", 26);
    }
    if (row.status === "generating" || row.status === "submitting") {
      return row.message ? shorten(row.message, 22) : "";
    }
    if (row.status === "success" && row.outputs.length > 1) {
      return `${row.outputs.length} 张`;
    }
    return "";
  }

  function shorten(text, limit) {
    const value = String(text || "").replace(/\s+/g, " ").trim();
    return value.length > limit ? `${value.slice(0, limit - 1)}…` : value;
  }

  function actionsHtml(row) {
    const hasOutputs = row.outputs.length > 0;
    const locked = rowIsActive(row);
    const canRerun = !!String(row.prompt || "").trim() && !locked && !isJobRunning();
    const blocked = isJobRunning() && locked;
    return `
      <div class="bh-row-actions">
        <button class="bh-icon-btn${hasOutputs ? " is-active" : ""}" type="button" data-act="results" title="${hasOutputs ? "查看生成结果" : "暂无生成结果"}" aria-label="查看生成结果"${hasOutputs ? "" : " disabled"}>
          <i data-lucide="images"></i>
        </button>
        <button class="bh-icon-btn" type="button" data-act="rerun" title="重跑这一行（会消耗积分）" aria-label="重跑这一行"${canRerun ? "" : " disabled"}>
          <i data-lucide="rotate-cw"></i>
        </button>
        <button class="bh-icon-btn" type="button" data-act="duplicate" title="复制这一行" aria-label="复制这一行"${blocked ? " disabled" : ""}>
          <i data-lucide="copy"></i>
        </button>
        <button class="bh-icon-btn danger" type="button" data-act="delete" title="删除这一行" aria-label="删除这一行"${blocked ? " disabled" : ""}>
          <i data-lucide="trash-2"></i>
        </button>
      </div>`;
  }

  function rowHtml(row, index) {
    const isSelected = state.selected.has(row.id);
    const isNew = state.newRowIds.has(row.id);
    const sizes = sizesOf(row.model);
    return `
      <tr class="bh-row${isSelected ? " is-selected" : ""}${isNew ? " is-new" : ""}" data-row-id="${escapeHtml(row.id)}">
        <td class="bh-cell-check">
          <input class="bh-check" type="checkbox" data-role="select" aria-label="选择第 ${index + 1} 行"${isSelected ? " checked" : ""} />
        </td>
        <td class="bh-cell-index" title="Alt+↑ / Alt+↓ 调整行顺序">${index + 1}</td>
        <td class="bh-cell-model" data-label="模型">
          <div class="bh-model-pick" data-provider="${providerOf(row.model)}">
            <span class="bh-provider-dot" aria-hidden="true"></span>
            <select class="bh-select" data-role="provider" aria-label="第 ${index + 1} 行模型">
              ${providerOptionsHtml(providerOf(row.model))}
            </select>
          </div>
        </td>
        <td class="bh-cell-version" data-label="模型版本">
          <select class="bh-select" data-role="version" aria-label="第 ${index + 1} 行模型版本">
            ${versionOptionsHtml(row)}
          </select>
          <span class="bh-model-price${modelPriceText(row.model) ? "" : " is-unknown"}">${escapeHtml(priceHintText(row.model))}</span>
        </td>
        <td class="bh-cell-prompt">
          <textarea class="bh-prompt" data-role="prompt" spellcheck="false" title="Ctrl+Enter 提交 · Alt+Enter 在下方新增一行" placeholder="描述这张商品图：主体、场景、光线、构图…">${escapeHtml(row.prompt)}</textarea>
        </td>
        <td class="bh-cell-refs">${refsHtml(row)}</td>
        <td class="bh-cell-ratio" data-label="比例">
          <select class="bh-select" data-role="ratio" aria-label="第 ${index + 1} 行比例">
            ${ratioOptionsHtml(row)}
          </select>
        </td>
        <td class="bh-cell-res" data-label="分辨率">
          <select class="bh-select" data-role="size" aria-label="第 ${index + 1} 行分辨率"${sizes.length ? "" : " disabled"}>
            ${sizeOptionsHtml(row)}
          </select>
        </td>
        <td class="bh-cell-count" data-label="次数">
          <div class="bh-stepper">
            <button class="bh-step" type="button" data-act="count-dec" title="减少一次" aria-label="减少次数"${row.count <= 1 ? " disabled" : ""}>
              <i data-lucide="minus"></i>
            </button>
            <input class="bh-count-input" type="number" min="1" max="${MAX_COUNT}" step="1" inputmode="numeric" data-role="count" value="${row.count}" aria-label="第 ${index + 1} 行生成次数" />
            <button class="bh-step" type="button" data-act="count-inc" title="增加一次" aria-label="增加次数"${row.count >= MAX_COUNT ? " disabled" : ""}>
              <i data-lucide="plus"></i>
            </button>
          </div>
        </td>
        <td class="bh-cell-out" data-label="保存到">
          <div class="bh-out-pick">
            <input class="bh-out-input" type="text" spellcheck="false" data-role="row-output"
                   value="${escapeHtml(row.outputDir || "")}"
                   placeholder="跟随全局"
                   title="${escapeHtml(row.outputDir || "留空则保存到百货全局地址")}"
                   aria-label="第 ${index + 1} 行保存目录" />
            <button class="bh-icon-btn${row.outputDir ? " is-set" : ""}" type="button" data-act="pick-out"
                    title="选择保存文件夹" aria-label="选择第 ${index + 1} 行保存文件夹">
              <i data-lucide="folder"></i>
            </button>
          </div>
        </td>
        <td class="bh-cell-status">${statusHtml(row)}</td>
        <td class="bh-cell-actions">${actionsHtml(row)}</td>
      </tr>`;
  }

  function addRowHtml() {
    return `<tr class="bh-add-row">
      <td colspan="12">
        <button type="button" data-act="add-row">
          <i data-lucide="plus"></i>
          <span>新增 1 行</span>
        </button>
      </td>
    </tr>`;
  }

  function focusSnapshot() {
    const active = document.activeElement;
    if (!active || !el.rows || !el.rows.contains(active)) return null;
    const tr = active.closest("tr[data-row-id]");
    const role = active.getAttribute("data-role");
    if (!tr || !role) return null;
    const snapshot = { rowId: tr.getAttribute("data-row-id"), role };
    if (active.tagName === "TEXTAREA") {
      snapshot.start = active.selectionStart;
      snapshot.end = active.selectionEnd;
    }
    return snapshot;
  }

  function restoreFocus(snapshot) {
    if (!snapshot) return false;
    const node = el.rows.querySelector(
      `tr[data-row-id="${CSS.escape(snapshot.rowId)}"] [data-role="${snapshot.role}"]`
    );
    if (!node) return false;
    node.focus({ preventScroll: true });
    if (typeof snapshot.start === "number" && typeof node.setSelectionRange === "function") {
      try {
        node.setSelectionRange(snapshot.start, snapshot.end);
      } catch (_) {
        // number 输入框不支持选区，忽略即可
      }
    }
    return true;
  }

  function render() {
    if (!el.rows) return;
    // 改模型、加参考图都会整表重绘；记住焦点，避免键盘操作被打断
    const snapshot = focusSnapshot();
    el.rows.innerHTML = state.rows.map((row, index) => rowHtml(row, index)).join("") + addRowHtml();
    state.rows.forEach((row) => {
      const tr = el.rows.querySelector(`tr[data-row-id="${CSS.escape(row.id)}"]`);
      if (tr) tr.dataset.actionState = rowActionState(row);
    });
    const isEmpty = state.rows.length === 0;
    if (el.table) el.table.hidden = isEmpty;
    if (el.empty) el.empty.hidden = !isEmpty;
    state.newRowIds.clear();
    updateToolbar();
    updateFooter();
    hydrateThumbs(el.rows);
    el.rows.querySelectorAll(".bh-prompt").forEach(autoGrow);
    if (state.focusRowId) {
      const target = el.rows.querySelector(
        `tr[data-row-id="${CSS.escape(state.focusRowId)}"] [data-role="prompt"]`
      );
      state.focusRowId = "";
      if (target) target.focus();
    } else {
      restoreFocus(snapshot);
    }
    refreshIcons();
  }

  function rowActionState(row) {
    return [
      row.status,
      String(Boolean(String(row.prompt || "").trim())),
      row.outputs.length,
      isJobRunning() ? "1" : "0",
    ].join("|");
  }

  function renderRowStatus(row) {
    if (!el.rows) return;
    const tr = el.rows.querySelector(`tr[data-row-id="${CSS.escape(row.id)}"]`);
    if (!tr) return;
    const statusCell = tr.querySelector(".bh-cell-status");
    if (statusCell) statusCell.innerHTML = statusHtml(row);
    const actionsCell = tr.querySelector(".bh-cell-actions");
    const actionState = rowActionState(row);
    // 轮询期间状态没变就不要重建整组操作按钮，否则正在用键盘/鼠标操作
    // 的用户会丢失焦点。
    if (actionsCell && tr.dataset.actionState !== actionState) {
      actionsCell.innerHTML = actionsHtml(row);
      tr.dataset.actionState = actionState;
    }
    const providerWrap = tr.querySelector(".bh-model-pick");
    if (providerWrap) providerWrap.setAttribute("data-provider", providerOf(row.model));
  }

  function updateToolbar() {
    const total = state.rows.length;
    const ready = readyRows().length;
    const will = willGenerate();
    const success = state.rows.filter((row) => row.status === "success").length;
    const failed = state.rows.filter((row) => row.status === "failed" || row.status === "cancelled").length;
    const selected = state.selected.size;

    if (el.summary) {
      el.summary.innerHTML = `共 <b>${total}</b> 行 · 就绪 <b>${ready}</b> · 将生成 <b>${will}</b> 张`;
    }
    if (el.selectedCount) el.selectedCount.textContent = String(selected);
    if (el.deleteCount) el.deleteCount.textContent = String(selected);
    if (el.successCount) el.successCount.textContent = String(success);
    if (el.failedCount) el.failedCount.textContent = String(failed);
    if (el.retryCount) el.retryCount.textContent = String(failed);
    if (el.duplicate) el.duplicate.disabled = selected === 0;
    if (el.deleteSelected) el.deleteSelected.disabled = selected === 0;
    if (el.clearSuccess) el.clearSuccess.disabled = success === 0;
    if (el.clearFailed) el.clearFailed.disabled = failed === 0;
    if (el.retryFailed) el.retryFailed.disabled = failed === 0 || isJobRunning();
    if (el.bulk) el.bulk.disabled = total === 0;
    if (el.clear) el.clear.disabled = total === 0 || isJobRunning();
    if (el.checkAll) {
      const allSelected = total > 0 && selected === total;
      el.checkAll.checked = allSelected;
      el.checkAll.indeterminate = selected > 0 && !allSelected;
    }
  }

  function updateFooter() {
    const will = willGenerate();
    const ready = readyRows();
    const running = isJobRunning();
    const overLimit = will > MAX_TOTAL_IMAGES;

    if (el.submit) {
      el.submit.disabled = will === 0 || state.submitting || running || overLimit;
    }
    if (el.submitLabel) {
      el.submitLabel.textContent = state.submitting
        ? "正在提交…"
        : overLimit
          ? `超出上限（${will}/${MAX_TOTAL_IMAGES} 张）`
          : `开始提交（${will} 张）`;
    }
    if (el.cancel) el.cancel.hidden = !running;

    if (el.cost) {
      let priced = 0;
      let pricedCount = 0;
      let unknown = false;
      ready.forEach((row) => {
        const entry = state.prices[row.model];
        const once = entry ? Number(entry.price_once) : NaN;
        if (entry && entry.price_type === "per_request" && Number.isFinite(once) && once >= 0) {
          priced += once * row.count;
          pricedCount += 1;
        } else {
          unknown = true;
        }
      });
      const balance = formatBalance(state.credit);
      const credits = pricedCount > 0 ? ` · 约 ${formatInt(priced)} 积分` : "";
      const unknownText = unknown ? (pricedCount > 0 ? " · 部分模型价格未知" : " · 价格待获取") : "";
      el.cost.textContent = `本次预估：${will} 张${credits}${unknownText} / 当前余额：${balance}`;
      const costLine = el.cost.closest(".bh-cost");
      if (costLine) costLine.classList.toggle("is-over-limit", overLimit);
    }

    if (el.outputDir) {
      // 正在输入时不要用状态值覆盖，否则每敲一个字都会被打回去
      if (document.activeElement !== el.outputDir) {
        el.outputDir.value = state.outputDir || "";
      }
      const fallback = state.settings && state.settings.output_dir;
      el.outputDir.placeholder = fallback
        ? `默认：${fallback}\\百货`
        : "默认：设置里的输出目录\\百货";
      el.outputDir.title = state.outputDir || (fallback ? `${fallback}\\百货` : "");
    }

    if (el.folders) {
      const flat = state.folderMode === "flat";
      el.folders.querySelectorAll("[data-folder-mode]").forEach((button) => {
        const active = (button.getAttribute("data-folder-mode") === "flat") === flat;
        button.classList.toggle("is-active", active);
        button.setAttribute("aria-pressed", active ? "true" : "false");
      });
    }
  }

  function formatBalance(value) {
    if (value === null || value === undefined || value === "") return "--";
    const number = Number(value);
    if (!Number.isFinite(number)) return "--";
    return number.toLocaleString("zh-CN", { minimumFractionDigits: 0, maximumFractionDigits: 2 });
  }

  /* ---------- 缩略图 ---------- */

  function evictCache(cache, maxEntries) {
    while (cache.size > maxEntries) {
      const oldestKey = cache.keys().next().value;
      const promise = cache.get(oldestKey);
      cache.delete(oldestKey);
      // 被淘汰的 blob URL 必须回收，否则预览过的原图会一直占着内存
      Promise.resolve(promise)
        .then((url) => URL.revokeObjectURL(url))
        .catch(() => {});
    }
  }

  function cachedImage(cache, url, key, maxEntries = 0) {
    const existing = cache.get(key);
    if (existing) {
      // 命中后移到队尾，实现简单的 LRU
      cache.delete(key);
      cache.set(key, existing);
      return existing;
    }
    const promise = (async () => {
      const response = await fetch(url, { headers: { "X-Auth-Token": token() } });
      if (!response.ok) throw new Error("图片加载失败");
      const blob = await response.blob();
      return URL.createObjectURL(blob);
    })();
    cache.set(key, promise);
    promise.catch(() => {
      if (cache.get(key) === promise) cache.delete(key);
    });
    if (maxEntries > 0) evictCache(cache, maxEntries);
    return promise;
  }

  function thumbUrl(path, size = 44) {
    return cachedImage(
      state.thumbCache,
      `/api/thumb?size=${encodeURIComponent(size)}&path=${encodeURIComponent(path)}`,
      `t${size}:${path}`,
      600
    );
  }

  function rawUrl(path) {
    return cachedImage(
      state.rawCache,
      `/api/raw?path=${encodeURIComponent(path)}`,
      `r:${path}`,
      8
    );
  }

  async function hydrateThumbs(root) {
    if (!root) return;
    const images = Array.from(root.querySelectorAll("img[data-thumb]"));
    await Promise.all(
      images.map(async (img) => {
        const path = img.getAttribute("data-thumb");
        try {
          img.src = await thumbUrl(path, 44);
        } catch (_) {
          img.removeAttribute("data-thumb");
          img.classList.add("is-missing");
          img.alt = "图片不存在";
        }
      })
    );
  }

  /* ---------- 行操作 ---------- */

  function addRows(count) {
    if (state.rows.length + count > MAX_ROWS) {
      toast(`最多 ${MAX_ROWS} 行`, "error");
      return;
    }
    const seed = state.rows[state.rows.length - 1] || {};
    const created = [];
    for (let index = 0; index < count; index += 1) {
      const row = makeRow({
        model: seed.model,
        ratio: seed.ratio,
        size: seed.size,
      });
      state.rows.push(row);
      state.newRowIds.add(row.id);
      created.push(row);
    }
    if (created.length) state.focusRowId = created[0].id;
    state.activeRowId = created[0] ? created[0].id : state.activeRowId;
    saveRows();
    render();
    updateFooter();
  }

  function duplicateRows(rows) {
    if (!rows.length) return;
    if (state.rows.length + rows.length > MAX_ROWS) {
      toast(`最多 ${MAX_ROWS} 行`, "error");
      return;
    }
    const created = [];
    rows.forEach((row) => {
      const copy = makeRow({
        model: row.model,
        ratio: row.ratio,
        size: row.size,
        count: row.count,
        prompt: row.prompt,
        outputDir: row.outputDir,
        refs: row.refs,
      });
      const index = state.rows.findIndex((item) => item.id === row.id);
      state.rows.splice(index + 1, 0, copy);
      state.newRowIds.add(copy.id);
      created.push(copy);
    });
    state.selected = new Set(created.map((row) => row.id));
    saveRows();
    render();
  }

  function deleteRows(rows) {
    if (!rows.length) return;
    const blocked = rows.filter(rowIsActive);
    const removable = rows.filter((row) => !rowIsActive(row));
    if (!removable.length) {
      toast("正在生成的行不能删除", "error");
      return;
    }
    // 记下每行原来的位置，删除后可以用「撤销」原位放回去
    const entries = removable.map((row) => ({ row, index: state.rows.indexOf(row) }));
    const ids = new Set(removable.map((row) => row.id));
    state.rows = state.rows.filter((row) => !ids.has(row.id));
    ids.forEach((id) => state.selected.delete(id));
    state.lastDeleted = { entries };
    saveRows();
    render();
    if (blocked.length) {
      toast(`已删除 ${removable.length} 行，${blocked.length} 行正在生成未删除`, "error");
    } else {
      toast(`已删除 ${removable.length} 行`, "", { label: "撤销", onClick: undoDelete });
    }
  }

  function undoDelete() {
    const pending = state.lastDeleted;
    if (!pending || !pending.entries.length) return;
    if (state.rows.length + pending.entries.length > MAX_ROWS) {
      toast(`最多 ${MAX_ROWS} 行，无法恢复这次删除`, "error");
      return;
    }
    state.lastDeleted = null;
    // 按原下标从小到大插回，位置和删除前一致
    const entries = pending.entries.slice().sort((a, b) => a.index - b.index);
    entries.forEach((entry) => {
      const at = Math.max(0, Math.min(entry.index, state.rows.length));
      state.rows.splice(at, 0, entry.row);
    });
    state.focusRowId = entries[0] ? entries[0].row.id : "";
    saveRows();
    render();
    toast(`已恢复 ${entries.length} 行`, "success");
  }

  function clearByStatus(status) {
    // 「清空失败」也覆盖已取消的行：取消后同样需要一个回到就绪的入口
    const wanted = status === "failed" ? ["failed", "cancelled"] : [status];
    const target = state.rows.filter((row) => wanted.includes(row.status));
    if (!target.length) return;
    if (isJobRunning()) {
      toast("任务运行中，完成后再清空状态", "error");
      return;
    }
    target.forEach((row) => {
      row.status = "ready";
      row.message = "";
      row.jobId = "";
      row.retainedOutputs = [];
      // 失败行可能已经产出了部分成功的结果，清状态时保留，
      // 否则文件还在磁盘上、界面上却找不到了。
      if (status === "success") row.outputs = [];
    });
    saveRows();
    render();
    toast(
      status === "success"
        ? `已清空 ${target.length} 行成功状态，可重新提交`
        : `已清空 ${target.length} 行失败/取消状态，可重新提交`
    );
  }

  function clearAll() {
    if (isJobRunning()) {
      toast("任务正在运行，完成后再清空", "error");
      return;
    }
    if (!state.clearArmed) {
      state.clearArmed = true;
      if (el.clear) el.clear.classList.add("is-arming");
      if (el.clearLabel) el.clearLabel.textContent = "确认清空？";
      clearTimeout(state.clearTimer);
      state.clearTimer = setTimeout(() => {
        state.clearArmed = false;
        if (el.clear) el.clear.classList.remove("is-arming");
        if (el.clearLabel) el.clearLabel.textContent = "清空";
      }, 3500);
      return;
    }
    state.clearArmed = false;
    clearTimeout(state.clearTimer);
    if (el.clear) el.clear.classList.remove("is-arming");
    if (el.clearLabel) el.clearLabel.textContent = "清空";
    state.rows = [];
    state.selected.clear();
    state.jobId = null;
    state.jobStatus = "";
    state.lastDeleted = null;
    stopPolling();
    saveRows();
    render();
    toast("已清空所有行");
  }

  function moveRow(row, delta) {
    const index = state.rows.indexOf(row);
    const next = index + delta;
    if (index < 0 || next < 0 || next >= state.rows.length) return;
    state.rows.splice(index, 1);
    state.rows.splice(next, 0, row);
    state.focusRowId = row.id;
    saveRows();
    render();
  }

  function addRowAfter(row) {
    if (state.rows.length >= MAX_ROWS) {
      toast(`最多 ${MAX_ROWS} 行`, "error");
      return;
    }
    const created = makeRow({
      model: row.model,
      ratio: row.ratio,
      size: row.size,
      count: row.count,
    });
    const index = state.rows.indexOf(row);
    state.rows.splice(index + 1, 0, created);
    state.newRowIds.add(created.id);
    state.focusRowId = created.id;
    state.activeRowId = created.id;
    saveRows();
    render();
  }

  /* ---------- 状态恢复 / 重试 ---------- */

  function recoverActiveRows(message = "") {
    const active = state.rows.filter(rowIsActive);
    if (!active.length) return 0;
    active.forEach((row) => {
      row.status = "ready";
      row.message = message;
      row.jobId = "";
      row.retainedOutputs = [];
    });
    saveRows();
    render();
    return active.length;
  }

  function retryFailedRows() {
    const failed = state.rows.filter(
      (row) => (row.status === "failed" || row.status === "cancelled") && String(row.prompt || "").trim()
    );
    if (!failed.length) return;
    if (isJobRunning()) {
      toast("已有任务正在运行，请等待完成或取消", "error");
      return;
    }
    // 只补没成功的份数；已经成功的结果先挂到 retainedOutputs，
    // 等新任务结束后再和新结果合并，避免重复生成、也避免旧结果消失。
    const countOverrides = new Map();
    failed.forEach((row) => {
      const missing = Math.max(1, Math.min(MAX_COUNT, row.count - row.outputs.length));
      countOverrides.set(row.id, missing);
      if (row.outputs.length) row.retainedOutputs = row.outputs.slice();
      row.status = "ready";
      row.message = "";
    });
    saveRows();
    render();
    submitRows(failed, countOverrides);
  }

  function rerunRow(row) {
    if (!String(row.prompt || "").trim()) {
      toast("先填写提示词再重跑", "error");
      return;
    }
    if (rowIsActive(row) || isJobRunning()) {
      toast("这一行正在生成，等当前任务结束再重跑", "error");
      return;
    }
    row.status = "ready";
    row.message = "";
    saveRows();
    render();
    submitRows([row]);
  }

  /* ---------- 统一设置 ---------- */

  function bulkTargets() {
    return state.selected.size ? selectedRows() : state.rows.slice();
  }

  function bulkModelOptionsHtml(selected) {
    return PROVIDERS.map((provider) => {
      const items = modelsOf(provider.id);
      if (!items.length) return "";
      return `<optgroup label="${escapeHtml(provider.label)}">${items
        .map(
          (item) =>
            `<option value="${escapeHtml(item.id)}"${item.id === selected ? " selected" : ""}>${escapeHtml(item.id)}</option>`
        )
        .join("")}</optgroup>`;
    }).join("");
  }

  function renderBulkModel() {
    const select = $("bh-bulk-model");
    if (select) select.innerHTML = bulkModelOptionsHtml(state.bulk.model);
  }

  function renderBulkDependent() {
    const ratioSelect = $("bh-bulk-ratio");
    const sizeSelect = $("bh-bulk-size");
    const countInput = $("bh-bulk-count");
    const scope = $("bh-bulk-scope");
    if (ratioSelect) {
      ratioSelect.innerHTML = ratiosOf(state.bulk.model)
        .map(
          (value) =>
            `<option value="${escapeHtml(value)}"${value === state.bulk.ratio ? " selected" : ""}>${escapeHtml(value)}</option>`
        )
        .join("");
    }
    if (sizeSelect) {
      const sizes = sizesOf(state.bulk.model);
      sizeSelect.innerHTML = sizes.length
        ? sizes
            .map(
              (value) =>
                `<option value="${escapeHtml(value)}"${value === state.bulk.size ? " selected" : ""}>${escapeHtml(value)}</option>`
            )
            .join("")
        : `<option value="">—</option>`;
      sizeSelect.disabled = sizes.length === 0;
    }
    if (countInput) countInput.value = String(state.bulk.count);
    if (scope) {
      scope.textContent = state.selected.size
        ? `将应用到选中的 ${bulkTargets().length} 行（提示词、参考图不变）`
        : `将应用到全部 ${bulkTargets().length} 行（提示词、参考图不变）`;
    }
  }

  function openBulk() {
    if (!state.rows.length) {
      toast("先新增 1 行，再统一设置", "error");
      return;
    }
    const seed = state.rows.find((row) => row.id === state.activeRowId) || state.rows[0];
    state.bulk = { model: seed.model, ratio: seed.ratio, size: seed.size, count: seed.count };
    renderBulkModel();
    renderBulkDependent();
    openModal($("bh-bulk"), $("bh-bulk-close"));
    refreshIcons();
  }

  function closeBulk() {
    closeModal($("bh-bulk"));
  }

  function onBulkModelChange() {
    const select = $("bh-bulk-model");
    if (!select) return;
    const model = select.value;
    if (!state.models.some((item) => item.id === model)) return;
    state.bulk.model = model;
    const ratios = ratiosOf(model);
    if (!ratios.includes(state.bulk.ratio)) {
      state.bulk.ratio = ratios.includes("9:16") ? "9:16" : ratios[0];
    }
    const sizes = sizesOf(model);
    state.bulk.size = sizes.length ? (sizes.includes(state.bulk.size) ? state.bulk.size : sizes[0]) : "";
    renderBulkDependent();
  }

  function applyBulk() {
    const targets = bulkTargets();
    if (!targets.length) {
      toast("先新增行，再统一设置", "error");
      return;
    }
    // 直接读弹窗里的值：模型切换会重建比例 / 分辨率下拉，
    // 只靠 state 缓存容易和应用时看到的值不一致。
    const modelSelect = $("bh-bulk-model");
    const ratioSelect = $("bh-bulk-ratio");
    const sizeSelect = $("bh-bulk-size");
    const countInput = $("bh-bulk-count");
    const model = modelSelect ? modelSelect.value : state.bulk.model;
    if (!state.models.some((item) => item.id === model)) {
      toast("请选择可用的模型版本", "error");
      return;
    }
    const ratios = ratiosOf(model);
    const ratio = ratioSelect && ratios.includes(ratioSelect.value) ? ratioSelect.value : ratios[0];
    const sizes = sizesOf(model);
    const size = sizes.length && sizeSelect && sizes.includes(sizeSelect.value) ? sizeSelect.value : sizes[0] || "";
    const count = clampCount(countInput ? countInput.value : state.bulk.count);
    state.bulk = { model, ratio, size, count };
    targets.forEach((row) => {
      row.model = model;
      row.ratio = ratio;
      row.size = size;
      row.count = count;
    });
    saveRows();
    closeBulk();
    render();
    toast(`已把设置应用到 ${targets.length} 行`);
  }

  function removeRef(row, index) {
    row.refs.splice(index, 1);
    saveRows();
    render();
  }

  function makeSourceRef(row, index) {
    if (index <= 0 || index >= row.refs.length) return;
    const [ref] = row.refs.splice(index, 1);
    row.refs.unshift(ref);
    saveRows();
    render();
    toast("已设为源图（第一张提交，并作为结果命名依据）");
  }

  function clearRefs(row) {
    row.refs = [];
    saveRows();
    render();
  }

  function setCount(row, next) {
    row.count = clampCount(next);
    saveRows();
    const tr = el.rows.querySelector(`tr[data-row-id="${CSS.escape(row.id)}"]`);
    if (tr) {
      const input = tr.querySelector('[data-role="count"]');
      if (input) input.value = String(row.count);
      const dec = tr.querySelector('[data-act="count-dec"]');
      const inc = tr.querySelector('[data-act="count-inc"]');
      if (dec) dec.disabled = row.count <= 1;
      if (inc) inc.disabled = row.count >= MAX_COUNT;
    }
    updateToolbar();
    updateFooter();
  }

  function setModel(row, modelId) {
    if (!state.models.some((item) => item.id === modelId)) return;
    row.model = modelId;
    const ratios = ratiosOf(modelId);
    if (!ratios.includes(row.ratio)) row.ratio = ratios.includes("9:16") ? "9:16" : ratios[0];
    const sizes = sizesOf(modelId);
    row.size = sizes.length ? (sizes.includes(row.size) ? row.size : sizes[0]) : "";
    saveRows();
    render();
  }

  /* ---------- 参考图：上传 / 拖拽 / 粘贴 / 路径 ---------- */

  function fileToDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(new Error("读取图片失败"));
      reader.readAsDataURL(file);
    });
  }

  async function addFiles(row, files) {
    if (!row) return;
    const images = Array.from(files || []).filter((file) => String(file.type || "").startsWith("image/"));
    if (!images.length) {
      toast("只支持图片文件", "error");
      return;
    }
    state.refBusyRowId = row.id;
    render();
    let added = 0;
    try {
      for (const file of images) {
        if (file.size > MAX_FILE_BYTES) {
          toast(`${file.name} 超过 25MB，已跳过`, "error");
          continue;
        }
        const dataUrl = await fileToDataUrl(file);
        const response = await bhApi("/api/uploads", {
          method: "POST",
          body: JSON.stringify({ name: file.name, data_url: dataUrl }),
        });
        const data = response && response.data;
        if (!data || !data.path) continue;
        if (row.refs.some((ref) => ref.path === data.path)) continue;
        row.refs.push({ path: data.path, name: data.name || basename(data.path) });
        added += 1;
      }
      if (added) toast(`已添加 ${added} 张参考图`);
    } catch (err) {
      toast(err.message || String(err), "error");
    } finally {
      state.refBusyRowId = "";
      saveRows();
      render();
    }
  }

  function addPathRef(row, rawPath) {
    const path = String(rawPath || "").trim();
    if (!path) {
      toast("请填写图片路径", "error");
      return;
    }
    const absolute = /^[a-zA-Z]:[\\/]/.test(path) || path.startsWith("\\\\") || path.startsWith("/");
    if (!absolute) {
      toast("请填写完整路径（例如 D:\\商品图\\1.png）", "error");
      return;
    }
    if (!/\.(png|jpe?g|webp|bmp)$/i.test(path)) {
      toast("只支持 png / jpg / webp / bmp 图片", "error");
      return;
    }
    if (row.refs.some((ref) => ref.path === path)) {
      toast("这张图已经在本行里了");
      return;
    }
    row.refs.push({ path, name: basename(path) });
    state.pathRowId = "";
    saveRows();
    render();
  }

  function handlePaste(event) {
    if (currentView() !== "baihuo") return;
    // 设置 / 选图 / 统一设置弹窗开着时，粘贴图片不应落到背后的行里
    if (document.querySelector(".modal:not(.hidden)")) return;
    const files = Array.from((event.clipboardData && event.clipboardData.files) || []).filter((file) =>
      String(file.type || "").startsWith("image/")
    );
    if (!files.length) return;
    const row =
      state.rows.find((item) => item.id === state.activeRowId) ||
      state.rows[state.rows.length - 1];
    if (!row) {
      toast("先新增一行，再粘贴图片", "error");
      return;
    }
    event.preventDefault();
    addFiles(row, files);
  }

  /* ---------- 保存地址：全局 / 单行 ---------- */

  // 和 app.js 里的 pickFolder 一样：先开原生对话框，再轮询取结果
  async function pickFolder(title, initial) {
    const start = await bhApi("/api/folder/pick", {
      method: "POST",
      body: JSON.stringify({ title: title || "选择保存文件夹", initial: (initial || "").trim() }),
    });
    const sessionId = start && start.data && start.data.session_id;
    if (!sessionId) throw new Error("无法打开文件夹选择窗口");
    for (let i = 0; i < 240; i++) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      const res = await bhApi(`/api/pick/${sessionId}`);
      const data = (res && res.data) || {};
      if (!data.done) continue;
      if (data.cancelled || !data.path) return "";
      return data.path;
    }
    throw new Error("选择文件夹超时");
  }

  async function pickGlobalOutput() {
    try {
      const path = await pickFolder("选择百货全局保存文件夹", state.outputDir);
      if (!path) return;
      state.outputDir = path;
      saveRows();
      updateFooter();
      toast("百货全局保存地址已更新");
    } catch (err) {
      toast(err.message || String(err), "error");
    }
  }

  async function pickRowOutput(row) {
    if (!row) return;
    try {
      const index = state.rows.indexOf(row);
      const path = await pickFolder(
        `选择第 ${index + 1} 行保存文件夹`,
        row.outputDir || state.outputDir
      );
      if (!path) return;
      row.outputDir = path;
      saveRows();
      render();
      toast(`第 ${index + 1} 行保存地址已更新`);
    } catch (err) {
      toast(err.message || String(err), "error");
    }
  }

  /* ---------- 画廊 / 已用图片 ---------- */

  async function openPicker(rowId, mode) {
    const row = state.rows.find((item) => item.id === rowId);
    if (!row) return;
    state.picker = { rowId, mode };
    const modal = $("bh-picker");
    const title = $("bh-picker-title");
    const note = $("bh-picker-note");
    const grid = $("bh-picker-grid");
    if (!modal || !grid) return;
    if (title) title.textContent = mode === "used" ? "已用图片" : "画廊选图";
    if (note) {
      note.textContent = mode === "used"
        ? "当前表格里已经用过的图片，点一下加入本行"
        : "最近上传的参考图，点一下加入本行";
    }
    grid.innerHTML = `<div class="bh-picker-empty">正在加载…</div>`;
    openModal(modal, $("bh-picker-close"));
    updatePickerStatus();
    refreshIcons();

    try {
      let items = [];
      if (mode === "used") {
        const seen = new Map();
        state.rows.forEach((item) => {
          item.refs.forEach((ref) => {
            if (!seen.has(ref.path)) seen.set(ref.path, ref);
          });
        });
        items = Array.from(seen.values());
      } else {
        const response = await bhApi("/api/uploads/recent?limit=60");
        items = (response && response.data) || [];
      }
      renderPickerItems(items);
    } catch (err) {
      grid.innerHTML = `<div class="bh-picker-empty">${escapeHtml(err.message || "加载失败")}</div>`;
    }
  }

  function renderPickerItems(items) {
    const grid = $("bh-picker-grid");
    const row = state.rows.find((item) => item.id === state.picker.rowId);
    if (!grid || !row) return;
    const existing = new Set(row.refs.map((ref) => ref.path));
    const usable = items.filter((item) => item && item.path);
    if (!usable.length) {
      grid.innerHTML = `<div class="bh-picker-empty">${
        state.picker.mode === "used" ? "表格里还没有用过图片" : "还没有上传过图片，先在任意一行点「上传」"
      }</div>`;
      updatePickerStatus();
      return;
    }
    grid.innerHTML = usable
      .map((item) => {
        const added = existing.has(item.path);
        return `<button class="bh-picker-item${added ? " is-added" : ""}" type="button" data-path="${escapeHtml(item.path)}" data-name="${escapeHtml(item.name || basename(item.path))}"${added ? " disabled" : ""} title="${escapeHtml(item.path)}">
          <img src="${BLANK_IMG}" data-thumb="${escapeHtml(item.path)}" alt="" loading="lazy" />
          <span>${escapeHtml(item.name || basename(item.path))}</span>
          ${added ? `<span class="bh-picker-check" aria-hidden="true"><i data-lucide="check"></i></span>` : ""}
        </button>`;
      })
      .join("");
    hydrateThumbs(grid);
    updatePickerStatus();
    refreshIcons();
  }

  function updatePickerStatus() {
    const node = $("bh-picker-status");
    const row = state.rows.find((item) => item.id === state.picker.rowId);
    if (!node || !row) return;
    node.textContent = `本行 ${row.refs.length} 张`;
  }

  function openModal(node, focusNode) {
    if (!node) return;
    state.lastFocused = document.activeElement;
    node.classList.remove("hidden");
    node.setAttribute("aria-hidden", "false");
    requestAnimationFrame(() => {
      if (focusNode) focusNode.focus();
    });
  }

  function closeModal(node) {
    if (!node) return;
    node.classList.add("hidden");
    node.setAttribute("aria-hidden", "true");
    const last = state.lastFocused;
    state.lastFocused = null;
    if (last instanceof HTMLElement && document.contains(last)) last.focus();
  }

  function closePicker() {
    closeModal($("bh-picker"));
    state.picker = { mode: "", rowId: "" };
  }

  async function pickImage(button) {
    const row = state.rows.find((item) => item.id === state.picker.rowId);
    if (!row) return;
    const path = button.getAttribute("data-path");
    const name = button.getAttribute("data-name") || basename(path);
    if (!path) return;
    if (row.refs.some((ref) => ref.path === path)) return;
    row.refs.push({ path, name });
    saveRows();
    button.classList.add("is-added");
    button.disabled = true;
    if (!button.querySelector(".bh-picker-check")) {
      const badge = document.createElement("span");
      badge.className = "bh-picker-check";
      badge.setAttribute("aria-hidden", "true");
      badge.innerHTML = '<i data-lucide="check"></i>';
      button.appendChild(badge);
    }
    updatePickerStatus();
    refreshIcons();
    const tr = el.rows.querySelector(`tr[data-row-id="${CSS.escape(row.id)}"]`);
    if (tr) {
      const refsCell = tr.querySelector(".bh-cell-refs");
      if (refsCell) refsCell.innerHTML = refsHtml(row);
      hydrateThumbs(refsCell);
    }
    updateFooter();
    updateToolbar();
  }

  /* ---------- 结果 ---------- */

  function openResults(rowId) {
    const row = state.rows.find((item) => item.id === rowId);
    const modal = $("bh-results");
    const grid = $("bh-results-grid");
    const note = $("bh-results-note");
    if (!row || !modal || !grid) return;
    state.resultsRowId = rowId;
    const index = state.rows.indexOf(row);
    const title = $("bh-results-title");
    if (title) title.textContent = `第 ${index + 1} 行 · 生成结果`;
    if (note) note.textContent = `${row.outputs.length} 张 · 提示词 ${shorten(row.prompt || "（空）", 40)}`;
    // 一张结果不该撑出整屏宽的空白，多张结果再逐步加宽
    const card = modal.querySelector(".modal-card");
    if (card) {
      const width = Math.max(420, Math.min(920, 60 + row.outputs.length * 230));
      card.style.width = `min(${width}px, 100%)`;
    }
    grid.innerHTML = row.outputs.length
      ? row.outputs
          .map(
            (item) => `<div class="bh-result-item">
              <button class="bh-result-thumb" type="button" data-result-path="${escapeHtml(item.path)}" data-result-name="${escapeHtml(item.name)}" title="查看大图">
                <img src="${BLANK_IMG}" data-thumb="${escapeHtml(item.path)}" alt="${escapeHtml(item.name)}" loading="lazy" />
              </button>
              <div class="bh-result-meta">
                <span class="bh-result-name" title="${escapeHtml(item.path)}">${escapeHtml(item.name)}</span>
                <button class="bh-result-download" type="button" data-download-path="${escapeHtml(item.path)}" data-download-name="${escapeHtml(item.name)}">下载</button>
              </div>
            </div>`
          )
          .join("")
      : `<div class="bh-results-empty">这一行还没有生成结果</div>`;
    openModal(modal, $("bh-results-close"));
    hydrateResultThumbs();
    refreshIcons();
  }

  async function hydrateResultThumbs() {
    const grid = $("bh-results-grid");
    if (!grid) return;
    const images = Array.from(grid.querySelectorAll("img[data-thumb]"));
    await Promise.all(
      images.map(async (img) => {
        try {
          img.src = await thumbUrl(img.getAttribute("data-thumb"), 360);
        } catch (_) {
          img.alt = "结果图片加载失败";
          img.style.opacity = "0.35";
        }
      })
    );
  }

  function closeResults() {
    closeModal($("bh-results"));
    state.resultsRowId = "";
  }

  async function previewResult(path, name) {
    try {
      const url = await rawUrl(path);
      if (typeof window.openLightbox === "function") {
        window.openLightbox(url, name);
      } else {
        window.open(url, "_blank");
      }
    } catch (err) {
      toast(err.message || "图片打开失败", "error");
    }
  }

  async function downloadResult(path, name) {
    try {
      const url = await rawUrl(path);
      const link = document.createElement("a");
      link.href = url;
      link.download = name || basename(path);
      document.body.appendChild(link);
      link.click();
      link.remove();
    } catch (err) {
      toast(err.message || "下载失败", "error");
    }
  }

  /* ---------- 提交 / 轮询 ---------- */

  async function submitRows(explicit, countOverrides = null) {
    if (state.submitting) return;
    if (isJobRunning()) {
      toast("已有任务正在运行，请等待完成或先取消", "error");
      return;
    }
    // explicit 用于「重试失败」「重跑这一行」：只提交指定行，
    // 不把表格里其它就绪的草稿一起带出去。
    const pool = Array.isArray(explicit)
      ? explicit.filter((row) => !rowIsActive(row) && String(row.prompt || "").trim())
      : readyRows();
    const target = pool.slice();
    if (!target.length) {
      toast(Array.isArray(explicit) ? "选中的行没有可提交的提示词" : "没有可提交的行：请先填写提示词", "error");
      return;
    }
    const countOf = (row) =>
      countOverrides instanceof Map && countOverrides.has(row.id)
        ? clampCount(countOverrides.get(row.id))
        : row.count;
    const total = target.reduce((sum, row) => sum + countOf(row), 0);
    if (total > MAX_TOTAL_IMAGES) {
      toast(`一次最多生成 ${MAX_TOTAL_IMAGES} 张，当前 ${total} 张，请减少行数或次数`, "error");
      return;
    }

    state.submitting = true;
    updateFooter();

    const payload = {
      // 百货全局保存地址；留空时后端回退到「设置里的输出目录\百货」
      output_dir: String(state.outputDir || "").trim(),
      // row = 一行一个文件夹，flat = 所有行放进同一个文件夹
      folder_mode: state.folderMode === "flat" ? "flat" : "row",
      concurrency: (state.settings && state.settings.concurrency) || 6,
      rows: target.map((row) => ({
        key: row.id,
        index: state.rows.indexOf(row),
        model: row.model,
        prompt: row.prompt.trim(),
        aspect_ratio: row.ratio,
        image_size: row.size || "",
        count: countOf(row),
        // 本行专属地址；留空则跟随百货全局地址
        output_dir: String(row.outputDir || "").trim(),
        refs: row.refs.map((ref) => ({ path: ref.path })),
      })),
    };

    try {
      const response = await bhApi("/api/baihuo/submit", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      const job = response && response.data;
      if (!job || !job.id) throw new Error("提交返回异常");
      state.jobId = job.id;
      state.jobStatus = job.status || "queued";
      state.lastSig = job.sig || "";
      state.pollFailures = 0;
    target.forEach((row) => {
      if (!(countOverrides instanceof Map && countOverrides.has(row.id))) {
        // 普通提交是重新开始，不需要再合并上一轮的结果
        row.retainedOutputs = [];
      }
      row.status = "submitting";
      row.message = "已提交，等待生成";
      row.jobId = job.id;
    });
    saveRows();
    render();
    const submitted = job.total || total;
    toast(`已提交 ${submitted} 张，开始生成`, "success");
    announce(`已提交 ${submitted} 张，正在生成`);
    startPolling();
    } catch (err) {
      toast(err.message || String(err), "error");
    } finally {
      state.submitting = false;
      updateFooter();
    }
  }

  function applyJob(job) {
    if (!job || !job.id) return;
    const terminalStates = ["completed", "failed", "cancelled"];
    // 取消之后才返回的旧轮询响应不能把已结束的任务改回生成中；
    // 换了新任务后，旧任务的迟到响应也不该覆盖当前表格。
    if (terminalStates.includes(state.jobStatus) && !terminalStates.includes(job.status)) return;
    if (state.jobId && job.id !== state.jobId) return;
    state.jobId = job.id;
    state.jobStatus = job.status || state.jobStatus;
    if (job.sig) state.lastSig = job.sig;
    state.jobCounts = {
      success: Number(job.success || 0),
      failed: Number(job.failed || 0),
      total: Number(job.total || 0),
    };

    const groups = new Map();
    (job.tasks || []).forEach((task) => {
      if (!task || !task.row_key) return;
      if (!groups.has(task.row_key)) groups.set(task.row_key, []);
      groups.get(task.row_key).push(task);
    });

    state.rows.forEach((row) => {
      // 只回填本次任务真正提交过的行：清空成功/失败后行会脱离任务，
      // 刷新页面时不能又被旧任务改回成功
      if (row.jobId !== job.id) return;
      const tasks = groups.get(row.id);
      if (!tasks || !tasks.length) return;
      const total = tasks.length;
      const success = tasks.filter((item) => item.status === "success").length;
      const failed = tasks.filter((item) => item.status === "failed").length;
      const cancelled = tasks.filter((item) => item.status === "cancelled").length;
      const active = total - success - failed - cancelled;
      let outputs = tasks
        .filter((item) => item.status === "success" && item.output_path)
        .map((item) => ({
          path: item.output_path,
          name: basename(item.output_path),
          url: item.result_url || "",
        }));
      if (row.retainedOutputs && row.retainedOutputs.length) {
        const seen = new Set(outputs.map((item) => item.path));
        outputs = [
          ...row.retainedOutputs.filter((item) => !seen.has(item.path)),
          ...outputs,
        ];
      }

      let status = row.status;
      let message = "";
      if (active > 0) {
        const generating = tasks.some((item) => ["processing", "downloading"].includes(item.status));
        status = generating ? "generating" : "submitting";
        message = success > 0 ? `已完成 ${success}/${total} 张` : "等待上游生成";
      } else if (success === total) {
        status = "success";
        message = "";
      } else if (failed > 0) {
        status = "failed";
        message = tasks.find((item) => item.status === "failed")?.message || `${failed}/${total} 张失败`;
      } else if (cancelled === total) {
        status = "cancelled";
        message = "已取消";
      } else if (success > 0) {
        status = "failed";
        message = `成功 ${success}，失败 ${failed}，取消 ${cancelled}`;
      }

      row.status = status;
      row.message = message;
      row.outputs = outputs;
      if (active === 0) row.retainedOutputs = [];
      row.jobId = job.id;
    });

    saveRows();
    // 只更新状态列，避免打断正在输入的提示词
    state.rows.forEach((row) => {
      if (groups.has(row.id)) renderRowStatus(row);
    });
    updateToolbar();
    updateFooter();
    refreshIcons();

    if (["completed", "failed", "cancelled"].includes(state.jobStatus)) {
      stopPolling();
      // 任务结束后行操作（重跑 / 复制 / 删除）的可用状态要整体刷新一次
      state.rows.forEach((row) => renderRowStatus(row));
      refreshIcons();
      const counts = state.jobCounts;
      if (state.jobStatus === "cancelled") {
        toast("任务已取消");
        announce("任务已取消");
      } else {
        toast(
          `任务结束：成功 ${counts.success} 张，失败 ${counts.failed} 张`,
          counts.failed ? "error" : "success"
        );
        announce(`任务结束：成功 ${counts.success} 张，失败 ${counts.failed} 张`);
      }
      fetchCredit();
      updateToolbar();
      updateFooter();
    }
  }

  function startPolling() {
    stopPolling();
    state.pollTimer = setInterval(pollJob, 1800);
    pollJob();
  }

  function stopPolling() {
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
    state.pollInFlight = false;
  }

  async function pollJob() {
    if (!state.jobId || state.pollInFlight) return;
    if (currentView() !== "baihuo") return;
    state.pollInFlight = true;
    const requestedId = state.jobId;
    try {
      const sig = encodeURIComponent(state.lastSig || "");
      const response = await bhApi(`/api/jobs/${state.jobId}?sig=${sig}`);
      const data = response && response.data;
      if (!data) return;
      // 请求发出后如果已经取消 / 换了任务，旧响应直接丢弃
      if (state.jobId !== requestedId) return;
      state.pollFailures = 0;
      if (data.unchanged) {
        state.lastSig = data.sig || state.lastSig;
        return;
      }
      applyJob(data);
    } catch (err) {
      if (String(err.message || "").includes("任务不存在")) {
        stopPolling();
        state.jobId = null;
        state.jobStatus = "";
        const recovered = recoverActiveRows();
        toast(
          recovered
            ? `任务记录已被清理，${recovered} 行已恢复为就绪，可重新提交`
            : "任务记录已被清理",
          "error"
        );
      } else {
        state.pollFailures += 1;
        if (state.pollFailures === 3) {
          toast("与后台连接中断，正在继续重试；任务不会丢失", "error", null, 6000);
        }
      }
    } finally {
      state.pollInFlight = false;
    }
  }

  async function restoreJob() {
    if (!state.jobId) return;
    try {
      const response = await bhApi(`/api/jobs/${state.jobId}`);
      applyJob(response.data);
      if (isJobRunning()) startPolling();
    } catch (err) {
      if (String(err.message || "").includes("任务不存在")) {
        state.jobId = null;
        state.jobStatus = "";
        saveRows();
        const recovered = recoverActiveRows();
        if (recovered) {
          toast(`上次任务已结束，${recovered} 行已恢复为就绪`, "error");
        }
      } else {
        toast(`恢复任务状态失败：${err.message || err}`, "error", null, 6000);
      }
    }
  }

  async function cancelJob() {
    if (!state.jobId) return;
    try {
      const response = await bhApi(`/api/jobs/${state.jobId}/cancel`, { method: "POST" });
      const job = response && response.data;
      applyJob(job);
      // 已经取消完成时 applyJob 会给出「任务已取消」，别再被这句盖掉
      if (job && job.status !== "cancelled") toast("已发送取消请求");
    } catch (err) {
      toast(err.message || String(err), "error");
    }
  }

  /* ---------- 数据加载 ---------- */

  async function loadMeta() {
    try {
      const response = await bhApi("/api/options", { timeoutMs: 8000 });
      const models = response && response.data && response.data.models;
      if (Array.isArray(models) && models.length) state.models = models;
    } catch (_) {
      state.models = FALLBACK_MODELS;
    }
  }

  async function loadSettings() {
    try {
      const response = await bhApi("/api/settings", { timeoutMs: 8000 });
      state.settings = response && response.data ? response.data : null;
    } catch (_) {
      state.settings = null;
    }
  }

  async function loadPrices() {
    try {
      const response = await bhApi("/api/model-prices", { timeoutMs: 8000 });
      const prices = response && response.data && response.data.prices;
      if (prices && typeof prices === "object") state.prices = prices;
    } catch (_) {
      state.prices = {};
    }
    // 价格是后补的：把每行的模型选项与价格提示刷一遍
    refreshPriceLabels();
    updateFooter();
  }

  async function fetchCredit() {
    try {
      const response = await bhApi("/api/credit", { timeoutMs: 8000 });
      const source = response && response.data;
      const raw = source && typeof source === "object"
        ? (source.remainingTotal ?? source.remaining_total ?? source.remaining ?? source.balance ?? source.credit ?? source.total)
        : source;
      const numeric = Number(raw);
      state.credit = Number.isFinite(numeric) ? numeric : null;
    } catch (_) {
      state.credit = null;
    }
    updateFooter();
  }

  /* ---------- 初始化 ---------- */

  function bindUi() {
    if (state.listenersBound) return;
    state.listenersBound = true;

    if (el.add1) el.add1.addEventListener("click", () => addRows(1));
    if (el.add5) el.add5.addEventListener("click", () => addRows(5));
    const emptyAdd = $("bh-empty-add");
    if (emptyAdd) emptyAdd.addEventListener("click", () => addRows(1));
    if (el.duplicate) el.duplicate.addEventListener("click", () => duplicateRows(selectedRows()));
    if (el.deleteSelected) el.deleteSelected.addEventListener("click", () => deleteRows(selectedRows()));
    if (el.bulk) el.bulk.addEventListener("click", openBulk);
    if (el.retryFailed) el.retryFailed.addEventListener("click", retryFailedRows);
    if (el.clear) el.clear.addEventListener("click", clearAll);
    if (el.clearSuccess) el.clearSuccess.addEventListener("click", () => clearByStatus("success"));
    if (el.clearFailed) el.clearFailed.addEventListener("click", () => clearByStatus("failed"));
    if (el.checkAll) {
      el.checkAll.addEventListener("change", () => {
        if (el.checkAll.checked) {
          state.rows.forEach((row) => state.selected.add(row.id));
        } else {
          state.selected.clear();
        }
        render();
      });
    }
    if (el.submit) el.submit.addEventListener("click", submitRows);
    if (el.cancel) el.cancel.addEventListener("click", cancelJob);
    if (el.outputDir) {
      el.outputDir.addEventListener("input", () => {
        state.outputDir = el.outputDir.value;
        saveRows();
      });
    }
    if (el.outputPick) el.outputPick.addEventListener("click", pickGlobalOutput);
    if (el.folders) {
      el.folders.addEventListener("click", (event) => {
        const button = event.target.closest("[data-folder-mode]");
        if (!button) return;
        const mode = button.getAttribute("data-folder-mode") === "flat" ? "flat" : "row";
        if (state.folderMode === mode) return;
        state.folderMode = mode;
        saveRows();
        updateFooter();
      });
    }
    if (el.outputClear) {
      el.outputClear.addEventListener("click", () => {
        state.outputDir = "";
        saveRows();
        updateFooter();
        toast("已清除百货全局保存地址，改用设置里的输出目录");
      });
    }
    const openSettings = $("bh-open-settings");
    if (openSettings) {
      openSettings.addEventListener("click", () => {
        if (typeof window.openSettings === "function") {
          window.openSettings();
        } else {
          const button = document.getElementById("btn-open-settings");
          if (button) button.click();
        }
      });
    }

    if (el.fileInput) {
      el.fileInput.addEventListener("change", () => {
        const row = state.rows.find((item) => item.id === state.uploadRowId);
        // FileList 是活对象：先把文件取出来，再清空 input，否则会读成空列表
        const files = Array.from(el.fileInput.files || []);
        el.fileInput.value = "";
        if (row && files.length) addFiles(row, files);
      });
    }

    if (el.rows) {
      el.rows.addEventListener("click", onRowClick);
      el.rows.addEventListener("change", onRowChange);
      el.rows.addEventListener("input", onRowInput);
      el.rows.addEventListener("focusin", onRowFocusIn);
      el.rows.addEventListener("keydown", onRowKeyDown);
      el.rows.addEventListener("dragover", onDragOver);
      el.rows.addEventListener("dragleave", onDragLeave);
      el.rows.addEventListener("drop", onDrop);
    }

    document.addEventListener("paste", handlePaste);

    window.addEventListener("batch-image:settings-saved", () => {
      loadSettings().then(() => {
        updateFooter();
        if (!state.settings || state.settings.api_key_set !== false) {
          loadPrices();
          fetchCredit();
        } else {
          // Key 被清除后，旧的余额/价格不能再显示成仍然有效
          state.prices = {};
          state.credit = null;
          updateFooter();
        }
      });
    });

    // 拖到行内任意位置都算这一行的参考图；拖到面板空白处给明确提示，
    // 免得浏览器直接把图片当页面打开、把当前表格冲掉
    const panel = document.querySelector(".bh-panel");
    if (panel) {
      panel.addEventListener("dragover", (event) => {
        if (hasFiles(event)) event.preventDefault();
      });
      panel.addEventListener("drop", (event) => {
        if (!hasFiles(event)) return;
        event.preventDefault();
        if (!event.target.closest("tr[data-row-id]")) {
          toast("把图片拖到某一行上，会加进该行的参考图", "error");
        }
      });
    }

    const picker = $("bh-picker");
    if (picker) {
      picker.addEventListener("click", (event) => {
        if (event.target === picker) closePicker();
      });
      const close = $("bh-picker-close");
      if (close) close.addEventListener("click", closePicker);
      const done = $("bh-picker-done");
      if (done) done.addEventListener("click", () => {
        closePicker();
        render();
      });
      const grid = $("bh-picker-grid");
      if (grid) {
        grid.addEventListener("click", (event) => {
          const button = event.target.closest(".bh-picker-item");
          if (button && !button.disabled) pickImage(button);
        });
      }
    }

    const results = $("bh-results");
    if (results) {
      results.addEventListener("click", (event) => {
        if (event.target === results) closeResults();
        const thumb = event.target.closest("[data-result-path]");
        if (thumb) {
          previewResult(thumb.getAttribute("data-result-path"), thumb.getAttribute("data-result-name") || "");
          return;
        }
        const download = event.target.closest("[data-download-path]");
        if (download) {
          downloadResult(download.getAttribute("data-download-path"), download.getAttribute("data-download-name") || "");
        }
      });
      const close = $("bh-results-close");
      if (close) close.addEventListener("click", closeResults);
    }

    const bulkModal = $("bh-bulk");
    if (bulkModal) {
      bulkModal.addEventListener("click", (event) => {
        if (event.target === bulkModal) closeBulk();
      });
      const close = $("bh-bulk-close");
      if (close) close.addEventListener("click", closeBulk);
      const cancel = $("bh-bulk-cancel");
      if (cancel) cancel.addEventListener("click", closeBulk);
      const apply = $("bh-bulk-apply");
      if (apply) apply.addEventListener("click", applyBulk);
      const model = $("bh-bulk-model");
      if (model) model.addEventListener("change", onBulkModelChange);
    }

    document.addEventListener("keydown", (event) => {
      if (currentView() !== "baihuo") return;
      const picker = $("bh-picker");
      const results = $("bh-results");
      const bulk = $("bh-bulk");
      const openModalNode = picker && !picker.classList.contains("hidden")
        ? picker
        : results && !results.classList.contains("hidden")
          ? results
          : bulk && !bulk.classList.contains("hidden")
            ? bulk
            : null;

      if (event.key === "Escape") {
        // 灯箱盖在结果弹窗上时，第一次 Escape 只关灯箱；app.js 已经处理过
        // 并 preventDefault，这里不能再把底下的结果弹窗一起关掉。
        if (event.defaultPrevented) return;
        const lightbox = $("lightbox");
        if (lightbox && !lightbox.classList.contains("hidden")) return;
        if (openModalNode === picker) {
          closePicker();
          return;
        }
        if (openModalNode === results) {
          closeResults();
          return;
        }
        if (openModalNode === bulk) closeBulk();
        return;
      }

      if (event.key !== "Tab" || !openModalNode) return;
      const focusable = Array.from(
        openModalNode.querySelectorAll(
          'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'
        )
      );
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    });
  }

  function rowFromEvent(event) {
    const tr = event.target.closest("tr[data-row-id]");
    if (!tr) return null;
    return state.rows.find((row) => row.id === tr.getAttribute("data-row-id")) || null;
  }

  function onRowClick(event) {
    if (event.target.closest('[data-act="add-row"]')) {
      addRows(1);
      return;
    }
    const row = rowFromEvent(event);
    if (!row) return;
    const action = event.target.closest("[data-act]");
    if (!action) return;
    const act = action.getAttribute("data-act");
    if (act === "remove-ref") {
      removeRef(row, Number(action.getAttribute("data-ref-index")));
      return;
    }
    if (act === "make-source") {
      makeSourceRef(row, Number(action.getAttribute("data-ref-index")));
      return;
    }
    if (act === "upload") {
      state.uploadRowId = row.id;
      if (el.fileInput) el.fileInput.click();
      return;
    }
    if (act === "gallery") {
      openPicker(row.id, "gallery");
      return;
    }
    if (act === "used") {
      openPicker(row.id, "used");
      return;
    }
    if (act === "path") {
      state.pathRowId = row.id;
      render();
      const input = el.rows.querySelector(`tr[data-row-id="${CSS.escape(row.id)}"] [data-role="ref-path"]`);
      if (input) input.focus();
      return;
    }
    if (act === "path-cancel") {
      state.pathRowId = "";
      render();
      return;
    }
    if (act === "path-confirm") {
      const tr = el.rows.querySelector(`tr[data-row-id="${CSS.escape(row.id)}"]`);
      const input = tr && tr.querySelector('[data-role="ref-path"]');
      addPathRef(row, input ? input.value : "");
      return;
    }
    if (act === "clear-refs") {
      clearRefs(row);
      return;
    }
    if (act === "count-dec") {
      setCount(row, row.count - 1);
      return;
    }
    if (act === "count-inc") {
      setCount(row, row.count + 1);
      return;
    }
    if (act === "pick-out") {
      pickRowOutput(row);
      return;
    }
    if (act === "duplicate") {
      duplicateRows([row]);
      return;
    }
    if (act === "rerun") {
      rerunRow(row);
      return;
    }
    if (act === "delete") {
      deleteRows([row]);
      return;
    }
    if (act === "results") {
      openResults(row.id);
    }
  }

  function onRowChange(event) {
    const row = rowFromEvent(event);
    if (!row) return;
    const role = event.target.getAttribute("data-role");
    if (role === "select") {
      if (event.target.checked) state.selected.add(row.id);
      else state.selected.delete(row.id);
      const tr = event.target.closest("tr");
      if (tr) tr.classList.toggle("is-selected", event.target.checked);
      updateToolbar();
      return;
    }
    if (role === "provider") {
      const provider = event.target.value;
      const list = modelsOf(provider);
      if (list.length) setModel(row, list[0].id);
      return;
    }
    if (role === "version") {
      setModel(row, event.target.value);
      return;
    }
    if (role === "ratio") {
      row.ratio = event.target.value;
      saveRows();
      updateFooter();
      return;
    }
    if (role === "size") {
      row.size = event.target.value;
      saveRows();
      return;
    }
    if (role === "count") {
      setCount(row, event.target.value);
      return;
    }
    if (role === "row-output") {
      // 边输边存，失焦后由 render 统一走 makeRow 规整
      row.outputDir = event.target.value;
      const input = event.target;
      input.title = input.value.trim() || "留空则保存到百货全局地址";
      saveRows();
    }
  }

  function onRowInput(event) {
    const row = rowFromEvent(event);
    if (!row) return;
    const role = event.target.getAttribute("data-role");
    if (role === "prompt") {
      const hadPrompt = !!row.prompt.trim();
      row.prompt = event.target.value;
      const hasPrompt = !!row.prompt.trim();
      autoGrow(event.target);
      scheduleSaveRows();
      updateToolbar();
      updateFooter();
      if (hadPrompt !== hasPrompt) updateStatusCell(row);
      return;
    }
    if (role === "count") {
      // 输入过程中不立即改值，失焦时再收起非法数字
      const value = Number(event.target.value);
      if (Number.isFinite(value) && value >= 1 && value <= MAX_COUNT) {
        row.count = Math.round(value);
        saveRows();
        updateToolbar();
        updateFooter();
      }
    }
  }

  function onRowFocusIn(event) {
    const row = rowFromEvent(event);
    if (!row) return;
    state.activeRowId = row.id;
    if (event.target.getAttribute("data-role") === "count") {
      // 记住进入输入框前的次数，Escape 可以撤销这次输入
      event.target.dataset.prevCount = String(row.count);
    }
  }

  function onRowKeyDown(event) {
    const row = rowFromEvent(event);
    if (!row) return;
    const role = event.target.getAttribute("data-role");
    // Alt+↑/↓ 调顺序：和表格软件的习惯一致，也不占界面空间
    if (event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
      if (event.target.tagName === "SELECT") return;
      event.preventDefault();
      moveRow(row, event.key === "ArrowUp" ? -1 : 1);
      return;
    }
    if (role === "prompt" && (event.ctrlKey || event.metaKey) && event.key === "Enter") {
      event.preventDefault();
      submitRows();
      return;
    }
    if (role === "prompt" && event.altKey && event.key === "Enter") {
      event.preventDefault();
      addRowAfter(row);
      return;
    }
    if (role === "count" && event.key === "Enter") {
      setCount(row, event.target.value);
      event.target.blur();
      return;
    }
    if (role === "count" && event.key === "Escape") {
      const prev = Number(event.target.dataset.prevCount);
      if (Number.isFinite(prev) && prev >= 1) {
        setCount(row, prev);
      } else {
        event.target.value = String(row.count);
      }
      event.target.blur();
      return;
    }
    if (role === "count" && event.target.value === "" && event.key === "Backspace") {
      event.preventDefault();
      return;
    }
    if (role === "ref-path" && event.key === "Enter") {
      event.preventDefault();
      addPathRef(row, event.target.value);
    }
    if (role === "ref-path" && event.key === "Escape") {
      state.pathRowId = "";
      render();
    }
  }

  function hasFiles(event) {
    const types = event.dataTransfer && event.dataTransfer.types;
    if (!types) return false;
    return Array.from(types).includes("Files");
  }

  function dropTarget(event) {
    const cell = event.target.closest(".bh-refs");
    if (cell) return { cell, rowId: cell.getAttribute("data-drop-row") };
    const tr = event.target.closest("tr[data-row-id]");
    if (!tr) return null;
    const refsCell = tr.querySelector(".bh-refs");
    return refsCell ? { cell: refsCell, rowId: tr.getAttribute("data-row-id") } : null;
  }

  function onDragOver(event) {
    if (!hasFiles(event)) return;
    const target = dropTarget(event);
    if (!target) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    target.cell.classList.add("is-drop");
  }

  function onDragLeave(event) {
    const target = dropTarget(event);
    if (!target) return;
    if (target.cell.contains(event.relatedTarget)) return;
    target.cell.classList.remove("is-drop");
  }

  function onDrop(event) {
    if (!hasFiles(event)) return;
    const target = dropTarget(event);
    if (!target) return;
    event.preventDefault();
    target.cell.classList.remove("is-drop");
    const row = state.rows.find((item) => item.id === target.rowId);
    if (!row) return;
    const files = event.dataTransfer && event.dataTransfer.files;
    if (files && files.length) addFiles(row, files);
  }

  function autoGrow(textarea) {
    textarea.style.height = "auto";
    const next = Math.max(76, Math.min(textarea.scrollHeight, 112));
    textarea.style.height = `${next}px`;
  }

  async function initBaihuo() {
    if (state.initialized) return;
    if (state.initPromise) return state.initPromise;
    state.initPromise = (async () => {
      bindUi();
      const stored = loadStored();
      state.rows = stored.rows || [makeRow(), makeRow(), makeRow()];
      state.jobId = stored.jobId || null;
      state.outputDir = stored.outputDir || "";
      state.folderMode = stored.folderMode === "flat" ? "flat" : "row";
      render();
      await Promise.allSettled([loadMeta(), loadSettings()]);
      // 模型列表可能刚刚换成新的，兜底修正行内模型与比例
      state.rows = state.rows.map((row) =>
        makeRow({
          ...row,
          model: state.models.some((item) => item.id === row.model) ? row.model : defaultModel(),
        })
      );
      render();
      // 价格和余额都不该挡住界面：上游偶尔十几秒才回，后台补齐即可。
      // 还没填 API Key 时这两个接口必然失败，直接跳过，少两次报错请求。
      const hasApiKey = !state.settings || state.settings.api_key_set !== false;
      if (hasApiKey) {
        loadPrices();
        fetchCredit();
      } else {
        state.prices = {};
        state.credit = null;
        updateFooter();
      }
      if (state.jobId) {
        await restoreJob();
      } else {
        // 上次任务 id 丢了但行还停在「提交中 / 生成中」：恢复成可编辑的就绪态
        const recovered = state.rows.some(rowIsActive) ? recoverActiveRows() : 0;
        if (recovered) toast(`${recovered} 行上次任务已结束，已恢复为就绪`);
      }
      state.initialized = true;
      document.querySelectorAll(".bh-prompt").forEach(autoGrow);
      refreshIcons();
    })();
    return state.initPromise;
  }

  /* ---------- 路由 ---------- */

  function applyRoute() {
    const view = currentView();
    const batch = $("view-batch");
    const baihuo = $("view-baihuo");
    if (batch) batch.hidden = view === "baihuo";
    if (baihuo) baihuo.hidden = view !== "baihuo";
    document.querySelectorAll(".app-nav-tab").forEach((tab) => {
      const active = tab.getAttribute("data-nav") === view;
      tab.classList.toggle("is-active", active);
      if (active) tab.setAttribute("aria-current", "page");
      else tab.removeAttribute("aria-current");
    });
    document.title = view === "baihuo" ? "百货 · 批量出图" : "批量出图";
    if (view === "baihuo") {
      initBaihuo().then(() => {
        refreshIcons();
        updateFooter();
      });
    }
    refreshIcons();
  }

  window.addEventListener("hashchange", applyRoute);
  window.addEventListener("beforeunload", () => {
    flushRows();
    stopPolling();
  });
  window.addEventListener("DOMContentLoaded", () => {
    applyRoute();
    refreshIcons();
  });

  // 脚本位于 body 末尾，DOM 已就绪；仍按同一入口走一次，避免依赖 DOMContentLoaded 时机
  applyRoute();

  // 调试入口（与现有 app.js 风格一致，方便在控制台查看表格状态）
  window.BaihuoPage = {
    state,
    render,
    submitRows,
    addRows,
  };
})();
