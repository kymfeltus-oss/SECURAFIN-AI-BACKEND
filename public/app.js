(() => {
  "use strict";

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  const root = $("#viewRoot");
  const dialog = $("#actionDialog");
  const dialogBody = $("#dialogBody");
  const toastRegion = $("#toastRegion");
  const loadingBar = $("#loadingBar");
  const ENFORCED_API_KEY_SCOPES = Object.freeze([
    ["data:read", "Read project data"],
    ["data:write", "Create and update project data"],
    ["schema:read", "Read models and relationships"],
    ["schema:write", "Create models and relationships"],
    ["storage:read", "Read buckets and files"],
    ["storage:write", "Upload and delete files"],
    ["project:admin", "Manage members and project administration"],
    ["*", "All service scopes"]
  ]);
  const PUBLIC_API_KEY_SCOPE = "schema:read";
  const API_REQUEST_TIMEOUT_MS = 15000;
  const REQUEST_ERROR_TOAST_COOLDOWN_MS = 5000;
  const state = {
    view: "overview", projectId: null, model: "", selectedBucket: "", loading: 0, realtime: null,
    events: [], authenticated: false, user: null, profile: null, pendingVerificationEmail: null,
    projects: [], models: [], rows: [], members: [], relationships: [], keys: [], buckets: [],
    usage: {}, objects: [], backups: [], deletedBackups: [], restores: [], health: null,
    lastCreatedApiKeySecret: "", lastConnectGuide: "", showApiSnippet: false
  };
  let refreshPromise = null;
  let lastRequestErrorToast = null;

  async function fetchWithTimeout(input, options) {
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), API_REQUEST_TIMEOUT_MS);
    try {
      return await fetch(input, { ...options, signal: controller.signal });
    } catch (error) {
      if (error?.name === "AbortError") {
        throw Object.assign(new Error("The API request timed out."), { code: "REQUEST_TIMEOUT" });
      }
      throw error;
    } finally {
      window.clearTimeout(timeoutId);
    }
  }

  function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
  }

  function formatDate(value) {
    if (!value) return "—";
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? escapeHtml(value) : new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(date);
  }

  function bytes(value) {
    const number = Number(value || 0);
    if (number < 1024) return `${number} B`;
    if (number < 1024 ** 2) return `${(number / 1024).toFixed(1)} KB`;
    if (number < 1024 ** 3) return `${(number / 1024 ** 2).toFixed(1)} MB`;
    return `${(number / 1024 ** 3).toFixed(2)} GB`;
  }

  function currentProject() { return state.projects.find(project => project.id === state.projectId) || null; }
  function projectPath(suffix = "") { return `/api/projects/${encodeURIComponent(state.projectId)}${suffix}`; }
  function setLoading(delta) {
    state.loading = Math.max(0, state.loading + delta);
    loadingBar.classList.toggle("active", state.loading > 0);
    loadingBar.setAttribute("aria-hidden", state.loading > 0 ? "false" : "true");
  }

  function toast(title, message, type = "success") {
    const item = document.createElement("div");
    item.className = `toast ${type}`;
    item.innerHTML = `<span class="toast-icon" aria-hidden="true">${type === "error" ? "!" : "✓"}</span><div><strong>${escapeHtml(title)}</strong><p>${escapeHtml(message)}</p></div><button aria-label="Dismiss notification">×</button>`;
    $("button", item).addEventListener("click", () => item.remove());
    toastRegion.append(item);
    window.setTimeout(() => item.remove(), 7000);
  }

  function requestErrorToast(key, title, message) {
    const now = Date.now();
    if (lastRequestErrorToast?.key === key && now - lastRequestErrorToast.at < REQUEST_ERROR_TOAST_COOLDOWN_MS) return;
    lastRequestErrorToast = { key, at: now };
    toast(title, message, "error");
  }

  function errorCopy(status, code) {
    if (status === 401) return ["Sign in required", "Your session is missing or expired. Sign in again, then retry."];
    if (status === 403) return ["Access denied", "The server denied this operation" + (code ? " (" + code + ")" : "") + ". PostgreSQL RLS and API authorization enforce project and tenant access."];
    if (status === 404) return ["Not found", "The requested project or resource could not be found. Check the selected project and try again."];
    if (status >= 500) return ["Service unavailable", "The server could not complete the request. Check PostgreSQL readiness, storage availability, and server logs, then retry."];
    if (status === 0 && code === "REQUEST_TIMEOUT") return ["Connection timed out", `The API did not respond within ${API_REQUEST_TIMEOUT_MS / 1000} seconds. Check service health and try again.`];
    if (status === 0) return ["Connection failed", "The local API could not be reached. Confirm the Base server is running and ready."];
    return ["Request needs attention", "Review the submitted values and try again."];
  }

  function showAuthPrompt(message, action = "auth-login", label = "Sign in") {
    const prompt = $("#authPrompt");
    $("#authPromptText").textContent = message;
    const button = $("#authPromptAction");
    button.dataset.action = action;
    button.textContent = label;
    $("#authPromptSignup").hidden = false;
    $("#topAuthActions").hidden = false;
    prompt.hidden = false;
  }

  function clearAuthPrompt() { $("#authPrompt").hidden = true; $("#topAuthActions").hidden = true; }

  function renderHeaderControls() {
    const authActions = $("#topAuthActions");
    const workspaceActions = $("#workspacePrimaryActions");
    const switcher = $("#headerProjectSwitcher");
    if (!authActions || !workspaceActions || !switcher) return;
    document.body.classList.toggle("signed-out", !state.authenticated);
    authActions.hidden = state.authenticated;
    workspaceActions.hidden = !state.authenticated;
    const options = state.projects.length
      ? state.projects.map(project => `<option value="${escapeHtml(project.id)}" ${project.id === state.projectId ? "selected" : ""}>${escapeHtml(project.name)}</option>`).join("")
      : `<option value="">No projects yet</option>`;
    switcher.innerHTML = options;
    switcher.disabled = state.projects.length === 0;
  }

  function setHealthIndicator(status, label) {
    const indicator = $("#healthIndicator");
    indicator.dataset.status = status;
    $("#healthLabel").textContent = label;
    $("#connectionLabel").textContent = label;
  }

  function clearAuthenticatedState() {
    stopRealtime(false);
    state.authenticated = false;
    state.user = null;
    state.profile = null;
    state.projectId = null;
    state.model = "";
    state.selectedBucket = "";
    state.projects = [];
    state.models = [];
    state.rows = [];
    state.members = [];
    state.relationships = [];
    state.keys = [];
    state.buckets = [];
    state.usage = {};
    state.objects = [];
    state.lastCreatedApiKeySecret = "";
    state.lastConnectGuide = "";
    state.backups = [];
    state.deletedBackups = [];
    state.restores = [];
    state.events = [];
  }

  function refreshSession() {
    if (!refreshPromise) {
      setLoading(1);
      refreshPromise = (async () => {
        try {
          const response = await fetchWithTimeout("/api/auth/refresh", { method: "POST", credentials: "include", cache: "no-store" });
          if (!response.ok) { clearAuthenticatedState(); return false; }
          const result = await response.json();
          state.authenticated = true;
          state.user = result.user || state.user;
          return true;
        } catch {
          clearAuthenticatedState();
          return false;
        } finally { setLoading(-1); }
      })().finally(() => { refreshPromise = null; });
    }
    return refreshPromise;
  }

  async function apiFetch(path, { method = "GET", json, raw, headers = {}, download = false, quiet = false, skipAuthRefresh = false } = {}) {
    setLoading(1);
    const requestOptions = () => {
      const requestHeaders = { ...headers };
      const options = { method, headers: requestHeaders, credentials: "include", cache: "no-store" };
      if (json !== undefined) {
        requestHeaders["Content-Type"] = "application/json";
        options.body = JSON.stringify(json);
      } else if (raw !== undefined) options.body = raw;
      return options;
    };
    try {
      let response = await fetchWithTimeout(path, requestOptions());
      const routePath = String(path).split("?")[0];
      const authRoute = /^\/api\/auth\/(?:signup|verify|login|refresh|logout|recover|password)$/.test(routePath);
      if (response.status === 401 && !skipAuthRefresh && !authRoute) {
        if (await refreshSession()) response = await fetchWithTimeout(path, requestOptions());
        else {
          showAuthPrompt("Your session expired or was revoked. Sign in to continue.");
          render();
        }
        if (response.status === 401) {
          clearAuthenticatedState();
          showAuthPrompt("Your session expired or was revoked. Sign in to continue.");
          render();
        }
      }
      if (!response.ok) {
        let payload = {};
        try { payload = await response.json(); } catch { /* Keep status-only details for non-JSON responses. */ }
        const [title, message] = errorCopy(response.status, payload.code);
        if (!quiet) requestErrorToast(`http:${response.status}:${payload.code || ""}`, title + " · " + response.status, payload.error || message);
        throw Object.assign(new Error(payload.error || message), { status: response.status, code: payload.code, payload });
      }
      if (download) return await response.blob();
      const type = response.headers.get("content-type") || "";
      return type.includes("application/json") ? response.json() : response;
    } catch (error) {
      if (error.status === undefined) {
        error.status = 0;
        if (!quiet) {
          const [title, message] = errorCopy(0, error.code);
          requestErrorToast(`network:${error.code || "CONNECTION_FAILED"}`, title, message);
        }
      }
      throw error;
    } finally { setLoading(-1); }
  }

  function button(label, action, cls = "button button-secondary", extra = "") {
    return `<button type="button" class="${cls}" data-action="${escapeHtml(action)}" ${extra}>${label}</button>`;
  }
  function heading(kicker, title, description, actions = "") {
    return `<section class="page-heading"><div><p class="eyebrow">${escapeHtml(kicker)}</p><h1>${escapeHtml(title)}</h1><p>${escapeHtml(description)}</p></div><div class="button-row">${actions}</div></section>`;
  }
  function card(title, desc, body, { tag = "", className = "" } = {}) {
    return `<section class="card card-pad ${className}"><div class="card-heading"><div><h2>${escapeHtml(title)}</h2>${desc ? `<p>${escapeHtml(desc)}</p>` : ""}</div>${tag}</div>${body}</section>`;
  }
  function empty(icon, title, message, action, label) {
    return `<div class="empty-state"><div class="empty-icon" aria-hidden="true">${icon}</div><h3>${escapeHtml(title)}</h3><p>${escapeHtml(message)}</p>${button(escapeHtml(label), action, "button button-primary")}</div>`;
  }
  function projectPill() {
    const project = currentProject();
    return `<span class="tag">${project ? `Project · ${escapeHtml(project.name)}` : "No project selected"}</span>`;
  }

  function serviceCatalog({ signedOut = false } = {}) {
    const services = [
      ["Managed PostgreSQL 17 & Table Editor", "Isolated schemas, typed tables, relationships, and automatic RLS.", signedOut ? "auth-signup" : "go-models", signedOut ? "Create account" : "Open table editor", "▤"],
      ["Authentication & User Management", "Email verification, rotating sessions, and password recovery.", signedOut ? "auth-signup" : "open-account", signedOut ? "Create account" : "Open auth", "⌘"],
      ["Private & Public Object Storage", "Buckets, usage telemetry, and HMAC signed download URLs.", signedOut ? "auth-signup" : "go-storage", signedOut ? "Create account" : "Open storage", "▣"],
      ["Realtime Changefeeds", "Live PostgreSQL NOTIFY streams delivered over authenticated SSE.", signedOut ? "auth-signup" : "go-realtime", signedOut ? "Create account" : "Open realtime", "⌁"],
      ["Encrypted Backups & Point-in-Time Restore", "Verified .fbproj archives and deleted-project recovery.", signedOut ? "auth-signup" : "go-backups", signedOut ? "Create account" : "Open backups", "⟳"]
    ];
    return `<div class="service-grid">${services.map(([title, description, actionName, label, icon]) => `<article class="service-card"><div class="service-icon" aria-hidden="true">${icon}</div><div class="service-card-copy"><h3>${escapeHtml(title)}</h3><p>${escapeHtml(description)}</p></div>${button(escapeHtml(label), actionName, "button button-secondary button-small")}</article>`).join("")}</div>`;
  }

  function apiSnippetForModel(modelName) {
    if (!state.projectId || !modelName) return "Select a live model to generate its REST snippet.";
    const endpoint = `${window.location.origin}/api/projects/${state.projectId}/data/${encodeURIComponent(modelName)}`;
    return `const baseUrl = ${JSON.stringify(window.location.origin)};\nconst tableUrl = ${JSON.stringify(endpoint)};\n\n// GET\nconst rows = await fetch(tableUrl, { credentials: "include" }).then(response => response.json());\n\n// POST\nawait fetch(tableUrl, { method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ /* live ${modelName} fields */ }) });\n\n// PATCH / DELETE\nconst rowUrl = tableUrl + "?id=ROW_ID";\nawait fetch(rowUrl, { method: "PATCH", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ /* changed fields */ }) });\nawait fetch(rowUrl, { method: "DELETE", credentials: "include" });`;
  }

  function downloadTextFile(filename, contents) {
    const blob = new Blob([contents], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
  }

  function technicalDetails(project) {
    const modelDetails = state.models.map(model => `${model.name}: ${model.id || "native model"} · ${model.schema_name || "schema"}.${model.table_name || "table"}`).join("\n");
    const backupDetails = state.backups.map(backup => `${backup.id || "backup"} · ${backup.archive_sha256 || "checksum pending"}`).join("\n");
    return `<details class="technical-details"><summary>Technical details</summary><div class="technical-details-body"><div><span>Project ID</span><code>${escapeHtml(project?.id || "No project selected")}</code></div><div><span>Live models</span><code>${escapeHtml(modelDetails || "No models loaded")}</code></div><div><span>Backup checksums</span><code>${escapeHtml(backupDetails || "No backups loaded")}</code></div></div></details>`;
  }

  function render() {
    const titles = { overview: "Overview", projects: "Projects", models: "Models & data", members: "Members", storage: "Storage", realtime: "Realtime", backups: "Backups & recovery", keys: "API keys", account: "Account & diagnostics" };
    $("#crumbCurrent").textContent = titles[state.view] || "Workspace";
    $(".avatar").textContent = String(state.user?.email || "?").slice(0, 1).toUpperCase();
    renderHeaderControls();
    $$('[data-view]').forEach(item => {
      const active = item.dataset.view === state.view;
      item.classList.toggle("active", active);
      if (active) item.setAttribute("aria-current", "page"); else item.removeAttribute("aria-current");
    });
    const renderers = { overview: renderOverview, projects: renderProjects, models: renderModels, members: renderMembers, storage: renderStorage, realtime: renderRealtime, backups: renderBackups, keys: renderKeys, account: renderAccount };
    root.innerHTML = (renderers[state.view] || renderOverview)();
  }

  function renderOverview() {
    const project = currentProject();
    if (!state.authenticated) {
      return `${heading("SecuraFin-AI", "Good to see you", "A secure self-serve cloud console for PostgreSQL data, auth, storage, realtime, and recovery.", `${button("Create account", "auth-signup", "button button-primary")}${button("Sign in", "auth-login", "button button-secondary")}`)}
        ${card("Managed platform services", "Create an account to open live, tenant-isolated resources. Every workspace card is backed by the native API.", serviceCatalog({ signedOut: true }), { tag: `<span class="tag">5 managed services</span>` })}
        <div class="callout section-gap"><span aria-hidden="true">ⓘ</span><span>Signed-out mode shows the service catalog only. Project data, counters, storage usage, and recovery actions appear after the server establishes your HttpOnly session.</span></div>`;
    }
    const actions = `${button("＋ New Project", "new-project", "button button-primary")}${button("＋ Create", "global-create", "button button-secondary")}${button("Open project list", "go-projects")}`;
    const overviewProjects = state.projects.slice(0, 3).map(item => `<div class="list-row"><span class="row-icon" aria-hidden="true">▦</span><div class="list-row-main"><strong>${escapeHtml(item.name)}</strong><small>${escapeHtml(item.status || "active")} · created ${formatDate(item.created_at)}</small></div>${button("Open", "select-project", "button button-secondary button-small", `data-project="${escapeHtml(item.id)}"`)}</div>`).join("");
    const projectList = overviewProjects || empty("▦", "No projects yet", "Create a project to start organizing models, records, members, and files.", "new-project", "Create your first project");
    const bucketCount = project ? state.buckets.length : "—";
    const bytesUsed = project ? bytes(state.usage?.bytes_used || 0) : "—";
    const activeKeys = project ? state.keys.filter(item => !item.revoked_at && item.status !== "revoked").length : "—";
    const verifiedBackups = project ? state.backups.filter(item => item.status === "verified").length : "—";
    const realtimeLabel = state.realtime ? "Connected" : "Disconnected";
    return `${heading("Workspace", "Good to see you", "Your secure backend workspace for projects, data, storage, and recovery.", actions)}
      <div class="grid stats-grid stats-grid-wide">
        <div class="card stat-card"><div class="stat-label">Projects</div><div class="stat-value">${state.projects.length}</div><div class="stat-note">Visible to your account</div></div>
        <div class="card stat-card"><div class="stat-label">Database tables</div><div class="stat-value">${project ? state.models.length : "—"}</div><div class="stat-note">${escapeHtml(project?.name || "Select a project")}</div></div>
        <div class="card stat-card"><div class="stat-label">Storage buckets</div><div class="stat-value">${bucketCount}</div><div class="stat-note">${bytesUsed} used</div></div>
        <div class="card stat-card"><div class="stat-label">Team members</div><div class="stat-value">${project ? state.members.length : "—"}</div><div class="stat-note">Live project membership</div></div>
        <div class="card stat-card"><div class="stat-label">Active API keys</div><div class="stat-value">${activeKeys}</div><div class="stat-note">Project credentials</div></div>
        <div class="card stat-card"><div class="stat-label">Verified backups</div><div class="stat-value">${verifiedBackups}</div><div class="stat-note">Live recovery points</div></div>
        <div class="card stat-card"><div class="stat-label">Realtime stream</div><div class="stat-value stat-value-small">${realtimeLabel}</div><div class="stat-note">Authenticated PostgreSQL SSE</div></div>
      </div>
      <div class="grid two-column">
        ${card("Your projects", "Select a project to scope the workspace. Server authorization and PostgreSQL RLS enforce access.", projectList, { tag: projectPill() })}
        ${card("Quick start", "Continue with a common workspace action.", `<div class="list"><div class="list-row"><span class="row-icon">▤</span><div class="list-row-main"><strong>Define your data</strong><small>Create a model and add records.</small></div>${button("Open", "go-models", "button button-secondary button-small")}</div><div class="list-row"><span class="row-icon">♧</span><div class="list-row-main"><strong>Invite collaborators</strong><small>Create a team membership through the live API.</small></div>${button("Open", "go-members", "button button-secondary button-small")}</div><div class="list-row"><span class="row-icon">⟳</span><div class="list-row-main"><strong>Protect your project</strong><small>Create and verify an encrypted backup.</small></div>${button("Open", "go-backups", "button button-secondary button-small")}</div></div>`, { tag: `<span class="tag tag-good"><span class="pulse-dot"></span> RLS enforced by server</span>` })}
      </div>
      <div class="section-gap">${card("Managed platform services", "Open the live service surface for the selected project.", serviceCatalog(), { tag: `<span class="tag">5 managed services</span>` })}</div>
      ${technicalDetails(project)}`;
  }

  function renderProjects() {
    const rows = state.projects.map(project => `<div class="list-row"><span class="row-icon">▦</span><div class="list-row-main"><strong>${escapeHtml(project.name)}</strong><small>${escapeHtml(project.status || "active")} · ${escapeHtml(project.id)}</small></div>${button(project.id === state.projectId ? "Selected" : "Open", "select-project", "button button-secondary button-small", `data-project="${escapeHtml(project.id)}"`)}${button("Details", "project-details", "button button-secondary button-small", `data-project="${escapeHtml(project.id)}"`)}</div>`).join("");
    const list = rows || empty("▦", "No projects yet", "Create a project to get a private RLS-scoped workspace for data, members, and files.", "new-project", "Create project");
    return `${heading("Workspace / projects", "Projects", "Each project is isolated by tenant-aware authorization and PostgreSQL row-level security.", button("＋ Create project", "new-project", "button button-primary"))}
      ${card("Project directory", "Open a project or create a new isolated workspace.", `<div class="list">${list}</div>`, { tag: `<span class="tag">${state.projects.length} projects</span>` })}
      <div class="grid two-column section-gap">${card("Project lifecycle", "Deletion freezes project access and creates a verified recovery backup first.", `<div class="callout callout-warn"><span aria-hidden="true">ⓘ</span><span>Project deletion enters the configured recovery period. Use <strong>Backups &amp; recovery → Deleted project backups</strong> to restore during that period. Permanent purge is controlled by the operator maintenance workflow.</span></div>`, { tag: `<span class="tag tag-warn">Owner action</span>` })}
      ${card("Selected project", "The active project scopes the screens and API calls below.", `<div class="metric-line"><span>Name</span><strong>${escapeHtml(currentProject()?.name || "No project selected")}</strong></div><div class="metric-line"><span>Project ID</span><strong class="mono">${escapeHtml(state.projectId || "—")}</strong></div><div class="split-actions section-gap">${button("View project", "project-details")} ${button("Request deletion", "delete-project", "button button-danger")}</div>`, { tag: projectPill() })}</div>`;
  }

  function renderModels() {
    const models = state.models.map(model => {
      const relationshipCount = state.relationships.filter(rel => rel.source_model_id === model.id || rel.target_model_id === model.id || rel.source_model === model.name || rel.target_model === model.name).length;
      const schemaPills = (model.columns || []).slice(0, 8).map(column => `<span class="schema-pill">${escapeHtml(column.name)} · ${escapeHtml(column.type || "text")}</span>`).join("");
      return `<div class="list-row model-switcher-row"><span class="row-icon">▤</span><div class="list-row-main"><strong>${escapeHtml(model.name)}</strong><div class="schema-pills">${schemaPills || `<span class="schema-pill">No columns returned</span>`}</div><small>${(model.columns || []).length} fields · ${relationshipCount} relationship${relationshipCount === 1 ? "" : "s"} · PostgreSQL RLS active</small></div><span class="tag tag-good">RLS Active</span>${relationshipCount ? `<span class="tag">FK ${relationshipCount}</span>` : ""}${button(model.name === state.model ? "Selected" : "Open data", "select-model", "button button-secondary button-small", `data-model="${escapeHtml(model.name)}"`)}</div>`;
    }).join("");
    const modelList = !state.projectId ? empty("▦", "Select a project first", "Models and records are scoped to an active project.", "go-projects", "Choose a project") : models || empty("▤", "No models defined", "Create a model to define typed columns and start storing project records.", "new-model", "Create first model");
    const selected = state.models.find(model => model.name === state.model);
    const columns = selected?.columns || [];
    const records = state.rows.map(row => `<tr><td class="mono">${escapeHtml(row.id)}</td>${columns.filter(column => column.name !== "id").slice(0, 3).map(column => `<td>${escapeHtml(typeof row[column.name] === "object" ? JSON.stringify(row[column.name]) : row[column.name] ?? "—")}</td>`).join("")}<td><div class="button-row">${button("Edit", "edit-row", "button button-secondary button-small", `data-row="${escapeHtml(row.id)}"`)}${button("Delete", "delete-row", "button button-danger button-small", `data-row="${escapeHtml(row.id)}"`)}</div></td></tr>`).join("");
    const table = state.rows.length ? `<div class="table-wrap"><table><thead><tr><th>ID</th>${columns.filter(column => column.name !== "id").slice(0, 3).map(column => `<th>${escapeHtml(column.name)}</th>`).join("")}<th>Actions</th></tr></thead><tbody>${records}</tbody></table></div>` : !state.projectId ? empty("▦", "Select a project first", "Records are scoped to a project.", "go-projects", "Choose a project") : !state.model ? empty("▤", "Create or select a model", "Choose a model before adding records.", "new-model", "Create a model") : empty("▧", "No records in this model", "Add a row to start exploring typed data and project-scoped queries.", "new-row", "Add first record");
    const snippet = state.showApiSnippet ? `<div class="snippet-block model-api-snippet"><div class="snippet-heading"><strong>REST API · ${escapeHtml(selected?.name || "selected table")}</strong>${button("Copy snippet", "copy-connect", "button button-secondary button-small", `data-value="${escapeHtml(apiSnippetForModel(selected?.name || ""))}"`)}</div><pre class="code-block">${escapeHtml(apiSnippetForModel(selected?.name || ""))}</pre></div>` : "";
    return `${heading("Project / data", "Models & data", "Define a schema, inspect records, and manage project relationships.", `${button("＋ New Data Model", "new-model", "button button-primary")}${button("＋ Add Record", "new-row", "button button-secondary")}`)}
      <div class="grid two-column">${card("Models", "Schema changes are project-scoped and role-checked by the API.", `<div class="list">${modelList}</div>`, { tag: `<span class="tag">${state.models.length} models</span>` })}
      ${card("Relationships", "Connect model fields with referential rules.", state.relationships.length ? `<div class="list">${state.relationships.map(rel => `<div class="list-row"><span class="row-icon">↗</span><div class="list-row-main"><strong>${escapeHtml(rel.source_model || rel.source_model_id)}.${escapeHtml(rel.source_column)} → ${escapeHtml(rel.target_model || rel.target_model_id)}</strong><small>${escapeHtml(rel.relation_type || "many_to_one")} · on delete ${escapeHtml(rel.on_delete || "restrict")}</small></div>${button("Remove", "delete-relationship", "button button-danger button-small", `data-id="${escapeHtml(rel.id)}"`)}</div>`).join("")}</div>` : !state.projectId ? empty("▦", "Select a project first", "Relationships are scoped to a project.", "go-projects", "Choose a project") : empty("↗", "No relationships yet", "Define links between models for consistent relational data.", "new-relationship", "Add relationship"), { tag: `<span class="tag">Schema</span>` })}</div>
      <h2 class="section-title">${escapeHtml(selected?.name || "Selected model")} · records</h2>
      ${card("Record browser", "Read, create, edit, and delete records through the project data API.", `<div class="split-actions section-actions">${button("↻ Refresh records", "refresh-model-data", "button button-secondary button-small")}${button("＋ Add record", "new-row", "button button-primary button-small")}${button(state.showApiSnippet ? "Hide API snippet" : "Show API snippet", "toggle-api-snippet", "button button-secondary button-small")}</div>${snippet}${table}`, { tag: `<span class="tag tag-good">RLS Active · ${state.rows.length} shown</span>` })}`;
  }

  function renderMembers() {
    const rows = state.members.map(member => `<div class="list-row"><span class="row-icon">${escapeHtml((member.email || "?").slice(0, 1).toUpperCase())}</span><div class="list-row-main"><strong>${escapeHtml(member.email)}</strong><small>${escapeHtml(member.status || "active")} · ${escapeHtml(member.user_id)}</small></div><span class="tag">${escapeHtml(member.role)}</span>${member.role !== "owner" ? button("Remove", "remove-member", "button button-danger button-small", `data-id="${escapeHtml(member.user_id)}"`) : ""}</div>`).join("");
    const body = !state.projectId ? empty("▦", "Select a project first", "Memberships belong to a project.", "go-projects", "Choose a project") : rows ? `<div class="list">${rows}</div>` : empty("♧", "No members yet", "Invite a verified account and grant the minimum role it needs.", "invite-member", "Invite member");
    return `${heading("Project / access", "Members", "Manage project membership. The API and PostgreSQL RLS enforce every project boundary.", button("＋ Invite Member", "invite-member", "button button-primary"))}
      <div class="grid two-column">${card("Project members", "Owner, admin, editor, and viewer roles map to scoped capabilities.", body, { tag: projectPill() })}
      ${card("Role guide", "Choose the least privilege needed for each collaborator.", `<div class="metric-line"><span>Admin</span><strong>Manage members and project settings</strong></div><div class="metric-line"><span>Editor</span><strong>Write schema, data, and files</strong></div><div class="metric-line"><span>Viewer</span><strong>Read allowed project data</strong></div><div class="callout section-gap"><span aria-hidden="true">ⓘ</span><span>Membership changes take effect through server authorization; realtime streams are reauthorized and revoked when access changes.</span></div>`, { tag: `<span class="tag tag-good">Server enforced</span>` })}</div>`;
  }

  function renderStorage() {
    const bucketItems = state.buckets.map(bucket => `<div class="list-row bucket-row"><span class="row-icon">▣</span><div class="list-row-main"><strong>${escapeHtml(bucket.name)}</strong><small>${bucket.is_public ? "Public access enabled" : "Private bucket"} · max ${bytes(bucket.max_file_bytes)} · live API bucket</small></div><span class="tag ${bucket.is_public ? "tag-warn" : "tag-good"}">${bucket.is_public ? "Public" : "Private"}</span>${button("Open", "select-bucket", "button button-secondary button-small", `data-bucket="${escapeHtml(bucket.name)}"`)}${button("Delete", "delete-bucket", "button button-danger button-small", `data-bucket="${escapeHtml(bucket.name)}"`)}</div>`).join("");
    const files = state.objects.map(object => `<div class="list-row"><span class="row-icon">⌕</span><div class="list-row-main"><strong>${escapeHtml(object.object_key)}</strong><small>${escapeHtml(object.mime_type)} · ${bytes(object.size_bytes)} · SHA-256 ${escapeHtml(object.sha256 || "verified on server")}</small></div>${button("Get signed link", "signed-url", "button button-secondary button-small", `data-key="${escapeHtml(object.object_key)}"`)}${button("Download", "download-object", "button button-secondary button-small", `data-key="${escapeHtml(object.object_key)}"`)}${button("Delete", "delete-object", "button button-danger button-small", `data-key="${escapeHtml(object.object_key)}"`)}</div>`).join("");
    const bucketBody = !state.projectId ? empty("▦", "Select a project first", "Storage buckets are scoped to a project.", "go-projects", "Choose a project") : bucketItems ? `<div class="list">${bucketItems}</div>` : empty("▣", "No buckets yet", "Create a bucket to set privacy, file-size limits, and allowed MIME types.", "new-bucket", "Create first bucket");
    const fileBody = !state.projectId ? empty("▦", "Select a project first", "Stored objects are scoped to a project.", "go-projects", "Choose a project") : !state.buckets.length ? empty("▣", "Create a bucket first", "Buckets define project file privacy and upload limits.", "new-bucket", "Create a bucket") : files ? `<div class="list">${files}</div>` : empty("⌕", "No files in this bucket", "Upload a file or create a signed download link for an existing object.", "upload-file", "Upload first file");
    return `${heading("Project / files", "Storage", "Manage private project files, buckets, usage, and expiring signed links.", `${button("＋ Create Bucket", "new-bucket", "button button-primary")}${button("Upload File", "upload-file", "button button-secondary")}`)}
      <div class="grid two-column">${card("Buckets", "Private by default. Public access is an explicit bucket setting.", bucketBody, { tag: `<span class="tag">${state.buckets.length} buckets</span>` })}
      ${card("Storage usage", "Live usage returned by GET /api/projects/:id/storage/usage.", `<div class="metric-line"><span>Objects</span><strong>${Number(state.usage?.object_count ?? state.objects.length)}</strong></div><div class="metric-line"><span>Bytes used</span><strong>${bytes(state.usage?.bytes_used ?? state.objects.reduce((sum, item) => sum + Number(item.size_bytes || 0), 0))}</strong></div><div class="metric-line"><span>Selected bucket</span><strong>${escapeHtml(state.selectedBucket || "—")}</strong></div><div class="metric-line"><span>Privacy</span><strong>${escapeHtml(state.buckets.find(item => item.name === state.selectedBucket)?.is_public ? "Public" : "Private / signed")}</strong></div><div class="split-actions section-gap">${button("↻ Refresh usage", "refresh-storage", "button button-secondary button-small")}${button("Create signed link", "signed-url", "button button-secondary button-small")}</div>`, { tag: `<span class="tag tag-good">SHA-256 tracked</span>` })}</div>
      <h2 class="section-title">Objects · ${escapeHtml(state.selectedBucket || state.buckets[0]?.name || "select a bucket")}</h2>${card("Project files", "List, upload, download, share temporarily, or remove objects.", `<div class="split-actions section-actions">${button("↑ Upload file", "upload-file", "button button-primary button-small")}${button("↻ Refresh files", "refresh-storage", "button button-secondary button-small")}${button("Open public route", "public-file", "button button-secondary button-small")}</div>${fileBody}`, { tag: projectPill() })}`;
  }

  function renderRealtime() {
    const logs = state.events.map(event => `<div class="list-row"><span class="row-icon">${event.type === "revoked" ? "!" : "⌁"}</span><div class="list-row-main"><strong>${escapeHtml(event.type)}</strong><small>${formatDate(event.at)} · ${escapeHtml(JSON.stringify(event.data || {}))}</small></div></div>`).join("");
    const selected = state.models.find(model => model.name === state.model);
    const columns = selected?.columns || [];
    const rows = state.rows.map(row => `<tr><td class="mono">${escapeHtml(row.id)}</td>${columns.filter(column => column.name !== "id").slice(0, 3).map(column => `<td>${escapeHtml(typeof row[column.name] === "object" ? JSON.stringify(row[column.name]) : row[column.name] ?? "—")}</td>`).join("")}</tr>`).join("");
    const rowTable = !state.projectId ? empty("▦", "Select a project first", "Records are scoped to a project.", "go-projects", "Choose a project") : !state.model ? empty("▤", "Select a model first", "Choose a model to see its live records.", "go-models", "Choose a model") : rows ? `<div class="table-wrap"><table><thead><tr><th>ID</th>${columns.filter(column => column.name !== "id").slice(0, 3).map(column => `<th>${escapeHtml(column.name)}</th>`).join("")}</tr></thead><tbody>${rows}</tbody></table></div>` : empty("▧", "No records in this model", "Create a record in Models & data. PostgreSQL changes will arrive here over SSE.", "go-models", "Open model data");
    const eventBody = !state.projectId
      ? empty("▦", "Select a project first", "Realtime subscriptions are scoped to a project.", "go-projects", "Choose a project")
      : !state.model
        ? empty("▤", "Select a model first", "The SSE endpoint subscribes to one project model at a time.", "go-models", "Choose or create a model")
        : logs ? `<div class="list">${logs}</div>` : empty("⌁", "No events received", "Connect the stream to see authorized PostgreSQL changes here.", "start-realtime", "Connect realtime");
    return `${heading("Project / live updates", "Realtime", "Subscribe to project changes over server-sent events. Access is rechecked while the stream is open.", `${button(state.realtime ? "Disconnect stream" : "▶ Connect stream", state.realtime ? "stop-realtime" : "start-realtime", state.realtime ? "button button-danger" : "button button-primary")}`)}
      <div class="grid two-column">${card("Event stream", "Events arrive over the authenticated project SSE route.", `<div class="metric-line"><span>Connection</span><strong>${state.realtime ? "Connected" : "Not connected"}</strong></div><div class="metric-line"><span>Project</span><strong>${escapeHtml(currentProject()?.name || "No project selected")}</strong></div><div class="metric-line"><span>Model filter</span><strong>${escapeHtml(state.model || "No model selected")}</strong></div><div class="split-actions section-gap">${button("Connect with selected model", "start-realtime", "button button-primary button-small")}${button("Choose a model", "go-models", "button button-secondary button-small")}${button("View access status", "realtime-status", "button button-secondary button-small")}</div>`, { tag: state.realtime ? `<span class="tag tag-good"><span class="pulse-dot"></span> Streaming</span>` : `<span class="tag">Disconnected</span>` })}
      ${card("Recent events", "The stream emits ready, postgres_changes, revoked, and error events.", eventBody, { tag: `<span class="tag">${state.events.length} events</span>` })}</div>
      <div class="section-gap">${card(`${escapeHtml(state.model || "Selected model")} · live records`, "This table reloads from PostgreSQL when the authorized SSE stream reports a committed model change.", `<div class="split-actions section-actions">${button("↻ Refresh records", "refresh-model-data", "button button-secondary button-small")}</div>${rowTable}`, { tag: `<span class="tag">${state.rows.length} rows</span>` })}</div>
      <div class="callout section-gap"><span aria-hidden="true">ⓘ</span><span>The stream uses the HttpOnly session cookie and PostgreSQL NOTIFY. Session credentials are never copied into browser storage.</span></div>`;
  }

  function renderBackups() {
    const backups = state.backups.map(backup => `<div class="list-row"><span class="row-icon">⟳</span><div class="list-row-main"><strong>${escapeHtml(backup.kind || "project")} · ${escapeHtml(backup.status || "unknown")}</strong><small>${formatDate(backup.created_at)} · ${bytes(backup.size_bytes)} · SHA-256 ${escapeHtml(backup.archive_sha256 || "pending")}</small></div>${button("Download", "download-backup", "button button-secondary button-small", `data-backup="${escapeHtml(backup.id)}"`)}${button("Restore", "restore-backup", "button button-primary button-small", `data-backup="${escapeHtml(backup.id)}"`)}</div>`).join("");
    const deleted = state.deletedBackups.map(backup => `<div class="list-row"><span class="row-icon">↶</span><div class="list-row-main"><strong>${escapeHtml(backup.project_name || "Deleted project")} · recovery available</strong><small>Expires ${formatDate(backup.recovery_expires_at || backup.expires_at)} · ${escapeHtml(backup.id)}</small></div>${button("Recover project", "restore-backup", "button button-primary button-small", `data-backup="${escapeHtml(backup.id)}" data-restore-mode="new_project"`)}</div>`).join("");
    const backupBody = !state.projectId ? empty("▦", "Select a project first", "Project backups are scoped to a project.", "go-projects", "Choose a project") : backups ? `<div class="list">${backups}</div>` : empty("⟳", "No backups yet", "Create an encrypted, checksum-verified project recovery point.", "create-backup", "Create first backup");
    const deletedBody = deleted ? `<div class="list">${deleted}</div>` : empty("↶", "No deleted projects to recover", "Projects within their configured recovery window will appear here after deletion.", "refresh-backups", "Check recovery window");
    return `${heading("Project / safety", "Backups & recovery", "Create encrypted backups, import project archives, and restore to a new or existing project.", `${button("＋ Create backup", "create-backup", "button button-primary")}${button("Import archive", "import-backup", "button button-secondary")}`)}
      <div class="grid two-column">${card("Verified backups", "Archive integrity and checksum are checked before restore.", backupBody, { tag: `<span class="tag tag-good">Encrypted archive</span>` })}
      ${card("Deleted project recovery", "Owner recovery remains available during the configured retention period.", deletedBody, { tag: `<span class="tag tag-warn">Retention window</span>` })}</div>
      <div class="grid two-column section-gap">${card("Restore operations", "Follow the restore job and verify its completed state.", state.restores.length ? `<div class="list">${state.restores.map(item => `<div class="list-row"><span class="row-icon">✓</span><div class="list-row-main"><strong>${escapeHtml(item.status)} · ${escapeHtml(item.mode || "restore")}</strong><small>Restore ID ${escapeHtml(item.id)} · ${formatDate(item.created_at)}</small></div>${button("Check status", "check-restore", "button button-secondary button-small", `data-restore="${escapeHtml(item.id)}"`)}</div>`).join("")}</div>` : empty("✓", "No active restore jobs", "Submitted restore operations and their status appear here.", "refresh-backups", "Refresh backups"), { tag: `<span class="tag">${state.restores.length} operations</span>` })}
      ${card("Recovery guarantees", "Replacement restore fences project writes until completion or safe recovery.", `<div class="metric-line"><span>Integrity</span><strong>SHA-256 verified</strong></div><div class="metric-line"><span>Encryption</span><strong>Authenticated archive</strong></div><div class="metric-line"><span>Replacement</span><strong>Pre-restore backup required</strong></div><div class="callout section-gap"><span aria-hidden="true">ⓘ</span><span>Full-platform recovery is an operator CLI workflow. This screen handles project-level archives through the documented API.</span></div>`, { tag: `<span class="tag">Project scope</span>` })}</div>`;
  }

  function renderKeys() {
    const keys = state.keys.map(key => {
      const id = key.id || key.key_id;
      const prefix = key.prefix || key.key_prefix || "";
      const revoked = Boolean(key.revoked_at) || key.status === "revoked";
      const status = key.status || (revoked ? "revoked" : "active");
      return `<div class="list-row"><span class="row-icon">⌘</span><div class="list-row-main"><strong>${escapeHtml(key.name)} · ${escapeHtml(key.key_type)}</strong><small>${escapeHtml(prefix)}… · ${escapeHtml((key.scopes || []).join(", "))} · ${escapeHtml(status)}</small></div>${revoked ? `<span class="tag tag-warn">Revoked</span>` : button("Revoke", "revoke-key", "button button-danger button-small", `data-id="${escapeHtml(id)}"`)}</div>`;
    }).join("");
    const body = !state.projectId ? empty("▦", "Select a project first", "API keys are restricted to a project.", "go-projects", "Choose a project") : keys ? `<div class="list">${keys}</div>` : empty("⌘", "No API keys yet", "Create a scoped project credential for a trusted integration.", "new-key", "Create API key");
    return `${heading("Project / credentials", "API keys", "Create and revoke project credentials. A secret is shown once at creation.", button("＋ Create key", "new-key", "button button-primary"))}
      <div class="grid two-column">${card("Project credentials", "Secrets are never retrievable after creation. Revoke credentials you no longer use.", body, { tag: `<span class="tag tag-warn">Shown once</span>` })}
      ${card("Credential safety", "Use the narrowest scope and keep service keys on trusted servers.", `<div class="metric-line"><span>Public key</span><strong>schema:read only</strong></div><div class="metric-line"><span>Service key</span><strong>* or exact native scopes</strong></div><div class="callout callout-warn section-gap"><span aria-hidden="true">!</span><span>Never embed a service key in a public browser application. The native credential guard allows public credentials only for schema:read; service credentials remain server-side and project-bound.</span></div>`, { tag: `<span class="tag">Project scoped</span>` })}</div>`;
  }

  function renderAccount() {
    return `${heading("Workspace / settings", "Account & diagnostics", "Manage your session and inspect live service readiness without exposing credentials.", `${button("Refresh diagnostics", "health-checks", "button button-primary")}`)}
      <div class="grid two-column">${card("Authentication", "Session state uses the HttpOnly cookie managed by the server.", `<div class="metric-line"><span>Account</span><strong>${escapeHtml(state.user?.email || "Not signed in")}</strong></div><div class="metric-line"><span>Session</span><strong>${state.authenticated ? "Authenticated" : "Signed out"}</strong></div><div class="metric-line"><span>Display name</span><strong>${escapeHtml(state.profile?.display_name || "Not set")}</strong></div><div class="split-actions section-gap">${button("Sign in", "auth-login", "button button-primary button-small")}${button("Create account", "auth-signup", "button button-secondary button-small")}${button("Load profile", "auth-profile-load", "button button-secondary button-small")}${button("Refresh session", "auth-session", "button button-secondary button-small")}${button("Rotate session", "auth-refresh", "button button-secondary button-small")}${button("Sign out", "auth-logout", "button button-danger button-small")}</div><div class="split-actions section-gap">${button("Verify email", "auth-verify", "button button-secondary button-small")}${button("Recover password", "auth-recover", "button button-secondary button-small")}${button("Set new password", "auth-password", "button button-secondary button-small")}${button("Edit profile", "auth-profile", "button button-secondary button-small")}</div>`, { tag: `<span class="tag">Cookie session</span>` })}
      ${card("Service health", "Live diagnostics query PostgreSQL, private storage, and authentication health.", `<div class="metric-line"><span>HTTP liveness</span><strong>GET /health/live</strong></div><div class="metric-line"><span>Database and storage readiness</span><strong>GET /health</strong></div><div class="metric-line"><span>Auth / database health</span><strong>GET /api/auth/health</strong></div><div class="split-actions section-gap">${button("Run live health checks", "health-checks", "button button-primary button-small")}</div><div id="healthResults" class="section-gap" aria-live="polite"></div>`, { tag: `<span class="tag">Live checks</span>` })}</div>
      <h2 class="section-title">Session and tenant security</h2>
      <div class="grid two-column">${card("Session controls", "Session rotation and logout are executed by the API.", `<div class="callout"><span aria-hidden="true">ⓘ</span><span>Browser session credentials are held in HttpOnly cookies. The UI does not copy them into localStorage or URL parameters.</span></div>`, { tag: `<span class="tag tag-good">HttpOnly</span>` })}${card("Project authorization", "Changing the selected project only changes the requested project ID.", `<div class="callout"><span aria-hidden="true">ⓘ</span><span>Tenant isolation is enforced by authenticated API checks and database row-level security. Client-side project selection is never an authorization boundary.</span></div><div class="split-actions section-gap">${button("Check access to another project ID", "isolation-check", "button button-secondary button-small")}</div><div id="isolationResult" class="section-gap" aria-live="polite"></div>`, { tag: `<span class="tag tag-good">RLS enforced</span>` })}</div>`;
  }

  function modalForm(title, description, action, fields, submitLabel = "Continue", danger = false) {
    dialogBody.innerHTML = `<form id="actionForm" class="dialog-content" data-form-action="${escapeHtml(action)}"><h2 id="dialogTitle">${escapeHtml(title)}</h2><p>${escapeHtml(description)}</p><div class="field-grid">${fields}</div><div class="dialog-actions"><button type="button" class="button button-secondary" data-action="close-dialog">Cancel</button><button type="submit" class="button ${danger ? "button-danger" : "button-primary"}">${escapeHtml(submitLabel)}</button></div></form>`;
    if (!dialog.open) dialog.showModal();
    const first = $("input, select, textarea", dialogBody);
    first?.focus({ preventScroll: true });
  }

  function modalContent(title, description, body) {
    dialogBody.innerHTML = `<div class="dialog-content"><h2 id="dialogTitle">${escapeHtml(title)}</h2><p>${escapeHtml(description)}</p>${body}<div class="dialog-actions"><button type="button" class="button button-primary" data-action="close-dialog">Close</button></div></div>`;
    if (!dialog.open) dialog.showModal();
  }

  function field(label, name, { type = "text", placeholder = "", value = "", hint = "", required = true, full = false, options = null, multiple = false, min = null, max = null, accept = null } = {}) {
    const id = `f-${name}`;
    let input;
    if (options) input = `<select id="${id}" name="${escapeHtml(name)}" ${required ? "required" : ""}>${options.map(item => `<option value="${escapeHtml(item.value)}" ${item.value === value ? "selected" : ""}>${escapeHtml(item.label)}</option>`).join("")}</select>`;
    else if (type === "textarea") input = `<textarea id="${id}" name="${escapeHtml(name)}" placeholder="${escapeHtml(placeholder)}" ${required ? "required" : ""}>${escapeHtml(value)}</textarea>`;
    else input = `<input id="${id}" name="${escapeHtml(name)}" type="${escapeHtml(type)}" placeholder="${escapeHtml(placeholder)}" value="${escapeHtml(value)}" ${required ? "required" : ""} ${multiple ? "multiple" : ""} ${min !== null ? `min="${min}"` : ""} ${max !== null ? `max="${max}"` : ""} ${accept ? `accept="${escapeHtml(accept)}"` : ""}>`;
    return `<div class="field ${full ? "full" : ""}"><label for="${id}">${escapeHtml(label)}</label>${input}${hint ? `<span class="field-hint">${escapeHtml(hint)}</span>` : ""}</div>`;
  }

  function checkbox(label, name, value, { checked = false, disabled = false, hint = "", className = "" } = {}) {
    return `<label class="checkbox-option ${className}"><input type="checkbox" name="${escapeHtml(name)}" value="${escapeHtml(value)}"${checked ? " checked" : ""}${disabled ? " disabled" : ""}><span><strong>${escapeHtml(label)}</strong>${hint ? `<small>${escapeHtml(hint)}</small>` : ""}</span></label>`;
  }

  function apiKeyScopeField() {
    const scopes = ENFORCED_API_KEY_SCOPES.map(([value, label]) => checkbox(label, "scopes", value, {
      checked: value === PUBLIC_API_KEY_SCOPE,
      disabled: false,
      hint: value === "*" ? "Service credentials only; grants every enforced project scope." : value === PUBLIC_API_KEY_SCOPE ? "Public credentials are accepted by the native guard only for schema reads." : "Available to service credentials when the native route requests this scope."
    })).join("");
    return `<fieldset class="field full scope-fieldset"><legend>Native API scopes</legend><p class="field-hint">Public key: <strong>schema:read only</strong>. Service key: choose <strong>*</strong> for all native project/data/storage/admin routes, or narrow it to the exact route scopes below.</p><div class="scope-grid">${scopes}</div></fieldset>`;
  }

  function showCreateLauncher() {
    modalContent("Create", "Choose a live resource or workspace action. Each option opens the existing form and native FastAPI route.", `<div class="launcher-grid"><div class="launcher-item">${button("New Project", "new-project", "button button-primary")}<small>POST /api/projects</small></div><div class="launcher-item">${button("Database Table", "new-model", "button button-secondary")}<small>POST /api/projects/:id/models</small></div><div class="launcher-item">${button("Table Relationship", "new-relationship", "button button-secondary")}<small>POST /api/projects/:id/relationships</small></div><div class="launcher-item">${button("Storage Bucket", "new-bucket", "button button-secondary")}<small>POST /api/projects/:id/storage/buckets</small></div><div class="launcher-item">${button("API Key", "new-key", "button button-secondary")}<small>POST /api/projects/:id/api-keys</small></div><div class="launcher-item">${button("Team Invite", "invite-member", "button button-secondary")}<small>POST /api/projects/:id/members</small></div><div class="launcher-item">${button("Backup Snapshot", "create-backup", "button button-secondary")}<small>POST /api/projects/:id/backups</small></div></div>`);
  }

  async function showConnectApp() {
    const project = currentProject();
    if (!project) return toast("Select a project", "Choose an active project before connecting SIR. Network.", "error");
    if (!state.models.length || !state.buckets.length) {
      const [models, buckets] = await Promise.all([
        apiFetch(projectPath("/models"), { quiet: true }),
        apiFetch(projectPath("/storage/buckets"), { quiet: true })
      ]);
      state.models = models.models || state.models;
      state.buckets = buckets.buckets || state.buckets;
    }
    const baseUrl = window.location.origin;
    const apiKey = state.lastCreatedApiKeySecret || "PASTE_YOUR_SERVICE_API_KEY";
    const modelName = state.model || state.models[0]?.name || "";
    const bucketName = state.selectedBucket || state.buckets[0]?.name || "";
    const modelPath = modelName ? `/data/${encodeURIComponent(modelName)}` : "/models";
    const realtimePath = modelName ? `/realtime?model=${encodeURIComponent(modelName)}` : "/realtime";
    const envSnippet = `SECURAFIN_BASE_URL=${baseUrl}\nSECURAFIN_PROJECT_ID=${project.id}\nSECURAFIN_API_KEY=${apiKey}`;
    const fetchSnippet = `const baseUrl = ${JSON.stringify(baseUrl)};\nconst projectId = ${JSON.stringify(project.id)};\nconst tableName = ${JSON.stringify(modelName)};\nconst bucketName = ${JSON.stringify(bucketName)};\n\nconst response = await fetch(\`${baseUrl}/api/projects/${project.id}${modelPath}\`, {\n  credentials: "include",\n  headers: { "X-Feltus-Key": process.env.SECURAFIN_API_KEY }\n});\nconst data = await response.json();`;
    const realtimeSnippet = `const stream = new EventSource(\`${baseUrl}/api/projects/${project.id}${realtimePath}\`, { withCredentials: true });\nstream.addEventListener("postgres_changes", event => {\n  const change = JSON.parse(event.data);\n  console.log("${modelName || "selected table"} change", change);\n});`;
    const curlSnippet = `curl "${baseUrl}/api/projects/${project.id}${modelPath}" \\\n  -H "X-Feltus-Key: ${apiKey}"`;
    const guideText = `SECURAFIN-AI CONNECTION GUIDE\n\nBase API URL: ${baseUrl}\nProject ID: ${project.id}\nActive table: ${modelName || "No table created"}\nActive bucket: ${bucketName || "No bucket created"}\n\nENVIRONMENT\n${envSnippet}\n\nJAVASCRIPT FETCH\n${fetchSnippet}\n\nJAVASCRIPT EVENTSOURCE\n${realtimeSnippet}\n\nCURL\n${curlSnippet}\n\nSECURITY\nService keys are server-only credentials. Do not commit this file or expose it in browser code. Rotate the service key if this file is shared or exposed.\n`;
    state.lastConnectGuide = guideText;
    const copy = value => button("Copy", "copy-connect", "button button-secondary button-small", `data-value="${escapeHtml(value)}"`);
    const downloadName = `${String(project.name || project.id || "project").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "project"}-connection.txt`;
    modalContent("Connect App", "Use this live project connection from your application. Public keys are limited to schema:read; service keys are server-only credentials.", `<div class="connect-app-summary"><div class="metric-line"><span>Base API URL</span><strong class="mono">${escapeHtml(baseUrl)}</strong></div><div class="metric-line"><span>Project ID</span><strong class="mono">${escapeHtml(project.id)}</strong></div><div class="metric-line"><span>Active table</span><strong class="mono">${escapeHtml(modelName || "No table created")}</strong></div><div class="metric-line"><span>Active bucket</span><strong class="mono">${escapeHtml(bucketName || "No bucket created")}</strong></div></div><div class="connect-key-grid"><div class="callout"><span aria-hidden="true">◌</span><span><strong>Public Key</strong><br>Use an <code>fb_pub_…</code> credential in browser code only for native <code>schema:read</code>.</span></div><div class="callout callout-warn"><span aria-hidden="true">!</span><span><strong>Service Key</strong><br>Use an <code>fb_srv_…</code> credential only on trusted servers. Never ship it to a browser or commit it.</span></div></div><div class="split-actions section-gap"><button type="button" class="button button-primary button-small" data-action="download-connect">Download ${escapeHtml(downloadName)}</button><span class="field-hint">Includes the connection snippets shown below.</span></div><div class="snippet-block"><div class="snippet-heading"><strong>Environment</strong>${copy(envSnippet)}</div><pre class="code-block">${escapeHtml(envSnippet)}</pre></div><div class="snippet-block"><div class="snippet-heading"><strong>JavaScript fetch · ${escapeHtml(modelName || "models")}</strong>${copy(fetchSnippet)}</div><pre class="code-block">${escapeHtml(fetchSnippet)}</pre></div><div class="snippet-block"><div class="snippet-heading"><strong>JavaScript EventSource · ${escapeHtml(modelName || "project stream")}</strong>${copy(realtimeSnippet)}</div><pre class="code-block">${escapeHtml(realtimeSnippet)}</pre></div><div class="snippet-block"><div class="snippet-heading"><strong>curl · ${escapeHtml(bucketName || "project")}</strong>${copy(curlSnippet)}</div><pre class="code-block">${escapeHtml(curlSnippet)}</pre></div>`);
  }

  async function action(actionName, element) {
    const project = currentProject();
    const data = element?.dataset || {};
    const unauthenticatedActions = new Set(["sidebar-toggle", "open-account", "health-checks", "auth-login", "auth-signup", "auth-verify", "auth-recover", "auth-password", "close-dialog"]);
    if (!state.authenticated && !unauthenticatedActions.has(actionName)) {
      showAuthPrompt("Sign in to use project, data, storage, and recovery actions.", "auth-login", "Sign in");
      return modalForm("Sign in required", "Authenticate with the live API to continue.", "auth-login", `${field("Email", "email", { type: "email", placeholder: "you@example.com" })}${field("Password", "password", { type: "password", placeholder: "Your password" })}`, "Sign in");
    }
    try {
      switch (actionName) {
        case "sidebar-toggle": document.body.classList.toggle("sidebar-collapsed"); return;
        case "global-create": return showCreateLauncher();
        case "connect-app": return showConnectApp();
        case "download-connect": {
          if (!state.lastConnectGuide) return toast("Nothing to download", "Open Connect App first to generate the project guide.", "error");
          const projectName = String(currentProject()?.name || currentProject()?.id || "project").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "project";
          downloadTextFile(`${projectName}-connection.txt`, state.lastConnectGuide);
          toast("Downloaded", "The project connection guide was saved as a text file.");
          return;
        }
        case "new-project": return modalForm("Create a project", "A new isolated project will be created under your signed-in account.", "create-project", field("Project name", "name", { placeholder: "e.g. Customer portal", max: 100, hint: "1–100 characters." }), "Create project");
        case "go-projects": state.view = "projects"; render(); return loadView();
        case "go-models": state.view = "models"; render(); return loadView();
        case "go-members": state.view = "members"; render(); return loadView();
        case "go-storage": state.view = "storage"; render(); return loadView();
        case "go-realtime": state.view = "realtime"; render(); return loadView();
        case "go-backups": state.view = "backups"; render(); return loadView();
        case "open-account": state.view = "account"; render(); return loadView();
        case "select-project": {
          state.projectId = data.project;
          state.model = ""; state.models = []; state.rows = []; state.members = []; state.relationships = [];
          state.keys = []; state.buckets = []; state.objects = []; state.usage = {}; state.backups = [];
          state.lastCreatedApiKeySecret = "";
          state.view = "projects";
          const result = await apiFetch(projectPath());
          if (!state.projects.some(item => item.id === result.project?.id)) state.projects.unshift(result.project);
          render();
          toast("Project selected", "Project-scoped screens will load data from this project.");
          return;
        }
        case "project-details": {
          const targetProjectId = data.project || state.projectId;
          if (!targetProjectId) return toast("Select a project", "Choose a project before opening its details.", "error");
          const result = await apiFetch(`/api/projects/${encodeURIComponent(targetProjectId)}`);
          modalForm("Project details", "Project metadata returned by the authenticated project endpoint.", "noop", `<div class="field full"><label>Project name</label><input value="${escapeHtml(result.project?.name || "Unavailable")}" readonly></div><div class="field full"><label>Project ID</label><input value="${escapeHtml(result.project?.id || targetProjectId)}" readonly></div><div class="field full"><label>Status</label><input value="${escapeHtml(result.project?.status || "unknown")}" readonly></div>`, "Close"); return;
        }
        case "delete-project": if (!project) return toast("Select a project", "Choose a project before requesting deletion.", "error"); return modalForm("Request project deletion", "Access will be frozen and a verified pre-deletion backup created. Enter the exact project name to confirm.", "delete-project", field("Type project name", "confirmation", { placeholder: project.name, hint: "This begins the configured owner recovery period." }), "Request deletion", true);
        case "new-model": if (!project) return toast("Select a project", "Create or select a project before defining a model.", "error"); return modalForm("Create a model", "Define the model name and its fields. The server validates identifiers and applies project authorization.", "create-model", `${field("Model name", "name", { placeholder: "invoices", hint: "Use lowercase letters, numbers, and underscores." })}${field("Columns (JSON)", "columns", { type: "textarea", full: true, value: "[]", hint: "Array of { name, type, nullable }. An id field is managed by the database." })}`, "Create model");
        case "select-model": state.model = data.model; state.view = "models"; render(); return loadView();
        case "toggle-api-snippet": state.showApiSnippet = !state.showApiSnippet; render(); return;
        case "new-row": if (!state.model) return toast("Create or select a model first", "Add a model before inserting records.", "error"); return modalForm(`Add ${state.model} record`, "Submit a JSON object; the API validates fields and database constraints.", "create-row", field("Record JSON", "record", { type: "textarea", full: true, value: "{}", hint: "Enter values for fields in the selected model." }), "Add record");
        case "edit-row": { const row = state.rows.find(item => item.id === data.row) || {}; return modalForm("Edit record", "Update this record through the project-scoped API.", "edit-row", `<input type="hidden" name="id" value="${escapeHtml(data.row)}">${field("Record JSON", "record", { type: "textarea", full: true, value: JSON.stringify(row, null, 2) })}`, "Save changes"); }
        case "delete-row": return modalForm("Delete record?", "This permanently removes this row from the selected model.", "delete-row", `<input type="hidden" name="id" value="${escapeHtml(data.row)}"><div class="callout callout-warn field full"><span>!</span><span>Record ID <span class="mono">${escapeHtml(data.row)}</span></span></div>`, "Delete record", true);
        case "refresh-model-data": return await loadModelData();
        case "new-relationship": if (state.models.length < 2) { toast("Add another model", "Relationships need source and target models. Create the second model first."); return action("new-model"); } return modalForm("Create relationship", "Define a relation between models in this project.", "create-relationship", `${field("Source model", "source_model_id", { options: state.models.map(model => ({ value: model.id, label: model.name })) })}${field("Source field", "source_column", { placeholder: "customer_id" })}${field("Target model", "target_model_id", { options: state.models.map(model => ({ value: model.id, label: model.name })) })}${field("Relation type", "relation_type", { options: ["many_to_one", "one_to_many", "one_to_one", "many_to_many"].map(x => ({ value: x, label: x })) })}${field("On delete", "on_delete", { options: ["restrict", "cascade", "set_null"].map(x => ({ value: x, label: x })) })}`, "Create relationship");
        case "delete-relationship": return modalForm("Remove relationship?", "This removes the model relationship definition.", "delete-relationship", `<input type="hidden" name="id" value="${escapeHtml(data.id)}"><div class="field full"><label>Relationship ID</label><input value="${escapeHtml(data.id)}" readonly></div>`, "Remove", true);
        case "invite-member": return modalForm("Invite a member", "The account email must already be verified. Choose a project role.", "invite-member", `${field("Account email", "email", { type: "email", placeholder: "person@company.com" })}${field("Role", "role", { options: ["admin", "editor", "viewer"].map(x => ({ value: x, label: x })) })}`, "Invite member");
        case "remove-member": return modalForm("Remove project member?", "The user will lose access to this project; active realtime access is rechecked.", "remove-member", `<input type="hidden" name="id" value="${escapeHtml(data.id)}"><div class="field full"><label>User ID</label><input value="${escapeHtml(data.id)}" readonly></div>`, "Remove member", true);
        case "new-bucket": return modalForm("Create storage bucket", "Private access is the default. Public buckets can be read without a signed URL.", "create-bucket", `${field("Bucket name", "name", { placeholder: "documents", hint: "Lowercase letters, numbers, underscores." })}${field("Maximum file size (bytes)", "max_file_bytes", { type: "number", value: "10485760", min: 1, max: 1073741824 })}${field("Allowed MIME types (comma separated)", "allowed_mime_types", { required: false, placeholder: "application/pdf,image/*", hint: "Leave blank to allow any supported type." })}${field("Public read access", "is_public", { options: [{ value: "false", label: "No · private by default" }, { value: "true", label: "Yes · publicly accessible" }] })}`, "Create bucket");
        case "select-bucket": { state.selectedBucket = data.bucket; const result = await apiFetch(projectPath(`/storage/${encodeURIComponent(data.bucket)}?limit=50`)); state.objects = result.objects || []; render(); toast("Bucket selected", `Showing files for ${data.bucket}.`); return; }
        case "delete-bucket": return modalForm("Delete bucket?", "Only empty buckets can be removed.", "delete-bucket", `<input type="hidden" name="bucket" value="${escapeHtml(data.bucket)}"><div class="field full"><label>Bucket</label><input value="${escapeHtml(data.bucket)}" readonly></div>`, "Delete bucket", true);
        case "upload-file": if (!state.buckets.length) return action("new-bucket"); return modalForm("Upload a file", "Choose a file, bucket, and object path. The server checks MIME type, size, authorization, and SHA-256.", "upload-file", `${field("Bucket", "bucket", { value: state.selectedBucket, options: state.buckets.map(item => ({ value: item.name, label: item.name })) })}${field("Object path", "object_key", { placeholder: "reports/summary.pdf" })}${field("Choose file", "file", { type: "file", full: true, accept: "*/*", hint: "The file is sent directly to the local API." })}`, "Upload file");
        case "download-object": return await downloadObject(data.key);
        case "delete-object": return modalForm("Delete stored file?", "The object is removed from project metadata and reclaimed after backup fences allow it.", "delete-object", `<input type="hidden" name="key" value="${escapeHtml(data.key)}"><div class="field full"><label>Object path</label><input value="${escapeHtml(data.key)}" readonly></div>`, "Delete file", true);
        case "signed-url": return modalForm("Create signed download link", "This link is bound to the object, selected project, and user. It expires in 30 seconds to 24 hours.", "signed-url", `${field("Bucket", "bucket", { options: state.buckets.map(item => ({ value: item.name, label: item.name })) })}${field("Object path", "object_key", { placeholder: "reports/summary.pdf", value: data.key || "" })}${field("Expires in seconds", "expires_in_seconds", { type: "number", value: "300", min: 30, max: 86400 })}`, "Create link");
        case "public-file": return modalForm("Open public storage path", "This tests the public object endpoint. It only succeeds for a public bucket and existing object.", "public-file", `${field("Bucket", "bucket", { options: state.buckets.map(item => ({ value: item.name, label: item.name })) })}${field("Object path", "object_key", { placeholder: "images/logo.png" })}`, "Open public file");
        case "refresh-storage": return await loadStorage();
        case "create-backup": if (!project) return toast("Select a project", "Choose a project before creating its backup.", "error"); { const result = await apiFetch(projectPath("/backups"), { method: "POST", json: {} }); state.backups.unshift(result.backup); toast("Backup created", `Backup ${result.backup?.status || "submitted"} and checksum ${result.backup?.archive_sha256 || "pending"}.`); render(); return; }
        case "refresh-backups": return await loadBackups();
        case "download-backup": return await downloadBackup(data.backup);
        case "restore-backup": return modalForm("Restore project backup", "Restores are fenced and status can be checked. Replacement requires a verified pre-restore backup, exact target confirmation, and explicit replacement confirmation.", "restore-backup", `<input type="hidden" name="backup_id" value="${escapeHtml(data.backup)}">${field("Restore mode", "mode", { value: data.restoreMode || "new_project", options: [{ value: "new_project", label: "Create as a new project" }, { value: "into_empty", label: "Restore into an empty project" }, { value: "replace", label: "Replace existing project data" }] })}${field("New project name (new project mode)", "name", { required: false, placeholder: "Recovered project" })}${field("Target project ID", "target_project_id", { required: false, placeholder: "UUID for existing project" })}${field("Confirm target project ID", "confirm_target_project_id", { required: false, placeholder: "Repeat target UUID" })}${field("Confirm project name", "confirm_project_name", { required: false, placeholder: "Exact current target name" })}${checkbox("Confirm replacement of existing data", "replace_existing_data", "true", { disabled: true, hint: "Required only for Replace existing project data." })}${field("Restore archived members", "restore_members", { options: [{ value: "false", label: "No · skip archived memberships" }, { value: "true", label: "Yes · restore eligible members" }] })}`, "Start restore");
        case "import-backup": return modalForm("Import project archive", "Upload a .fbproj archive. Server-side path, metadata, authentication, and checksum validation runs before import.", "import-backup", field("Archive file", "archive", { type: "file", accept: ".fbproj,application/octet-stream", full: true, hint: "Only project archive files are accepted by the API." }), "Import archive");
        case "check-restore": { const result = await apiFetch(`/api/project-restores/${encodeURIComponent(data.restore)}`); modalForm("Restore status", "Current status and verification report returned by the restore API.", "noop", `<div class="field full"><label>Restore status</label><input value="${escapeHtml(result.restore?.status || "unknown")}" readonly></div><div class="field full"><label>Restore ID</label><input value="${escapeHtml(data.restore)}" readonly></div><div class="field full"><label>Report</label><textarea readonly>${escapeHtml(JSON.stringify(result.restore?.report || result.restore?.counts || {}, null, 2))}</textarea></div>`, "Close"); return; }
        case "new-key": return modalForm("Create project API key", "Choose the credential type and least-privilege scopes. The secret is only returned once.", "create-key", `${field("Name", "name", { placeholder: "Reporting integration" })}${field("Credential type", "key_type", { options: [{ value: "public", label: "Public · native schema:read only" }, { value: "service", label: "Service · native project/data/storage access" }] })}${apiKeyScopeField()}${field("Expires at (optional)", "expires_at", { type: "datetime-local", required: false })}`, "Create key");
        case "revoke-key": return modalForm("Revoke this key?", "Any client using this credential will lose access immediately.", "revoke-key", `<input type="hidden" name="id" value="${escapeHtml(data.id)}"><div class="field full"><label>Credential ID</label><input value="${escapeHtml(data.id)}" readonly></div>`, "Revoke key", true);
        case "start-realtime": return startRealtime();
        case "stop-realtime": return stopRealtime();
        case "realtime-status": toast("Realtime access", state.realtime ? "An authenticated EventSource is connected to PostgreSQL change notifications." : "No live EventSource is connected."); return;
        case "auth-login": return modalForm("Sign In", "The server sets an HttpOnly session cookie. Passwords are sent only to this local API origin.", "auth-login", `${field("Email", "email", { type: "email", placeholder: "you@example.com" })}${field("Password", "password", { type: "password", placeholder: "Your password" })}<div class="field full auth-switch">${button("New to SecuraFin-AI? Create Account", "auth-signup", "button button-secondary")}</div>`, "Sign In");
        case "auth-signup": return modalForm("Create Account", "The API creates the account and sends a one-time verification link through configured SMTP.", "auth-signup", `${field("Email", "email", { type: "email", placeholder: "you@example.com" })}${field("Password", "password", { type: "password", placeholder: "At least 12 characters" })}<div class="field full auth-switch">${button("Already have an account? Sign In", "auth-login", "button button-secondary")}</div>`, "Create Account");
        case "auth-session": return authCall("/api/auth/session", "GET", undefined, "Session checked");
        case "auth-profile-load": { const result = await apiFetch("/api/auth/profile"); state.profile = result.profile || null; render(); toast("Profile loaded", "Your profile was returned by the authenticated API."); return; }
        case "auth-refresh": return authCall("/api/auth/refresh", "POST", {}, "Session rotated");
        case "auth-logout": return authCall("/api/auth/logout", "POST", {}, "Signed out");
        case "auth-verify": return modalForm("Verify account", "Submit the verification token from the email. Use POST by default; GET is available for compatibility checks.", "auth-verify", `${field("Verification method", "verify_method", { value: "POST", options: [{ value: "POST", label: "POST · recommended" }, { value: "GET", label: "GET · compatibility" }] })}${field("Verification token", "token", { placeholder: "Paste token" })}`, "Verify account");
        case "auth-recover": return modalForm("Recover password", "If the account exists, recovery instructions are sent through configured SMTP.", "auth-recover", field("Account email", "email", { type: "email", placeholder: "you@example.com" }), "Send recovery email");
        case "auth-password": return modalForm("Set new password", "Use the one-time password recovery token.", "auth-password", `${field("Recovery token", "token", { placeholder: "Paste token" })}${field("New password", "password", { type: "password", placeholder: "At least 12 characters" })}`, "Update password");
        case "auth-profile": return modalForm("Update profile", "Profile reads and updates are protected by your authenticated session.", "auth-profile", field("Display name", "display_name", { required: false, placeholder: state.profile?.display_name || "Your name" }), "Save profile");
        case "health-checks": return runHealthChecks();
        case "isolation-check": { const result = $("#isolationResult"); if (result) result.textContent = ""; return modalForm("Check project access boundary", "Enter a project UUID that should not be accessible to this account. The live API will be queried and should return 403 or 404.", "isolation-check", field("Other project UUID", "project_id", { placeholder: "00000000-0000-4000-8000-000000000000" }), "Check access"); }
        case "close-dialog": dialog.close(); return;
        default: return toast("Action unavailable", `No workspace action is registered for ${actionName || "this control"}.`, "error");
      }
    } catch (error) {
      if (error.status !== undefined) return;
      toast("Action failed", error.message || "The request could not be completed.", "error");
    }
  }

  async function authCall(path, method, json, message) {
    const result = await apiFetch(path, { method, json });
    if (path === "/api/auth/session") {
      state.authenticated = result.authenticated === true;
      state.user = result.user || null;
      if (state.authenticated) clearAuthPrompt();
      else showAuthPrompt("Sign in to load your projects and workspace data.");
    }
    if (path === "/api/auth/profile") state.profile = result.profile || null;
    if (path.includes("refresh")) { state.authenticated = true; state.user = result.user || state.user; clearAuthPrompt(); }
    if (path.includes("logout")) {
      clearAuthenticatedState();
      showAuthPrompt("You have signed out. Sign in to continue.");
    }
    if (path.includes("password")) {
      clearAuthenticatedState();
      showAuthPrompt("Your password was updated. Sign in with the new password.");
    }
    toast(message, result.message || "The API completed the request.");
    dialog.close(); render();
    if (state.authenticated) await loadView();
  }

  async function loadView() {
    if (state.view !== "realtime") stopRealtime(false);
    if (!state.authenticated) { render(); return; }
    if (state.view === "overview" || state.view === "projects") {
      const previousProjectId = state.projectId;
      const result = await apiFetch("/api/projects"); state.projects = result.projects || [];
      if (!state.projects.some(item => item.id === state.projectId)) state.projectId = state.projects[0]?.id || null;
      if (state.projectId !== previousProjectId) {
        state.model = ""; state.models = []; state.rows = []; state.members = []; state.relationships = [];
        state.keys = []; state.buckets = []; state.objects = []; state.usage = {}; state.backups = [];
      }
      if (state.view === "overview" && state.projectId) {
        const [models, usage, backups, buckets, members, keys] = await Promise.all([
          apiFetch(projectPath("/models")),
          apiFetch(projectPath("/storage/usage")),
          apiFetch(projectPath("/backups")),
          apiFetch(projectPath("/storage/buckets")),
          apiFetch(projectPath("/members")),
          apiFetch(projectPath("/api-keys"))
        ]);
        state.models = models.models || [];
        state.usage = usage.usage || {};
        state.backups = backups.backups || [];
        state.buckets = buckets.buckets || [];
        state.members = members.members || [];
        state.keys = keys.keys || [];
      }
    } else if (state.view === "models") {
      if (!state.projectId) { state.models = []; state.rows = []; state.relationships = []; return render(); }
      const result = await apiFetch(projectPath("/models")); state.models = result.models || [];
      if (!state.models.some(item => item.name === state.model)) state.model = state.models[0]?.name || "";
      if (state.model) await loadModelData(false); else state.rows = [];
      const relations = await apiFetch(projectPath("/relationships")); state.relationships = relations.relationships || [];
    } else if (state.view === "members") {
      if (!state.projectId) { state.members = []; return render(); } const result = await apiFetch(projectPath("/members")); state.members = result.members || [];
    } else if (state.view === "storage") await loadStorage(false);
    else if (state.view === "backups") await loadBackups(false);
    else if (state.view === "keys") {
      if (!state.projectId) { state.keys = []; return render(); } const result = await apiFetch(projectPath("/api-keys")); state.keys = result.keys || [];
    } else if (state.view === "realtime") {
      if (!state.projectId) { state.models = []; state.model = ""; state.events = []; return render(); }
      const result = await apiFetch(projectPath("/models")); state.models = result.models || [];
      if (!state.models.some(item => item.name === state.model)) state.model = state.models[0]?.name || "";
      if (state.model) await loadModelData(false); else state.rows = [];
    }
    render();
  }

  async function loadModelData(shouldRender = true) {
    if (!state.projectId || !state.model) return;
    const result = await apiFetch(projectPath(`/data/${encodeURIComponent(state.model)}?limit=50`));
    state.rows = result.data || [];
    if (shouldRender) render();
  }

  async function loadStorage(shouldRender = true) {
    if (!state.projectId) { state.buckets = []; state.objects = []; state.usage = {}; if (shouldRender) render(); return; }
    const result = await apiFetch(projectPath("/storage/buckets")); state.buckets = result.buckets || [];
    const usage = await apiFetch(projectPath("/storage/usage")); state.usage = usage.usage || {};
    if (state.buckets.length) {
      const bucket = state.buckets.some(item => item.name === state.selectedBucket) ? state.selectedBucket : state.buckets[0].name;
      state.selectedBucket = bucket;
      const objects = await apiFetch(projectPath(`/storage/${encodeURIComponent(bucket)}?limit=50`)); state.objects = objects.objects || [];
    } else state.objects = [];
    if (shouldRender) render();
  }

  async function loadBackups(shouldRender = true) {
    const deletedResult = await apiFetch("/api/project-backups/deleted");
    state.deletedBackups = deletedResult.backups || [];
    if (state.projectId) {
      const backupResult = await apiFetch(projectPath("/backups"));
      state.backups = backupResult.backups || [];
    } else state.backups = [];
    if (shouldRender) render();
  }

  async function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a"); anchor.href = url; anchor.download = filename; anchor.rel = "noopener"; document.body.append(anchor); anchor.click(); anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function downloadBackup(backupId) {
    const blob = await apiFetch(projectPath(`/backups/${encodeURIComponent(backupId)}/download`), { download: true });
    await downloadBlob(blob, `feltus-project-${backupId}.fbproj`); toast("Backup downloaded", "The project archive was saved by your browser.");
  }

  async function downloadObject(key) {
    const blob = await apiFetch(projectPath(`/storage/${encodeURIComponent(state.selectedBucket || state.buckets[0]?.name || "")}/${encodeURIComponent(key).replace(/%2F/gi, "/")}`), { download: true });
    await downloadBlob(blob, key.split("/").at(-1) || "download"); toast("Download started", "The project file was retrieved from private storage.");
  }

  async function startRealtime() {
    if (!state.projectId) return toast("Select a project", "Choose a project before connecting realtime.", "error");
    if (!state.model) return toast("Select a model", "Choose or create a model before connecting its PostgreSQL change stream.", "error");
    stopRealtime(false); state.events.unshift({ type: "connecting", at: new Date().toISOString(), data: { project: state.projectId } });
    setLoading(1);
    let connecting = true;
    const finishConnect = () => { if (connecting) { connecting = false; setLoading(-1); } };
    const source = new EventSource(`${projectPath(`/realtime?model=${encodeURIComponent(state.model)}`)}`, { withCredentials: true });
    state.realtime = source;
    source.onopen = finishConnect;
    for (const type of ["ready", "postgres_changes", "revoked", "error"]) source.addEventListener(type, event => {
      if (type === "ready" || type === "error" || type === "revoked") finishConnect();
      let data = {}; try { data = JSON.parse(event.data); } catch { data = { text: event.data }; }
      state.events.unshift({ type, at: new Date().toISOString(), data }); state.events = state.events.slice(0, 20);
      if (type === "postgres_changes") {
        loadModelData(false).then(() => { if (state.view === "models" || state.view === "realtime") render(); }).catch(() => {});
      }
      if (type === "revoked") { stopRealtime(false); toast("Realtime access revoked", "Project access changed; the server ended this stream.", "error"); }
      if (type === "error") toast("Realtime stream error", "The PostgreSQL changefeed reported an error.", "error");
      if (state.view === "realtime") render();
    });
    source.onerror = () => { finishConnect(); if (state.view === "realtime") toast("Realtime connection issue", "The live EventSource cannot connect or lost its connection. It will retry while this page remains open.", "error"); };
    render();
  }

  function stopRealtime(shouldRender = true) {
    if (state.realtime && typeof state.realtime.close === "function") state.realtime.close();
    state.realtime = null;
    if (shouldRender && state.view === "realtime") render();
  }

  async function runHealthChecks() {
    const checks = [["HTTP liveness", "/health/live"], ["Database and storage readiness", "/health"], ["Auth and database health", "/api/auth/health"]];
    const results = [];
    for (const [label, path] of checks) {
      try {
        const result = await apiFetch(path, { quiet: true });
        if (path === "/health") state.health = result;
        results.push(`<div class="metric-line"><span>${escapeHtml(label)}</span><strong>${escapeHtml([result.status, result.database, result.storage].filter(Boolean).join(" · ") || "ok")}</strong></div>`);
      } catch (error) {
        if (path === "/health") state.health = error.payload || null;
        const health = error.payload || {};
        results.push(`<div class="metric-line"><span>${escapeHtml(label)}</span><strong>${escapeHtml([error.status ? `HTTP ${error.status}` : "unavailable", health.database, health.storage].filter(Boolean).join(" · "))}</strong></div>`);
      }
    }
    const target = $("#healthResults"); if (target) target.innerHTML = results.join("");
    const ready = state.health?.status === "ready";
    setHealthIndicator(ready ? "ready" : "failed", ready ? "Database + storage ready" : "Service needs attention");
    toast("Live health checks finished", "Results came from the live HTTP, PostgreSQL, and auth health endpoints.");
  }

  async function bootstrapSession() {
    try {
      const session = await apiFetch("/api/auth/session", { quiet: true, skipAuthRefresh: true });
      state.authenticated = session.authenticated === true;
      state.user = session.user || null;
      if (state.authenticated) {
        clearAuthPrompt();
        const profile = await apiFetch("/api/auth/profile", { quiet: true });
        state.profile = profile.profile || null;
        await loadView();
      } else {
        showAuthPrompt("Sign in or create an account to load live projects and workspace data.", "auth-login", "Sign in");
        render();
      }
    } catch {
      showAuthPrompt("The live API is not ready. Check PostgreSQL, storage, and service health, then sign in.", "health-checks", "Check service health");
      render();
    }
  }

  async function submitAction(form) {
    const actionName = form.dataset.formAction;
    if (form.dataset.submitting === "true") return;
    if (!state.authenticated && !["auth-login", "auth-signup", "auth-verify", "auth-recover", "auth-password"].includes(actionName)) {
      dialog.close();
      showAuthPrompt("Sign in to use project, data, storage, and recovery actions.", "auth-login", "Sign in");
      return modalForm("Sign in required", "Authenticate with the live API to continue.", "auth-login", `${field("Email", "email", { type: "email", placeholder: "you@example.com" })}${field("Password", "password", { type: "password", placeholder: "Your password" })}`, "Sign in");
    }
    form.dataset.submitting = "true";
    const submitButton = form.querySelector('button[type="submit"]');
    const submitLabel = submitButton?.textContent || "";
    if (submitButton) {
      submitButton.disabled = true;
      submitButton.setAttribute("aria-busy", "true");
      submitButton.textContent = "Working…";
    }
    const data = new FormData(form);
    const value = name => data.get(name);
    const json = async () => { try { return JSON.parse(value("record")); } catch { throw new Error("Enter valid JSON."); } };
    try {
      switch (actionName) {
        case "noop": dialog.close(); return;
        case "create-project": { const result = await apiFetch("/api/projects", { method: "POST", json: { name: String(value("name")).trim() } }); if (result.project) { state.projectId = result.project.id; state.model = ""; state.models = []; state.rows = []; state.members = []; state.relationships = []; state.keys = []; state.buckets = []; state.objects = []; state.usage = {}; state.backups = []; state.lastCreatedApiKeySecret = ""; } state.view = "projects"; dialog.close(); await loadView(); toast("Project created", `${result.project?.name || value("name")} is ready.`); return; }
        case "delete-project": { const deletingProjectId = state.projectId; const result = await apiFetch(projectPath(), { method: "DELETE", json: { confirmation: value("confirmation") } }); dialog.close(); toast("Deletion requested", `Project frozen with recovery backup ${result.backup?.id || "created"}.`); state.projects = state.projects.filter(item => item.id !== deletingProjectId); state.projectId = state.projects[0]?.id || null; state.model = ""; state.models = []; state.rows = []; state.members = []; state.relationships = []; state.keys = []; state.buckets = []; state.objects = []; state.usage = {}; state.backups = []; state.view = "backups"; await loadBackups(); return; }
        case "create-model": { let columns; try { columns = JSON.parse(value("columns")); } catch { throw new Error("Columns must be valid JSON."); } if (!Array.isArray(columns) || columns.length === 0) throw new Error("Add at least one model column before creating this model."); const result = await apiFetch(projectPath("/models"), { method: "POST", json: { name: value("name"), columns } }); if (result.model) state.models.push(result.model); state.model = result.model?.name || result.model?.model_name || value("name"); dialog.close(); await loadView(); toast("Model created", `${state.model} is available.`); return; }
        case "create-row": { const record = await json(); await apiFetch(projectPath(`/data/${encodeURIComponent(state.model)}`), { method: "POST", json: record }); dialog.close(); toast("Record added", `A row was inserted into ${state.model}.`); await loadModelData(); return; }
        case "edit-row": { const record = await json(); const id = value("id"); delete record.id; await apiFetch(`${projectPath(`/data/${encodeURIComponent(state.model)}`)}?id=${encodeURIComponent(id)}`, { method: "PATCH", json: record }); dialog.close(); toast("Record updated", "The row was updated."); await loadModelData(); return; }
        case "delete-row": await apiFetch(`${projectPath(`/data/${encodeURIComponent(state.model)}`)}?id=${encodeURIComponent(value("id"))}`, { method: "DELETE" }); dialog.close(); toast("Record deleted", "The row was removed."); await loadModelData(); return;
        case "create-relationship": { const result = await apiFetch(projectPath("/relationships"), { method: "POST", json: { source_model_id: value("source_model_id"), source_column: value("source_column"), target_model_id: value("target_model_id"), relation_type: value("relation_type"), on_delete: value("on_delete") } }); if (result.relationship) state.relationships.push(result.relationship); dialog.close(); await loadView(); toast("Relationship created", "The project schema relationship is saved."); return; }
        case "delete-relationship": await apiFetch(projectPath(`/relationships/${encodeURIComponent(value("id"))}`), { method: "DELETE" }); dialog.close(); toast("Relationship removed", "The model relationship was deleted."); await loadView(); return;
        case "invite-member": { const result = await apiFetch(projectPath("/members"), { method: "POST", json: { email: value("email"), role: value("role") } }); if (result.member) state.members.push(result.member); dialog.close(); render(); toast("Member invited", "Membership was added by the server."); return; }
        case "remove-member": await apiFetch(projectPath(`/members/${encodeURIComponent(value("id"))}`), { method: "DELETE" }); dialog.close(); state.members = state.members.filter(member => member.user_id !== value("id")); render(); toast("Member removed", "Project access was revoked."); return;
        case "create-bucket": { const mimeTypes = String(value("allowed_mime_types") || "").split(",").map(item => item.trim()).filter(Boolean); const result = await apiFetch(projectPath("/storage/buckets"), { method: "POST", json: { name: value("name"), max_file_bytes: Number(value("max_file_bytes")), allowed_mime_types: mimeTypes, is_public: value("is_public") === "true" } }); if (result.bucket) state.buckets.push(result.bucket); state.selectedBucket = value("name"); dialog.close(); await loadStorage(); toast("Bucket created", `${value("name")} is ready.`); return; }
        case "delete-bucket": await apiFetch(projectPath(`/storage/buckets/${encodeURIComponent(value("bucket"))}`), { method: "DELETE" }); dialog.close(); toast("Bucket deleted", "The empty bucket was removed."); await loadStorage(); return;
        case "upload-file": { const file = data.get("file"); if (!(file instanceof File) || !file.size) throw new Error("Choose a file to upload."); const bucket = value("bucket"); const key = String(value("object_key") || "").split("/").map(encodeURIComponent).join("/"); await apiFetch(projectPath(`/storage/${encodeURIComponent(bucket)}/${key}`), { method: "PUT", raw: file, headers: { "Content-Type": file.type || "application/octet-stream" } }); dialog.close(); toast("File uploaded", `${value("object_key")} passed to the storage API.`); await loadStorage(); return; }
        case "delete-object": { const key = String(value("key")).split("/").map(encodeURIComponent).join("/"); await apiFetch(projectPath(`/storage/${encodeURIComponent(state.selectedBucket || state.buckets[0]?.name)}/${key}`), { method: "DELETE" }); dialog.close(); toast("File deleted", "The file is queued for safe storage cleanup."); await loadStorage(); return; }
        case "signed-url": { const result = await apiFetch(projectPath("/storage/signed-url"), { method: "POST", json: { bucket: value("bucket"), object_key: value("object_key"), expires_in_seconds: Number(value("expires_in_seconds")) } }); dialog.close(); modalForm("Signed download link", "This time-limited link is validated by the storage API when opened.", "noop", `<div class="field full"><label>Download URL</label><textarea readonly>${escapeHtml(result.signed_url || "")}</textarea></div><div class="field full"><label>Expires</label><input readonly value="${escapeHtml(result.expires_at || "")}"></div><div class="split-actions"><a class="button button-primary" href="${escapeHtml(result.signed_url || "#")}" target="_blank" rel="noopener noreferrer">Open signed download</a><button type="button" class="button button-secondary" data-action="copy-signed" data-value="${escapeHtml(result.signed_url || "")}">Copy link</button></div>`, "Close"); return; }
        case "public-file": { const path = `/api/storage/public/${encodeURIComponent(state.projectId)}/${encodeURIComponent(value("bucket"))}/${String(value("object_key")).split("/").map(encodeURIComponent).join("/")}`; dialog.close(); window.open(path, "_blank", "noopener,noreferrer"); toast("Public path opened", "The API will return the file only if its bucket is public."); return; }
        case "restore-backup": { const backupId = value("backup_id"); const mode = value("mode"); const replacing = mode === "replace"; if (replacing && data.get("replace_existing_data") !== "true") throw new Error("Check the explicit replacement confirmation before continuing."); if (replacing && !window.confirm("This will replace the selected project data after the server creates a verified pre-restore backup. Continue?")) return; const result = await apiFetch(`/api/project-backups/${encodeURIComponent(backupId)}/restore`, { method: "POST", json: { mode, name: value("name") || undefined, target_project_id: value("target_project_id") || undefined, confirm_target_project_id: value("confirm_target_project_id") || undefined, confirm_project_name: value("confirm_project_name") || undefined, replace_existing_data: replacing ? true : false, restore_members: value("restore_members") === "true" } }); if (result.restore) { state.restores.unshift({ ...result.restore, created_at: new Date().toISOString() }); state.lastCreatedApiKeySecret = ""; if (result.restore.status === "completed" && result.restore.project_id) { state.projectId = result.restore.project_id; state.model = ""; state.models = []; state.rows = []; state.members = []; state.relationships = []; state.keys = []; state.buckets = []; state.objects = []; state.usage = {}; state.backups = []; state.view = "projects"; } } dialog.close(); await loadView(); toast("Restore complete", `Project ${result.restore?.project_id || "restore job"} completed with status ${result.restore?.status || "unknown"}.`); return; }
        case "import-backup": { const file = data.get("archive"); if (!(file instanceof File) || !file.size) throw new Error("Choose a .fbproj archive."); const result = await apiFetch("/api/project-backups/import", { method: "POST", raw: file, headers: { "Content-Type": "application/vnd.feltus-base.project-backup" } }); if (result.backup) state.backups.unshift(result.backup); dialog.close(); render(); toast("Archive imported", `Archive status: ${result.backup?.status || "verified"}.`); return; }
        case "create-key": { const keyType = value("key_type"); const scopes = [...new Set(data.getAll("scopes").map(item => String(item).trim()).filter(Boolean))]; if (keyType === "public" && (scopes.length !== 1 || scopes[0] !== PUBLIC_API_KEY_SCOPE)) throw new Error("Public credentials must use exactly the native schema:read scope."); if (keyType === "service" && !scopes.length) throw new Error("Choose at least one native service scope."); const result = await apiFetch(projectPath("/api-keys"), { method: "POST", json: { name: value("name"), key_type: keyType, scopes, expires_at: value("expires_at") ? new Date(value("expires_at")).toISOString() : null } }); if (result.key) state.keys.push(result.key); state.lastCreatedApiKeySecret = result.secret || ""; dialog.close(); modalForm("API key created · shown once", "Copy this secret now. The server cannot retrieve it after closing this screen.", "noop", `<div class="field full"><label>Credential secret</label><textarea id="createdSecret" readonly>${escapeHtml(result.secret || "")}</textarea></div><button type="button" class="button button-secondary" data-action="copy-secret">Copy secret</button><div class="callout callout-warn field full"><span>!</span><span>Never expose a service credential in client-side code.</span></div>`, "Close"); return; }
        case "revoke-key": await apiFetch(projectPath(`/api-keys/${encodeURIComponent(value("id"))}`), { method: "DELETE" }); state.keys = state.keys.filter(key => (key.id || key.key_id) !== value("id")); dialog.close(); render(); toast("Key revoked", "The credential is no longer valid."); return;
        case "auth-login": {
          const result = await apiFetch("/api/auth/login", { method: "POST", json: { email: value("email"), password: value("password") } });
          state.authenticated = true; state.user = result.user || null; state.profile = null;
          clearAuthPrompt(); dialog.close(); render(); toast("Signed in", "The API established an HttpOnly session cookie.");
          try { const profile = await apiFetch("/api/auth/profile"); state.profile = profile.profile || null; } catch { /* The next explicit profile load will show the API error. */ }
          await loadView(); return;
        }
        case "auth-signup": {
          const email = String(value("email") || "").trim();
          const result = await apiFetch("/api/auth/signup", { method: "POST", json: { email, password: value("password") } });
          state.pendingVerificationEmail = email; dialog.close();
          showAuthPrompt(`Account request accepted for ${email}. Check the configured mailbox for its verification link, then verify the account before signing in.`, "auth-verify", "Enter verification token");
          toast("Verify your email", result.verification_required ? "The live API sent a one-time verification link through SMTP." : "The account request was accepted.");
          return;
        }
        case "auth-verify": {
          const token = String(value("token") || ""); const method = value("verify_method");
          const path = method === "GET" ? `/api/auth/verify?token=${encodeURIComponent(token)}` : "/api/auth/verify";
          const result = await apiFetch(path, { method, json: method === "POST" ? { token } : undefined });
          state.pendingVerificationEmail = null; dialog.close();
          showAuthPrompt("Email verified. Sign in to open your workspace.", "auth-login", "Sign in");
          toast("Email verified", `Verified ${result.user?.email || "account"}. Sign in to continue.`); return;
        }
        case "auth-recover": { const result = await apiFetch("/api/auth/recover", { method: "POST", json: { email: value("email") } }); dialog.close(); toast("Recovery request accepted", result.message || "If the account exists, instructions will be sent."); return; }
        case "auth-password": { const result = await apiFetch("/api/auth/password", { method: "POST", json: { token: value("token"), password: value("password") } }); dialog.close(); toast("Password updated", result.message || "Your password was changed."); return; }
        case "auth-profile": { const payload = {}; if (value("display_name")) payload.display_name = value("display_name"); const result = await apiFetch("/api/auth/profile", { method: "PATCH", json: payload }); state.profile = result.profile || state.profile; dialog.close(); render(); toast("Profile updated", "Your profile settings were saved."); return; }
        case "isolation-check": {
          const targetId = String(value("project_id") || "").trim();
          if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(targetId)) throw new Error("Enter a valid project UUID.");
          if (targetId === state.projectId) throw new Error("Choose a project ID other than the selected project.");
          try {
            await apiFetch(`/api/projects/${encodeURIComponent(targetId)}`, { quiet: true });
            $("#isolationResult").textContent = "The live API returned HTTP 200. This account can access that project; use an unrelated project ID to check a denial.";
            toast("Project is accessible", "The entered project is visible to this account.", "error");
          } catch (error) {
            if (error.status !== 403 && error.status !== 404) throw error;
            $("#isolationResult").textContent = `Live project access denied: HTTP ${error.status}.`;
            toast("Project boundary enforced", `The live API denied access with HTTP ${error.status}.`);
          }
          dialog.close(); return;
        }
        default: throw new Error("This dialog action is not available.");
      }
    } catch (error) {
      if (error.status === undefined) toast("Could not complete action", error.message || "Check the values and try again.", "error");
    } finally {
      if (form.dataset.submitting === "true") {
        delete form.dataset.submitting;
        if (submitButton?.isConnected) {
          submitButton.disabled = false;
          submitButton.removeAttribute("aria-busy");
          submitButton.textContent = submitLabel;
        }
      }
    }
  }

  document.addEventListener("click", event => {
    const copyButton = event.target.closest("[data-action='copy-secret'], [data-action='copy-signed'], [data-action='copy-connect']");
    if (copyButton) {
      const text = copyButton.dataset.value || $("#createdSecret")?.value || "";
      if (!text) return toast("Nothing to copy", "The requested value is empty.", "error");
      if (!navigator.clipboard?.writeText) return toast("Clipboard unavailable", "Select and copy the value manually.", "error");
      navigator.clipboard.writeText(text).then(() => toast("Copied", "Copied to clipboard.")).catch(() => toast("Clipboard unavailable", "Select and copy the value manually.", "error")); return;
    }
    const viewButton = event.target.closest("[data-view]");
    if (viewButton) {
      state.view = viewButton.dataset.view;
      if (state.view !== "realtime") stopRealtime(false);
      render(); loadView().catch(() => {}); return;
    }
    const actionButton = event.target.closest("[data-action]");
    if (actionButton) action(actionButton.dataset.action, actionButton);
  });

  document.addEventListener("change", event => {
    if (event.target.matches("#headerProjectSwitcher") && event.target.value) {
      action("select-project", { dataset: { project: event.target.value } });
    }
    if (event.target.matches("#f-mode")) {
      const replacement = event.target.value === "replace";
      const confirm = $("input[name='replace_existing_data']", dialogBody);
      if (confirm) { confirm.disabled = !replacement; confirm.required = replacement; if (!replacement) confirm.checked = false; }
    }
    if (event.target.matches("#f-key_type")) {
      const isPublic = event.target.value === "public";
      const scopeInputs = $$('input[name="scopes"]', dialogBody);
      scopeInputs.forEach(input => {
        input.disabled = isPublic && input.value !== PUBLIC_API_KEY_SCOPE;
        if (isPublic) input.checked = input.value === PUBLIC_API_KEY_SCOPE;
      });
      if (!isPublic && !scopeInputs.some(input => input.checked)) {
        const wildcard = scopeInputs.find(input => input.value === "*");
        if (wildcard) wildcard.checked = true;
      }
    }
    if (event.target.matches('input[name="scopes"]')) {
      const scopeInputs = $$('input[name="scopes"]', dialogBody);
      const wildcard = scopeInputs.find(input => input.value === "*");
      if (wildcard && event.target.value === "*" && wildcard.checked) scopeInputs.forEach(input => { if (input !== wildcard) input.checked = false; });
      if (wildcard && event.target.value !== "*" && event.target.checked) wildcard.checked = false;
    }
  });

  document.addEventListener("submit", event => {
    const form = event.target;
    if (form instanceof HTMLFormElement && form.getAttribute("id") === "actionForm") {
      event.preventDefault();
      submitAction(form);
    }
  });

  $("#actionDialog").addEventListener("click", event => { if (event.target === dialog) dialog.close(); });

  render();
  setHealthIndicator("checking", "Checking live services");
  runHealthChecks().catch(() => setHealthIndicator("failed", "Service needs attention"));
  bootstrapSession().catch(() => {});
})();
