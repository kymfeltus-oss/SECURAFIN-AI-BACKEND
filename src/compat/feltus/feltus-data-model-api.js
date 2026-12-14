const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MODEL_NAME_PATTERN = /^[a-z][a-z0-9_]{0,39}$/;
const RESERVED_COLUMN_NAMES = new Set(["id", "owner_id", "created_at"]);
const ALLOWED_COLUMN_TYPES = new Set([
  "text",
  "integer",
  "bigint",
  "numeric",
  "boolean",
  "date",
  "timestamptz",
  "uuid",
  "jsonb"
]);
const SQL_FORBIDDEN_WORDS = new Set([
  "alter", "analyze", "begin", "call", "comment", "commit", "copy", "create",
  "deallocate", "discard", "do", "drop", "execute", "grant", "listen", "lock",
  "merge", "notify", "prepare", "refresh", "release", "reset", "revoke",
  "rollback", "savepoint", "tablesample", "transaction", "truncate", "using",
  "vacuum", "with"
]);
const SQL_SAFE_FUNCTIONS = new Set([
  "abs", "avg", "coalesce", "count", "date_trunc", "exists", "greatest",
  "in", "least", "length", "lower", "max", "min", "nullif", "round",
  "sum", "upper", "values"
]);

function validateAppSql(sql, registeredTables) {
  const tokens = [];
  for (let index = 0; index < sql.length;) {
    const character = sql[index];
    const next = sql[index + 1];
    if (/\s/.test(character)) {
      index++;
      continue;
    }
    if (character === "-" && next === "-" || character === "/" && next === "*" ||
        character === "*" && next === "/") return "SQL comments are not supported.";
    if (character === "'" ) {
      index++;
      let closed = false;
      while (index < sql.length) {
        if (sql[index] === "\\") return "Backslash escapes are not supported in SQL literals.";
        if (sql[index] === "'") {
          if (sql[index + 1] === "'") {
            index += 2;
            continue;
          }
          index++;
          closed = true;
          break;
        }
        index++;
      }
      if (!closed) return "SQL contains an unterminated string literal.";
      tokens.push({ type: "literal", value: "" });
      continue;
    }
    if (character === '"' || character === "$" || character === "\\" || character === ";") {
      return "Quoted identifiers, escapes, and multiple SQL statements are not supported.";
    }
    if (/[a-z_]/i.test(character)) {
      const start = index++;
      while (index < sql.length && /[a-z0-9_$]/i.test(sql[index])) index++;
      tokens.push({ type: "word", value: sql.slice(start, index).toLowerCase() });
      continue;
    }
    tokens.push({ type: "symbol", value: character });
    index++;
  }
  const firstWord = tokens.find(token => token.type === "word")?.value;
  if (!["select", "insert", "update", "delete"].includes(firstWord)) {
    return "Only SELECT, INSERT, UPDATE, and DELETE statements are allowed.";
  }
  if (tokens.some(token => token.type === "word" && SQL_FORBIDDEN_WORDS.has(token.value))) {
    return "SQL contains a disallowed command or clause.";
  }
  if (firstWord === "select" && tokens.some(token => token.type === "word" && token.value === "into")) {
    return "SELECT INTO is not allowed.";
  }
  if (["insert", "update", "delete"].includes(firstWord) &&
      !tokens.some(token => token.type === "word" && token.value === "returning")) {
    return "INSERT, UPDATE, and DELETE statements must include RETURNING.";
  }
  let relationCount = 0;
  const relationClauses = new Set(["from", "join", "into", "update"]);
  const safeFunctions = new Set([...SQL_SAFE_FUNCTIONS, ...registeredTables]);
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token.type !== "word") continue;
    if (index + 1 < tokens.length && tokens[index + 1].value === "(" &&
        !safeFunctions.has(token.value) && token.value !== "select") {
      return "SQL function calls are restricted to safe built-ins.";
    }
    if (token.value === "regclass" || token.value === "regtype" || token.value === "regnamespace" ||
        token.value === "regproc" || token.value === "regprocedure" || token.value === "regoper" ||
        token.value === "regoperator" || token.value === "regconfig" || token.value === "regdictionary") {
      if (tokens[index - 1]?.value === "::") return "Catalog-reference casts are not allowed.";
    }
    if (!relationClauses.has(token.value)) continue;
    let tableIndex = index + 1;
    if (tokens[tableIndex]?.type !== "word") return "Subqueries and non-table relation expressions are not supported in FROM/JOIN clauses.";
    if (tokens[tableIndex].value === "public" && tokens[tableIndex + 1]?.value === ".") tableIndex += 2;
    const tableName = tokens[tableIndex]?.type === "word" ? tokens[tableIndex].value : "";
    if (!registeredTables.has(tableName) || !/^fm_[0-9a-f]{8}_[a-z][a-z0-9_]{0,39}$/.test(tableName)) {
      return "SQL may reference only this app’s registered data tables.";
    }
    relationCount++;
    if (["from", "join"].includes(token.value)) {
      let afterTable = tableIndex + 1;
      if (tokens[afterTable]?.value === "as" && tokens[afterTable + 1]?.type === "word") afterTable += 2;
      else if (tokens[afterTable]?.type === "word" &&
          !new Set(["where", "join", "inner", "left", "right", "full", "cross", "on", "group", "order", "limit", "offset", "having", "returning"]).has(tokens[afterTable].value)) afterTable++;
      if (tokens[afterTable]?.value === ",") return "Use JOIN instead of comma-separated table references.";
    }
  }
  if (!relationCount) return "SQL must reference at least one registered app table.";
  return null;
}

function normalizeColumnType(value) {
  if (typeof value !== "string") return value;
  return value.trim().toLowerCase();
}

function normalizeColumns(columns) {
  if (!Array.isArray(columns)) return columns;
  return columns.map(column => column && typeof column === "object"
    ? { ...column, type: normalizeColumnType(column.type) }
    : column
  );
}

function validateColumns(columns) {
  if (!Array.isArray(columns) || columns.length > 50) {
    return "Columns must be an array with no more than 50 entries.";
  }

  const seen = new Set();
  for (const column of columns) {
    if (
      !column ||
      typeof column.name !== "string" ||
      !MODEL_NAME_PATTERN.test(column.name) ||
      !ALLOWED_COLUMN_TYPES.has(column.type) ||
      (column.nullable !== undefined && typeof column.nullable !== "boolean") ||
      RESERVED_COLUMN_NAMES.has(column.name)
    ) {
      return "Invalid column definition.";
    }
    if (seen.has(column.name)) return `The field name “${column.name}” is repeated.`;
    seen.add(column.name);
  }
  return null;
}

export async function handleDataModelApiRoute({ req, url, res, send, readBody, modelRequest, modelColumnsRequest, stateRequest, rpcRequest, authorizeModelRows, tableRequest, publishChange = null }) {
  const sqlMatch = /^\/api\/apps\/([0-9a-f-]{36})\/sql$/i.exec(url.pathname);
  if (sqlMatch) {
    const appId = sqlMatch[1];
    if (String(req.method || "GET").toUpperCase() !== "POST") {
      res.setHeader("Allow", "POST");
      send(res, 405, { error: "Method not allowed." });
      return true;
    }
    if (!UUID_PATTERN.test(appId) || typeof authorizeModelRows !== "function" || typeof rpcRequest !== "function") {
      send(res, 400, { error: "Valid application ID required." });
      return true;
    }
    const app = await authorizeModelRows(appId);
    if (!app || app.owner_id !== app.actor_id) {
      send(res, 404, { error: "Application not found or access denied." });
      return true;
    }
    const body = await readBody(req, 16384);
    if (typeof body?.sql !== "string" || !body.sql.trim() || Buffer.byteLength(body.sql, "utf8") > 12000) {
      send(res, 400, { error: "Provide a SQL statement no larger than 12 KB." });
      return true;
    }
    const modelResult = await modelRequest(appId);
    if (modelResult.status < 200 || modelResult.status >= 300) {
      send(res, 502, { error: "Application tables could not be loaded for SQL validation." });
      return true;
    }
    const modelRows = Array.isArray(modelResult?.data)
      ? modelResult.data
      : Array.isArray(modelResult?.data?.models) ? modelResult.data.models : [];
    const registeredTables = new Set(modelRows
      .filter(model => model.app_id === appId && model.owner_id === app.owner_id &&
        model.rls_enabled === true && /^fm_[0-9a-f]{8}_[a-z][a-z0-9_]{0,39}$/.test(model.physical_table_name || ""))
      .map(model => model.physical_table_name));
    const invalidSql = validateAppSql(body.sql, registeredTables);
    if (invalidSql) {
      send(res, 400, { error: invalidSql });
      return true;
    }
    const result = await rpcRequest("feltus_execute_app_sql", {
      p_app_id: appId,
      p_sql: body.sql
    });
    const sqlResult = result?.data;
    if (result.status >= 200 && result.status < 300 &&
        typeof publishChange === "function" &&
        ["INSERT", "UPDATE", "DELETE"].includes(sqlResult?.operation) &&
        Array.isArray(sqlResult?.rows)) {
      const model = modelRows.find(item =>
        item.physical_table_name === sqlResult.physical_table_name &&
        item.app_id === appId &&
        item.owner_id === app.owner_id
      );
      if (model) {
        for (const row of sqlResult.rows) {
          publishChange({
            app_id: appId,
            model_id: model.id,
            table: model.logical_name,
            physical_table_name: model.physical_table_name,
            event: sqlResult.operation,
            old: sqlResult.operation === "INSERT" ? null : sqlResult.operation === "DELETE" ? row : null,
            new: sqlResult.operation === "DELETE" ? null : row
          });
        }
      }
    }
    send(res, result.status, result.data);
    return true;
  }

  const rowsMatch = /^\/api\/models\/([0-9a-f-]{36})\/rows$/i.exec(url.pathname);
  if (rowsMatch) {
    const modelId = rowsMatch[1];
    const method = String(req.method || "GET").toUpperCase();
    if (!["GET", "POST", "PATCH", "DELETE"].includes(method)) {
      res.setHeader("Allow", "GET, POST, PATCH, DELETE");
      send(res, 405, { error: "Method not allowed." });
      return true;
    }
    const body = method === "GET" ? {} : await readBody(req, 65536);
    const appId = String(url.searchParams.get("app_id") || body.app_id || "");
    if (!UUID_PATTERN.test(appId) || typeof authorizeModelRows !== "function" || typeof tableRequest !== "function") {
      send(res, 400, { error: "Valid application ID required." });
      return true;
    }
    const app = await authorizeModelRows(appId);
    if (!app || app.owner_id !== app.actor_id) {
      send(res, 404, { error: "Application not found or access denied." });
      return true;
    }
    const modelsResult = await modelRequest(appId);
    const modelRows = Array.isArray(modelsResult?.data)
      ? modelsResult.data
      : Array.isArray(modelsResult?.data?.models) ? modelsResult.data.models : [];
    const model = modelRows.find(item => item.id === modelId && item.app_id === appId);
    if (!model || !/^fm_[0-9a-f]{8}_[a-z][a-z0-9_]{0,39}$/.test(model.physical_table_name || "")) {
      send(res, 404, { error: "Data model not found." });
      return true;
    }
    const columnResult = await modelColumnsRequest(modelId);
    const columns = Array.isArray(columnResult?.data) ? columnResult.data.map(item => item.column_name) : [];
    const allowed = new Set(["id", "owner_id", "created_at", "__feltus_app_id", ...columns]);
    const query = new URLSearchParams();
    let hasFilter = false;
    for (const [key, value] of url.searchParams) {
      if (key === "app_id") continue;
      if (key === "select") {
        const selected = value.split(",").map(item => item.trim());
        if (selected.some(item => item !== "*" && !allowed.has(item))) {
          send(res, 400, { error: "Column selection includes a field outside this model." });
          return true;
        }
        query.set(key, selected.join(","));
      } else if (key === "order") {
        const orders = value.split(",").map(item => {
          const [name, direction = "asc"] = item.trim().split(".");
          return allowed.has(name) && ["asc", "desc"].includes(direction.toLowerCase()) ? `${name}.${direction.toLowerCase()}` : null;
        });
        if (orders.some(item => !item)) {
          send(res, 400, { error: "Ordering must use model columns and asc or desc." });
          return true;
        }
        query.set(key, orders.join(","));
      } else if (["limit", "offset"].includes(key)) {
        if (!/^\d+$/.test(value) || Number(value) > (key === "limit" ? 1000 : 1_000_000)) {
          send(res, 400, { error: "Pagination values are outside the allowed range." });
          return true;
        }
        query.set(key, value);
      } else {
        const match = allowed.has(key) ? /^([a-z]+)\.(.*)$/s.exec(value) : null;
        if (!match || !["eq", "neq", "gt", "gte", "lt", "lte", "like", "ilike", "is", "in"].includes(match[1])) {
          send(res, 400, { error: "A filter uses an unsupported field or operator." });
          return true;
        }
        query.append(key, value);
        hasFilter = true;
      }
    }
    if (method === "PATCH" || method === "DELETE") {
      if (!hasFilter) {
        send(res, 400, { error: "Updates and deletes require an explicit row filter." });
        return true;
      }
    }
    query.set("__feltus_app_id", `eq.${appId}`);
    if (!query.has("limit") && method === "GET") query.set("limit", "100");
    if (!query.has("select")) query.set("select", "*");
    let payload = null;
    if (method !== "GET") {
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        send(res, 400, { error: "Provide a row object." });
        return true;
      }
      payload = Object.fromEntries(Object.entries(body).filter(([key]) => !["app_id", "id", "owner_id", "created_at", "__feltus_app_id"].includes(key)));
      if (Object.keys(payload).some(key => !columns.includes(key)) || (method !== "DELETE" && !Object.keys(payload).length)) {
        send(res, 400, { error: "Rows may include only editable fields from this model." });
        return true;
      }
      if (method === "POST") payload = { ...payload, __feltus_app_id: appId, owner_id: app.owner_id };
    }
      let previousRows = [];
      if (method === "PATCH" || method === "DELETE") {
        const previousQuery = new URLSearchParams(query);
        previousQuery.set("select", "*");
        const previous = await tableRequest(model.physical_table_name, "GET", { query: `?${previousQuery}` });
        if (previous.status < 200 || previous.status >= 300 || !Array.isArray(previous.data)) {
          send(res, 502, { error: "The affected application rows could not be verified." });
          return true;
        }
        previousRows = previous.data;
      }
    const result = await tableRequest(model.physical_table_name, method, {
      query: `?${query}`,
      body: method === "DELETE" ? null : payload,
      prefer: "return=representation"
    });
      if (result.status >= 200 && result.status < 300 && typeof publishChange === "function") {
        const affectedRows = Array.isArray(result.data) ? result.data : [];
        for (const row of affectedRows) {
          const previous = previousRows.find(item => item.id === row.id) || null;
          publishChange({
            app_id: appId,
            model_id: model.id,
            table: model.logical_name,
            physical_table_name: model.physical_table_name,
            event: method === "POST" ? "INSERT" : method === "PATCH" ? "UPDATE" : "DELETE",
            old: method === "POST" ? null : method === "DELETE" ? row : previous,
            new: method === "DELETE" ? null : row
          });
        }
      }
    send(res, result.status, result.data);
    return true;
  }

  if (url.pathname === "/api/models/field-impact" || url.pathname === "/api/models/deletion-impact") {
    if (req.method !== "GET") {
      send(res, 405, { error: "Method not allowed." });
      return true;
    }
    const appId = url.searchParams.get("app_id");
    const modelId = url.searchParams.get("model_id");
    if (!UUID_PATTERN.test(appId || "") || !UUID_PATTERN.test(modelId || "")) {
      send(res, 400, { error: "Valid application and model IDs required." });
      return true;
    }
    if (url.pathname === "/api/models/deletion-impact") {
      const result = await rpcRequest("feltus_model_deletion_impact", {
        p_app_id: appId,
        p_model_id: modelId
      });
      if (result.status < 200 || result.status >= 300) {
        const databaseCode = result.data?.code;
        const status = databaseCode === "42501" ? 403 : ["42P01", "23503", "2BP01"].includes(databaseCode) ? 409 : result.status;
        send(res, status, {
          error: databaseCode === "42501"
            ? "This category is unavailable or managed by FELTUS."
            : databaseCode === "42P01"
              ? "FELTUS could not verify this category’s saved structure. Refresh and try again."
              : "FELTUS could not check this category. Refresh and try again.",
          code: databaseCode || null
        });
        return true;
      }
      if (typeof stateRequest !== "function") {
        send(res, 502, { error: "The saved app state could not be checked." });
        return true;
      }
      const stateResult = await stateRequest(appId);
      const currentState = stateResult?.data?.state ? stateResult.data : stateResult?.data;
      const currentModels = currentState?.state?.desired_state?.data?.models;
      const currentStateHash = currentState?.state_hash;
      if (
        stateResult?.status < 200 || stateResult?.status >= 300 ||
        !Array.isArray(currentModels) || !currentStateHash
      ) {
        send(res, 502, { error: "FELTUS could not rebuild the saved app state for this preview." });
        return true;
      }
      if (!currentModels.some(model => model.id === modelId)) {
        send(res, 409, { error: "This category is not present in the saved app state." });
        return true;
      }
      send(res, result.status, {
        ...result.data,
        canonical_state_impact: {
          ...(result.data?.canonical_state_impact || {}),
          current_state_hash: currentStateHash,
          model_count_before: currentModels.length,
          model_count_after: currentModels.length - 1,
          model_removed_from_current_state: true,
          saved_blueprints_mutated: false
        }
      });
      return true;
    }

    const fieldName = url.searchParams.get("field_name");
    if (!fieldName || !MODEL_NAME_PATTERN.test(fieldName)) {
      send(res, 400, { error: "Valid field name required." });
      return true;
    }
    if (RESERVED_COLUMN_NAMES.has(fieldName)) {
      send(res, 400, { error: "FELTUS managed fields cannot be removed." });
      return true;
    }
    const result = await rpcRequest("feltus_model_field_deletion_impact", {
      p_app_id: appId,
      p_model_id: modelId,
      p_field_name: fieldName
    });
    if (result.status < 200 || result.status >= 300) {
      const databaseCode = result.data?.code;
      send(res, databaseCode === "42501" ? 403 : result.status, {
        error: result.data?.message || "FELTUS could not check this field.",
        code: databaseCode || null
      });
    } else {
      send(res, result.status, result.data);
    }
    return true;
  }

  if (url.pathname !== "/api/models") return false;

  if (req.method === "GET") {
    const appId = url.searchParams.get("app_id");
    if (!appId || !UUID_PATTERN.test(appId)) {
      send(res, 400, { error: "Valid application ID required." });
      return true;
    }
    const result = await modelRequest(appId);
    send(res, result.status, result.data);
    return true;
  }

  if (req.method === "POST" || req.method === "PATCH") {
    const body = await readBody(req);
    const appId = body.app_id;
    if (typeof appId !== "string" || !UUID_PATTERN.test(appId)) {
      send(res, 400, { error: "Valid application ID required." });
      return true;
    }

    const columns = normalizeColumns(body.columns);
    const columnError = validateColumns(columns);
    if (columnError) {
      send(res, 400, { error: columnError });
      return true;
    }

    if (req.method === "POST") {
      if (typeof body.table_name !== "string" || !MODEL_NAME_PATTERN.test(body.table_name)) {
        send(res, 400, { error: "Invalid table name." });
        return true;
      }
      const result = await rpcRequest("feltus_create_model", {
        p_app_id: appId,
        p_table_name: body.table_name,
        p_columns: columns,
        p_enable_rls: body.enable_rls !== false
      });
      send(res, result.status, result.data);
      return true;
    }

    if (typeof body.model_id !== "string" || !UUID_PATTERN.test(body.model_id)) {
      send(res, 400, { error: "Valid model ID required." });
      return true;
    }
    const result = await rpcRequest("feltus_update_model_schema", {
      p_app_id: appId,
      p_model_id: body.model_id,
      p_columns: columns
    });
    send(res, result.status, result.data);
    return true;
  }

  if (req.method === "DELETE") {
    const body = await readBody(req);
    const { app_id: appId, model_id: modelId, field_name: fieldName } = body || {};
    if (!UUID_PATTERN.test(appId || "") || !UUID_PATTERN.test(modelId || "")) {
      send(res, 400, { error: "Valid application and model IDs required." });
      return true;
    }
    if (!Object.hasOwn(body || {}, "field_name")) {
      if (body.confirm !== true) {
        send(res, 400, { error: "Confirm that you want to remove this category and its saved records." });
        return true;
      }
      const result = await rpcRequest("feltus_delete_model", {
        p_app_id: appId,
        p_model_id: modelId,
        p_confirm: true
      });
      if (result.status < 200 || result.status >= 300) {
        const databaseCode = result.data?.code;
        const status = databaseCode === "42501" ? 403 :
          ["23503", "2BP01", "42P01", "55000"].includes(databaseCode) ? 409 :
            databaseCode === "22023" ? 400 : result.status;
        send(res, status, {
          error: databaseCode === "42501"
            ? "This category is unavailable or managed by FELTUS."
            : ["23503", "2BP01"].includes(databaseCode)
              ? "This category still has a relationship or database dependency. Remove it first."
              : ["42P01", "55000"].includes(databaseCode)
                ? "FELTUS could not verify this category’s saved structure. Refresh and try again."
                : databaseCode === "22023"
                  ? "Please confirm before removing this category."
                  : "The category could not be removed. Please try again.",
          code: databaseCode || null
        });
        return true;
      }

      const [modelsResult, stateResult] = await Promise.all([
        modelRequest(appId),
        typeof stateRequest === "function"
          ? stateRequest(appId)
          : Promise.resolve({ status: 500, data: { error: "Application state could not be rebuilt." } })
      ]);
      const modelRows = Array.isArray(modelsResult?.data)
        ? modelsResult.data
        : Array.isArray(modelsResult?.data?.models) ? modelsResult.data.models : [];
      const currentState = stateResult.data;
      const currentModels = currentState?.state?.desired_state?.data?.models;
      if (
        modelsResult.status < 200 || modelsResult.status >= 300 ||
        stateResult.status < 200 || stateResult.status >= 300 ||
        modelRows.some(model => model.id === modelId) ||
        !Array.isArray(currentModels) || currentModels.some(model => model.id === modelId) ||
        !currentState?.state_hash
      ) {
        send(res, 502, {
          error: "The category was removed, but FELTUS could not confirm the refreshed app state. Refresh before continuing.",
          committed: true
        });
        return true;
      }
      send(res, 200, {
        ...result.data,
        state_hash: currentState.state_hash,
        state: currentState.state,
        persisted: true
      });
      return true;
    }
    if (typeof fieldName !== "string" || !MODEL_NAME_PATTERN.test(fieldName)) {
      send(res, 400, { error: "Valid custom field name required." });
      return true;
    }
    if (RESERVED_COLUMN_NAMES.has(fieldName)) {
      send(res, 400, { error: "FELTUS managed fields cannot be removed." });
      return true;
    }
    if (body.confirm !== true) {
      send(res, 400, { error: "Confirm that you want to remove this field." });
      return true;
    }

    const result = await rpcRequest("feltus_delete_model_field", {
      p_app_id: appId,
      p_model_id: modelId,
      p_field_name: fieldName,
      p_confirm: true
    });
    if (result.status < 200 || result.status >= 300) {
      const databaseCode = result.data?.code;
      const status = databaseCode === "42501" ? 403 : ["23503", "2BP01"].includes(databaseCode) ? 409 : result.status;
      send(res, status, {
        error: result.data?.message || "The field could not be removed.",
        code: databaseCode || null
      });
      return true;
    }

    const [modelsResult, columnsResult, stateResult] = await Promise.all([
      modelRequest(appId),
      typeof modelColumnsRequest === "function"
        ? modelColumnsRequest(modelId)
        : Promise.resolve({ status: 500, data: { error: "Model fields could not be reloaded." } }),
      typeof stateRequest === "function"
        ? stateRequest(appId)
        : Promise.resolve({ status: 500, data: { error: "Application state could not be rebuilt." } })
    ]);
    const modelRows = Array.isArray(modelsResult?.data)
      ? modelsResult.data
      : Array.isArray(modelsResult?.data?.models) ? modelsResult.data.models : [];
    const model = modelRows.find(item => item.id === modelId);
    const columns = Array.isArray(columnsResult?.data)
      ? columnsResult.data
      : Array.isArray(columnsResult?.data?.columns) ? columnsResult.data.columns : [];
    if (
      modelsResult.status < 200 || modelsResult.status >= 300 ||
      columnsResult.status < 200 || columnsResult.status >= 300 ||
      stateResult.status < 200 || stateResult.status >= 300 ||
      !model || columns.some(column => column.column_name === fieldName)
    ) {
      send(res, 502, {
        error: "The field was removed, but FELTUS could not confirm the refreshed application state. Refresh before continuing.",
        committed: true
      });
      return true;
    }
    const currentState = stateResult.data?.state ? stateResult.data : stateResult;
    send(res, 200, {
      deleted: true,
      model: { ...model, columns },
      impact: result.data?.impact || null,
      state_hash: currentState.state_hash || currentState.state?.blueprint?.state_hash || null,
      state: currentState.state || null,
      persisted: true
    });
    return true;
  }

  send(res, 405, { error: "Method not allowed." });
  return true;
}

export async function handleRelationshipDeletionApiRoute({ req, url, res, send, readBody, rpcRequest, tableRequest, stateRequest }) {
  if (!new Set(["/api/relationships/delete", "/api/relationships/deletion-impact"]).has(url.pathname)) return false;
  if (url.pathname.endsWith("deletion-impact")) {
    if (req.method !== "GET") {
      send(res, 405, { error: "Method not allowed." });
      return true;
    }
    const appId = url.searchParams.get("app_id");
    const relationshipId = url.searchParams.get("relationship_id");
    if (!UUID_PATTERN.test(appId || "") || !UUID_PATTERN.test(relationshipId || "")) {
      send(res, 400, { error: "Valid application and relationship IDs required." });
      return true;
    }
    const result = await rpcRequest("feltus_relationship_deletion_impact", {
      p_app_id: appId,
      p_relationship_id: relationshipId
    });
    if (result.status < 200 || result.status >= 300) {
      const databaseCode = result.data?.code;
      send(res, databaseCode === "42501" ? 403 : result.status, {
        error: result.data?.message || "FELTUS could not check this relationship.",
        code: databaseCode || null
      });
    } else {
      send(res, result.status, result.data);
    }
    return true;
  }

  if (req.method !== "POST") {
    send(res, 405, { error: "Method not allowed." });
    return true;
  }
  const body = await readBody(req);
  const appId = body?.app_id;
  const relationshipId = body?.relationship_id;
  if (!UUID_PATTERN.test(appId || "") || !UUID_PATTERN.test(relationshipId || "")) {
    send(res, 400, { error: "Valid application and relationship IDs required." });
    return true;
  }
  if (body.confirm !== true) {
    send(res, 400, { error: "Confirm that you want to remove this relationship." });
    return true;
  }

  const result = await rpcRequest("feltus_delete_relationship_confirmed", {
    p_app_id: appId,
    p_relationship_id: relationshipId,
    p_confirm: true
  });
  if (result.status < 200 || result.status >= 300) {
    const databaseCode = result.data?.code;
    const status = databaseCode === "42501" ? 403 : ["23503", "2BP01"].includes(databaseCode) ? 409 : result.status;
    send(res, status, {
      error: result.data?.message || "The relationship could not be removed.",
      code: databaseCode || null
    });
    return true;
  }

  const [registryResult, stateResult] = await Promise.all([
    tableRequest("feltus_model_relationships", "GET", {
      query: "?select=id&app_id=eq." + encodeURIComponent(appId) +
        "&id=eq." + encodeURIComponent(relationshipId) + "&limit=1"
    }),
    stateRequest(appId)
  ]);
  if (
    registryResult.status < 200 || registryResult.status >= 300 ||
    !Array.isArray(registryResult.data) || registryResult.data.some(row => row.id === relationshipId) ||
    stateResult.status < 200 || stateResult.status >= 300 || !stateResult.data?.state_hash
  ) {
    send(res, 502, {
      error: "The relationship was removed, but FELTUS could not confirm the refreshed application state. Refresh before continuing.",
      committed: true
    });
    return true;
  }
  send(res, 200, {
    ...result.data,
    state_hash: stateResult.data.state_hash,
    state: stateResult.data.state,
    persisted: true
  });
  return true;
}
