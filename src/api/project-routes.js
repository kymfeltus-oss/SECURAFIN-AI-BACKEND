import { bearerToken, readJson, sendEmpty, sendJson } from "./http.js";
import { authenticateProjectCredential, createProjectCredential } from "../security/project-credentials.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function fail(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

function identifier(value) {
  if (typeof value !== "string" || !/^[a-z][a-z0-9_]{0,62}$/.test(value)) {
    throw fail(400, "MODEL_INVALID", "The requested model is invalid.");
  }
  return `"${value}"`;
}

// Prepares a client value for a typed model column. node-postgres would otherwise serialize JS arrays as
// PostgreSQL array literals and objects as JSON text, silently storing them in scalar columns.
function columnValue(dataType, value) {
  if (value === null) return null;
  if (dataType === "jsonb") return JSON.stringify(value);
  if (typeof value === "object") throw fail(400, "DATA_INVALID", "Only JSON fields accept objects or arrays.");
  return value;
}

function parseLimit(value, fallback = 100, max = 500) {
  if (value == null) return fallback;
  if (!/^\d{1,7}$/.test(value)) throw fail(400, "QUERY_INVALID", "Pagination parameters are invalid.");
  return Math.min(Number(value), max);
}

function parseFilters(searchParams, allowedColumns, params) {
  const clauses = [];
  const controls = new Set(["select", "limit", "offset", "order", "include"]);
  for (const [key, rawValue] of searchParams.entries()) {
    if (controls.has(key)) continue;
    if (!allowedColumns.has(key)) throw fail(400, "QUERY_INVALID", "A filter references an unknown field.");
    const separator = rawValue.indexOf(".");
    if (separator < 1) throw fail(400, "QUERY_INVALID", "Filters must use an operator prefix.");
    const operator = rawValue.slice(0, separator);
    const value = rawValue.slice(separator + 1);
    const sqlOperators = { eq: "=", neq: "<>", gt: ">", gte: ">=", lt: "<", lte: "<=", like: "LIKE", ilike: "ILIKE" };
    if (!Object.hasOwn(sqlOperators, operator) || value.length > 2048) throw fail(400, "QUERY_INVALID", "The filter operator or value is invalid.");
    params.push(value);
    clauses.push(`base.${identifier(key)} ${sqlOperators[operator]} $${params.length}`);
  }
  return clauses;
}

export function createProjectRoutes({ database, authService, serviceKeyPepper = "", projectBackupService = null }) {
  async function authenticate(req, { projectId = null, scope = null, allowServiceKey = false } = {}) {
    const session = await authService.authenticate(bearerToken(req));
    if (session) return { userId: session.id, session, key: null };

    const token = req.headers["x-feltus-key"];
    if (typeof token === "string") {
      const key = await authenticateProjectCredential(database, {
        token, pepper: serviceKeyPepper, projectId, scope,
        allowService: allowServiceKey,
        allowPublicSchemaRead: true
      });
      if (key) return { userId: key.owner_user_id, session: null, key };
    }
    throw fail(401, "AUTH_REQUIRED", "Sign in or provide a valid project credential.");
  }

  return async function handleProjectRoute(req, res, url) {
    const method = req.method || "GET";
    if (url.pathname === "/api/projects" && method === "GET") {
      const auth = await authenticate(req);
      const result = await database.withUserTransaction({ userId: auth.userId }, client =>
        client.query("SELECT id, name, status, created_at, updated_at FROM feltus_base.projects ORDER BY created_at DESC")
      );
      return sendJson(res, 200, { projects: result.rows });
    }

    if (url.pathname === "/api/projects" && method === "POST") {
      const auth = await authenticate(req);
      const body = await readJson(req, { maxBytes: 16 * 1024 });
      if (typeof body.name !== "string" || body.name.trim().length < 1 || body.name.trim().length > 100) {
        throw fail(400, "PROJECT_INVALID", "Project name must contain 1 to 100 characters.");
      }
      const result = await database.withUserTransaction({ userId: auth.userId }, client =>
        client.query("SELECT * FROM feltus_base.create_project($1)", [body.name])
      );
      const created = result.rows[0];
      return sendJson(res, 201, { project: { id: created.project_id, name: created.project_name, created_at: created.created_at } });
    }

    const projectMatch = /^\/api\/projects\/([0-9a-f-]{36})$/.exec(url.pathname);
    if (projectMatch && method === "GET") {
      const projectId = projectMatch[1];
      if (!UUID.test(projectId)) throw fail(404, "PROJECT_NOT_FOUND", "Project not found.");
      const auth = await authenticate(req, { projectId });
      const result = await database.withProjectTransaction({ userId: auth.userId, projectId }, client =>
        client.query("SELECT id, name, status, created_at, updated_at FROM feltus_base.projects WHERE id = $1", [projectId])
      );
      if (!result.rows[0]) throw fail(404, "PROJECT_NOT_FOUND", "Project not found.");
      return sendJson(res, 200, { project: result.rows[0] });
    }

    if (projectMatch && method === "DELETE") {
      const projectId = projectMatch[1];
      if (!UUID.test(projectId)) throw fail(404, "PROJECT_NOT_FOUND", "Project not found.");
      if (!projectBackupService || typeof projectBackupService.createBackup !== "function") {
        throw fail(503, "BACKUP_UNAVAILABLE", "A verified pre-deletion backup is not available.");
      }
      const auth = await authenticate(req, { projectId });
      const body = await readJson(req, { maxBytes: 16 * 1024 });
      const project = await database.withProjectTransaction({ userId: auth.userId, projectId }, client => client.query(
        "SELECT id, name, feltus_base.has_project_role($1, $2, ARRAY['owner']) AS is_owner FROM feltus_base.projects WHERE id = $1 AND status = 'active'",
        [projectId, auth.userId]
      ));
      if (!project.rows[0]) throw fail(404, "PROJECT_NOT_FOUND", "Project not found.");
      if (project.rows[0].is_owner !== true) throw fail(403, "PROJECT_OWNER_REQUIRED", "Only the project owner can request deletion.");
      if (body.confirmation !== project.rows[0].name) throw fail(400, "PROJECT_CONFIRMATION_REQUIRED", "Enter the exact project name to confirm deletion.");

      const deleted = await database.withUserTransaction({ userId: auth.userId }, client =>
        client.query("SELECT feltus_base.request_project_deletion($1, $2) AS queued", [projectId, body.confirmation])
      );
      if (deleted.rows[0]?.queued !== true) throw fail(404, "PROJECT_NOT_FOUND", "Project not found.");
      let backup;
      try {
        backup = await projectBackupService.createBackup({ actorId: auth.userId, projectId, kind: "pre_delete" });
      } catch (error) {
        // The freeze must remain atomic from the user's perspective: if we cannot create the required
        // recovery point, reopen the project. If compensation fails, it remains frozen for operator recovery.
        await database.withUserTransaction({ userId: auth.userId }, client =>
          client.query("SELECT feltus_base.cancel_project_deletion($1, $2) AS cancelled", [projectId, body.confirmation])
        ).catch(() => {});
        throw error;
      }
      const confirmed = await database.withUserTransaction({ userId: auth.userId }, client =>
        client.query("SELECT feltus_base.confirm_project_deletion_backup($1, $2, $3) AS confirmed", [projectId, body.confirmation, backup.id])
      );
      if (confirmed.rows[0]?.confirmed !== true) {
        throw fail(409, "PROJECT_DELETION_RECOVERED", "The deletion request was recovered before its backup completed. The verified archive remains available.");
      }
      return sendJson(res, 202, { deletion_requested: true, backup: { id: backup.id, status: backup.status, sha256: backup.archive_sha256 } });
    }

    const memberCollection = /^\/api\/projects\/([0-9a-f-]{36})\/members$/.exec(url.pathname);
    if (memberCollection && ["GET", "POST"].includes(method)) {
      const projectId = memberCollection[1];
      if (!UUID.test(projectId)) throw fail(404, "PROJECT_NOT_FOUND", "Project not found.");
      const auth = await authenticate(req, { projectId, scope: "project:admin", allowServiceKey: true });
      if (method === "GET") {
        const result = await database.withProjectTransaction({ userId: auth.userId, projectId }, client =>
          client.query("SELECT * FROM feltus_base.list_project_members($1)", [projectId])
        );
        return sendJson(res, 200, { members: result.rows });
      }
      const body = await readJson(req, { maxBytes: 16 * 1024 });
      if (typeof body.email !== "string" || !["admin", "editor", "viewer"].includes(body.role)) {
        throw fail(400, "MEMBERSHIP_INVALID", "A verified account email and project role are required.");
      }
      const result = await database.withProjectTransaction({ userId: auth.userId, projectId }, client =>
        client.query("SELECT * FROM feltus_base.upsert_project_member($1, $2, $3)", [projectId, body.email, body.role])
      );
      return sendJson(res, 201, { member: result.rows[0] });
    }

    const memberItem = /^\/api\/projects\/([0-9a-f-]{36})\/members\/([0-9a-f-]{36})$/.exec(url.pathname);
    if (memberItem && method === "DELETE") {
      const [, projectId, userId] = memberItem;
      if (!UUID.test(projectId) || !UUID.test(userId)) throw fail(404, "MEMBER_NOT_FOUND", "Project member not found.");
      const auth = await authenticate(req, { projectId, scope: "project:admin", allowServiceKey: true });
      const result = await database.withProjectTransaction({ userId: auth.userId, projectId }, client =>
        client.query("SELECT feltus_base.remove_project_member($1, $2) AS removed", [projectId, userId])
      );
      if (result.rows[0]?.removed !== true) throw fail(404, "MEMBER_NOT_FOUND", "Project member not found.");
      return sendJson(res, 200, { removed: true });
    }

    const keyCollection = /^\/api\/projects\/([0-9a-f-]{36})\/api-keys$/.exec(url.pathname);
    if (keyCollection && (method === "GET" || method === "POST")) {
      const projectId = keyCollection[1];
      if (!UUID.test(projectId)) throw fail(404, "PROJECT_NOT_FOUND", "Project not found.");
      const auth = await authenticate(req);
      if (method === "GET") {
        const result = await database.withProjectTransaction({ userId: auth.userId, projectId }, client =>
          client.query("SELECT * FROM feltus_base.list_api_keys($1)", [projectId])
        );
        return sendJson(res, 200, { keys: result.rows });
      }
      const body = await readJson(req, { maxBytes: 16 * 1024 });
      const keyType = body.key_type === "public" ? "public" : body.key_type === "service" ? "service" : null;
      if (!keyType || typeof body.name !== "string" || body.name.trim().length < 1 || body.name.trim().length > 100) {
        throw fail(400, "API_KEY_INVALID", "A valid key type and name are required.");
      }
      const scopes = Array.isArray(body.scopes) && body.scopes.length ? [...new Set(body.scopes)] : keyType === "service" ? ["*"] : ["data:read", "auth:signup"];
      if (scopes.length > 12 || scopes.some(scope => typeof scope !== "string" || scope.length > 48)) {
        throw fail(400, "API_KEY_INVALID", "The credential scopes are invalid.");
      }
      const credential = createProjectCredential({ pepper: serviceKeyPepper, keyType });
      const expiresAt = body.expires_at == null ? null : new Date(body.expires_at);
      if (expiresAt && Number.isNaN(expiresAt.getTime())) throw fail(400, "API_KEY_INVALID", "The expiration time is invalid.");
      const result = await database.withProjectTransaction({ userId: auth.userId, projectId }, client =>
        client.query(
          "SELECT * FROM feltus_base.create_api_key($1, $2, $3, $4, $5, $6::text[], $7)",
          [projectId, body.name.trim(), keyType, credential.prefix, credential.tokenHash, scopes, expiresAt]
        )
      );
      return sendJson(res, 201, { key: result.rows[0], secret: credential.token, warning: "Copy this credential now. It cannot be retrieved again." });
    }

    const revokeKeyMatch = /^\/api\/projects\/([0-9a-f-]{36})\/api-keys\/([0-9a-f-]{36})$/.exec(url.pathname);
    if (revokeKeyMatch && method === "DELETE") {
      const [, projectId, keyId] = revokeKeyMatch;
      if (!UUID.test(projectId) || !UUID.test(keyId)) throw fail(404, "API_KEY_NOT_FOUND", "Credential not found.");
      const auth = await authenticate(req);
      const result = await database.withProjectTransaction({ userId: auth.userId, projectId }, client =>
        client.query("SELECT feltus_base.revoke_api_key($1, $2) AS revoked", [projectId, keyId])
      );
      if (!result.rows[0]?.revoked) throw fail(404, "API_KEY_NOT_FOUND", "Credential not found.");
      return sendJson(res, 200, { revoked: true });
    }

    const relationshipCollection = /^\/api\/projects\/([0-9a-f-]{36})\/relationships$/.exec(url.pathname);
    if (relationshipCollection && (method === "GET" || method === "POST")) {
      const projectId = relationshipCollection[1];
      if (!UUID.test(projectId)) throw fail(404, "PROJECT_NOT_FOUND", "Project not found.");
      const auth = await authenticate(req, {
        projectId,
        scope: method === "GET" ? "schema:read" : "schema:write",
        allowServiceKey: true
      });
      if (method === "GET") {
        const result = await database.withProjectTransaction({ userId: auth.userId, projectId }, client =>
          client.query(
            "SELECT relation.id, relation.source_model_id, source.name AS source_model, relation.source_column, relation.target_model_id, target.name AS target_model, relation.relation_type, relation.on_delete, relation.created_at FROM feltus_base.model_relationships AS relation JOIN feltus_base.models AS source ON source.id = relation.source_model_id JOIN feltus_base.models AS target ON target.id = relation.target_model_id WHERE relation.project_id = $1 ORDER BY source.name, relation.source_column",
            [projectId]
          )
        );
        return sendJson(res, 200, { relationships: result.rows });
      }
      const body = await readJson(req, { maxBytes: 16 * 1024 });
      if (!UUID.test(body.source_model_id || "") || !UUID.test(body.target_model_id || "")) {
        throw fail(400, "RELATIONSHIP_INVALID", "Relationship model identifiers are invalid.");
      }
      const result = await database.withProjectTransaction({ userId: auth.userId, projectId }, client =>
        client.query(
          "SELECT * FROM feltus_base.create_relationship($1, $2, $3, $4, $5)",
          [body.source_model_id, body.source_column, body.target_model_id, body.relation_type || "many_to_one", body.on_delete || "restrict"]
        )
      );
      return sendJson(res, 201, { relationship: result.rows[0] });
    }

    const relationshipMatch = /^\/api\/projects\/([0-9a-f-]{36})\/relationships\/([0-9a-f-]{36})$/.exec(url.pathname);
    if (relationshipMatch && method === "DELETE") {
      const [, projectId, relationshipId] = relationshipMatch;
      if (!UUID.test(projectId) || !UUID.test(relationshipId)) throw fail(404, "RELATIONSHIP_NOT_FOUND", "Relationship not found.");
      const auth = await authenticate(req, { projectId, scope: "schema:write", allowServiceKey: true });
      const result = await database.withProjectTransaction({ userId: auth.userId, projectId }, client =>
        client.query("SELECT feltus_base.drop_relationship($1) AS dropped", [relationshipId])
      );
      if (result.rows[0]?.dropped !== true) throw fail(404, "RELATIONSHIP_NOT_FOUND", "Relationship not found.");
      return sendJson(res, 200, { dropped: true });
    }

    const modelCollection = /^\/api\/projects\/([0-9a-f-]{36})\/models$/.exec(url.pathname);
    if (modelCollection && (method === "GET" || method === "POST")) {
      const projectId = modelCollection[1];
      if (!UUID.test(projectId)) throw fail(404, "PROJECT_NOT_FOUND", "Project not found.");
      const auth = await authenticate(req, { projectId, scope: method === "GET" ? "schema:read" : "schema:write", allowServiceKey: true });
      if (method === "GET") {
        const result = await database.withProjectTransaction({ userId: auth.userId, projectId }, client =>
          client.query(
            `SELECT model.id, model.name, model.schema_name, model.table_name, model.created_at,
                    COALESCE(json_agg(json_build_object('name', model_column.name, 'type', model_column.data_type,
                                                       'nullable', model_column.nullable)
                                     ORDER BY model_column.ordinal)
                             FILTER (WHERE model_column.name IS NOT NULL), '[]'::json) AS columns
               FROM feltus_base.models AS model
               LEFT JOIN feltus_base.model_columns AS model_column ON model_column.model_id = model.id
              WHERE model.project_id = $1
              GROUP BY model.id
              ORDER BY model.name`,
            [projectId]
          )
        );
        return sendJson(res, 200, { models: result.rows });
      }
      const body = await readJson(req, { maxBytes: 64 * 1024 });
      if (!Array.isArray(body.columns) || body.columns.length > 50) throw fail(400, "MODEL_INVALID", "Model columns are invalid.");
      const result = await database.withProjectTransaction({ userId: auth.userId, projectId }, client =>
        client.query("SELECT * FROM feltus_base.create_model($1, $2::jsonb)", [body.name, JSON.stringify(body.columns)])
      );
      return sendJson(res, 201, { model: result.rows[0] });
    }

    const modelDataMatch = /^\/api\/projects\/([0-9a-f-]{36})\/data\/([a-z][a-z0-9_]{0,39})$/.exec(url.pathname);
    if (modelDataMatch) {
      const [, projectId, modelName] = modelDataMatch;
      if (!UUID.test(projectId)) throw fail(404, "PROJECT_NOT_FOUND", "Project not found.");
      const requiredScope = method === "GET" ? "data:read" : method === "POST" || method === "PATCH" || method === "DELETE" ? "data:write" : null;
      const auth = await authenticate(req, { projectId, scope: requiredScope, allowServiceKey: true });
      return handleModelData({ req, res, url, database, auth, projectId, modelName, method });
    }

    if (url.pathname.startsWith("/api/projects/")) {
      return sendEmpty(res, 405, { Allow: "GET, POST, PATCH, DELETE" });
    }
    return false;
  };
}

async function handleModelData({ req, res, url, database, auth, projectId, modelName, method }) {
  const modelResult = await database.withProjectTransaction({ userId: auth.userId, projectId }, client =>
    client.query(
      "SELECT model.id, model.name, model.schema_name, model.table_name, model_column.name AS column_name, model_column.data_type FROM feltus_base.models AS model LEFT JOIN feltus_base.model_columns AS model_column ON model_column.model_id = model.id WHERE model.project_id = $1 AND model.name = $2 ORDER BY model_column.ordinal",
      [projectId, modelName]
    )
  );
  if (!modelResult.rows.length) throw fail(404, "MODEL_NOT_FOUND", "Model not found.");
  const model = modelResult.rows[0];
  const schema = identifier(model.schema_name);
  const table = identifier(model.table_name);
  const columnTypes = new Map(modelResult.rows.filter(row => row.column_name).map(row => [row.column_name, row.data_type]));
  const dataColumns = new Set(columnTypes.keys());
  const selectable = ["id", "owner_user_id", "created_at", "updated_at", ...dataColumns];
  const rawSelect = url.searchParams.get("select") || "*";
  const selected = rawSelect === "*" ? selectable : rawSelect.split(",");
  if (!selected.length || selected.length > 52 || selected.some(name => !selectable.includes(name))) {
    throw fail(400, "QUERY_INVALID", "Selected fields are invalid.");
  }
  const limit = parseLimit(url.searchParams.get("limit"), 100, 500);
  const offset = parseLimit(url.searchParams.get("offset"), 0, 1000000);
  const orderValue = url.searchParams.get("order");
  let orderSql = "";
  if (orderValue) {
    const match = /^([a-z][a-z0-9_]{0,62})\.(asc|desc)$/i.exec(orderValue);
    if (!match || !selectable.includes(match[1])) throw fail(400, "QUERY_INVALID", "Sort field is invalid.");
    orderSql = ` ORDER BY base.${identifier(match[1])} ${match[2].toUpperCase()}`;
  }

  if (method === "GET") {
    const includeValue = url.searchParams.get("include") || "";
    const includeColumns = includeValue ? [...new Set(includeValue.split(","))] : [];
    if (includeColumns.length > 10 || includeColumns.some(column => !/^[a-z][a-z0-9_]{0,39}$/.test(column))) {
      throw fail(400, "QUERY_INVALID", "Relationship selections are invalid.");
    }
    const relationshipResult = includeColumns.length ? await database.withProjectTransaction({ userId: auth.userId, projectId }, client =>
      client.query(
        "SELECT relation.source_column, target.name AS target_name, target.schema_name, target.table_name FROM feltus_base.model_relationships AS relation JOIN feltus_base.models AS target ON target.id = relation.target_model_id WHERE relation.project_id = $1 AND relation.source_model_id = $2 AND relation.source_column = ANY($3::text[]) ORDER BY relation.source_column",
        [projectId, model.id, includeColumns]
      )
    ) : { rows: [] };
    if (relationshipResult.rows.length !== includeColumns.length) {
      throw fail(400, "QUERY_INVALID", "A requested relationship is not defined for this model.");
    }
    const joins = relationshipResult.rows.map((relation, index) =>
      ` LEFT JOIN ${identifier(relation.schema_name)}.${identifier(relation.table_name)} AS rel_${index} ON rel_${index}.id = base.${identifier(relation.source_column)}`
    ).join("");
    const relationshipSelects = relationshipResult.rows.map((_relation, index) =>
      `to_jsonb(rel_${index}) - 'project_id' - 'owner_user_id' AS ${identifier(`feltus_relation_${index}`)}`
    );
    const values = [];
    const filters = parseFilters(url.searchParams, new Set(selectable), values);
    const where = filters.length ? ` WHERE ${filters.join(" AND ")}` : "";
    values.push(limit);
    const limitIndex = values.length;
    values.push(offset);
    const result = await database.withProjectTransaction({ userId: auth.userId, projectId }, client =>
      client.query(`SELECT ${[...selected.map(name => `base.${identifier(name)}`), ...relationshipSelects].join(", ")} FROM ${schema}.${table} AS base${joins}${where}${orderSql} LIMIT $${limitIndex} OFFSET $${values.length}`, values)
    );
    const data = result.rows.map(row => {
      const output = { ...row };
      relationshipResult.rows.forEach((relation, index) => {
        const key = `feltus_relation_${index}`;
        output[relation.source_column] = output[key];
        delete output[key];
      });
      return output;
    });
    return sendJson(res, 200, { data, count: data.length });
  }

  if (method === "POST") {
    const body = await readJson(req, { maxBytes: 1024 * 1024 });
    const rows = Array.isArray(body.rows) ? body.rows : [body];
    if (!rows.length || rows.length > 100) throw fail(400, "DATA_INVALID", "Insert must contain between 1 and 100 rows.");
    const inserted = await database.withProjectTransaction({ userId: auth.userId, projectId }, async client => {
      const output = [];
      for (const row of rows) {
        if (!row || typeof row !== "object" || Array.isArray(row)) throw fail(400, "DATA_INVALID", "Each inserted row must be an object.");
        const fields = Object.keys(row);
        if (!fields.length || fields.some(field => !dataColumns.has(field))) throw fail(400, "DATA_INVALID", "Insert contains a field outside the model schema.");
        const values = fields.map(field => columnValue(columnTypes.get(field), row[field]));
        const columns = fields.map(identifier);
        values.push(auth.userId);
        columns.push(identifier("owner_user_id"));
        const params = values.map((_, index) => `$${index + 1}`);
        const result = await client.query(`INSERT INTO ${schema}.${table} (${columns.join(", ")}) VALUES (${params.join(", ")}) RETURNING ${selected.map(identifier).join(", ")}`, values);
        output.push(...result.rows);
      }
      return output;
    });
    return sendJson(res, 201, { data: inserted });
  }

  const rowId = url.searchParams.get("id");
  if (!rowId || !UUID.test(rowId)) throw fail(400, "ROW_ID_REQUIRED", "A valid row id is required for updates and deletes.");
  if (method === "PATCH") {
    const body = await readJson(req, { maxBytes: 256 * 1024 });
    const fields = Object.keys(body);
    if (!fields.length || fields.some(field => !dataColumns.has(field))) throw fail(400, "DATA_INVALID", "Update contains a field outside the model schema.");
    const values = fields.map(field => columnValue(columnTypes.get(field), body[field]));
    const assignments = fields.map((field, index) => `${identifier(field)} = $${index + 1}`);
    assignments.push(`${identifier("updated_at")} = now()`);
    values.push(rowId);
    const result = await database.withProjectTransaction({ userId: auth.userId, projectId }, client =>
      client.query(`UPDATE ${schema}.${table} SET ${assignments.join(", ")} WHERE id = $${values.length} RETURNING ${selected.map(identifier).join(", ")}`, values)
    );
    if (!result.rowCount) throw fail(404, "ROW_NOT_FOUND", "Row not found.");
    return sendJson(res, 200, { data: result.rows[0] });
  }

  if (method === "DELETE") {
    const result = await database.withProjectTransaction({ userId: auth.userId, projectId }, client =>
      client.query(`DELETE FROM ${schema}.${table} WHERE id = $1 RETURNING id`, [rowId])
    );
    if (!result.rowCount) throw fail(404, "ROW_NOT_FOUND", "Row not found.");
    return sendJson(res, 200, { deleted: true, id: result.rows[0].id });
  }
  return sendEmpty(res, 405, { Allow: "GET, POST, PATCH, DELETE" });
}
