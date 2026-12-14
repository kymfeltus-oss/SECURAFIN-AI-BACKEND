CREATE OR REPLACE FUNCTION feltus_base.get_public_storage_object(p_project_id uuid, p_bucket_name text, p_object_key text)
RETURNS TABLE(project_id uuid, bucket_id uuid, object_id uuid, object_key text, mime_type text, size_bytes bigint, sha256 text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
  SELECT object.project_id, object.bucket_id, object.id, object.object_key,
         object.mime_type, object.size_bytes, object.sha256
    FROM feltus_base.storage_objects AS object
    JOIN feltus_base.storage_buckets AS bucket ON bucket.id = object.bucket_id
    JOIN feltus_base.projects AS project ON project.id = object.project_id
   WHERE object.project_id = p_project_id
     AND bucket.name = p_bucket_name
     AND object.object_key = p_object_key
     AND bucket.is_public
     AND project.status = 'active'
   LIMIT 1
$$;

REVOKE ALL ON FUNCTION feltus_base.get_public_storage_object(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION feltus_base.get_public_storage_object(uuid, text, text) TO feltus_base_runtime;
