-- Portable substring index: built-in GIN arrays, no OS-specific extension.
-- Bounded overlapping chunks preserve matches across chunk boundaries (q <= 200).
CREATE TABLE IF NOT EXISTS context_search_documents (
 node_id BIGINT NOT NULL REFERENCES exploration_nodes(id) ON DELETE CASCADE,
 source_key TEXT NOT NULL,field TEXT NOT NULL,chunk_start INT NOT NULL,body TEXT NOT NULL,grams TEXT[] NOT NULL,
 PRIMARY KEY(node_id,source_key,field,chunk_start)
);
CREATE OR REPLACE FUNCTION context_search_grams(value TEXT) RETURNS TEXT[] LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
 SELECT COALESCE(array_agg(gram ORDER BY gram),'{}'::text[]) FROM
 (SELECT m[1] gram FROM regexp_matches(lower(value),'(..)','gs') m
  UNION SELECT m[1] FROM regexp_matches(substring(lower(value) FROM 2),'(..)','gs') m) s
$$;
CREATE OR REPLACE FUNCTION context_search_chunks(nid BIGINT)
 RETURNS TABLE(node_id BIGINT,source_key TEXT,field TEXT,chunk_start INT,body TEXT,grams TEXT[]) LANGUAGE sql STABLE AS $$
 WITH fields AS (
  SELECT n.id,'node'::text source_key,'/payload'::text field,n.payload::text body FROM exploration_nodes n WHERE n.id=nid
  UNION ALL
  SELECT n.id,'node','/payload/'||replace(replace(k.key,'~','~0'),'/','~1'),k.value#>>'{}'
   FROM exploration_nodes n CROSS JOIN LATERAL jsonb_each(CASE WHEN jsonb_typeof(n.payload)='object' THEN n.payload ELSE '{}'::jsonb END) k
   WHERE n.id=nid AND jsonb_typeof(k.value)='string'
  UNION ALL SELECT f.node_id,'finding:'||f.id,'/finding_detail/evidence',f.evidence FROM findings f WHERE f.node_id=nid
  UNION ALL SELECT f.node_id,'finding:'||f.id,'/finding_detail/report',f.report FROM findings f WHERE f.node_id=nid
 ), chunks AS (
  SELECT id,source_key,field,i-1 start,substring(body FROM i FOR 4000) body FROM fields
  CROSS JOIN LATERAL generate_series(1,char_length(body),3800) i
 ) SELECT id,source_key,field,start,body,context_search_grams(body) FROM chunks
$$;
CREATE OR REPLACE FUNCTION refresh_context_search() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE nid BIGINT; source TEXT;
BEGIN
 IF TG_TABLE_NAME='exploration_nodes' THEN
  IF TG_OP='UPDATE' AND NEW.payload IS NOT DISTINCT FROM OLD.payload THEN RETURN NULL; END IF;
  nid:=NEW.id;source:='node';
 ELSE
  IF TG_OP='UPDATE' AND (NEW.node_id,NEW.evidence,NEW.report) IS NOT DISTINCT FROM (OLD.node_id,OLD.evidence,OLD.report) THEN RETURN NULL; END IF;
  IF TG_OP<>'INSERT' AND OLD.node_id IS NOT NULL THEN
   DELETE FROM context_search_documents WHERE node_id=OLD.node_id AND source_key='finding:'||OLD.id;
  END IF;
  IF TG_OP='DELETE' THEN RETURN NULL; END IF;
  nid:=NEW.node_id;source:='finding:'||NEW.id;
 END IF;
 IF nid IS NOT NULL THEN
  -- Independent sources never replace each other's rows during concurrent writes.
  DELETE FROM context_search_documents WHERE node_id=nid AND source_key=source;
  INSERT INTO context_search_documents SELECT * FROM context_search_chunks(nid) c WHERE c.source_key=source;
 END IF;
 RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS context_search_refresh ON exploration_nodes;
CREATE TRIGGER context_search_refresh AFTER INSERT OR UPDATE ON exploration_nodes FOR EACH ROW EXECUTE FUNCTION refresh_context_search();
DROP TRIGGER IF EXISTS context_search_refresh ON findings;
CREATE TRIGGER context_search_refresh AFTER INSERT OR UPDATE OR DELETE ON findings FOR EACH ROW EXECUTE FUNCTION refresh_context_search();
CREATE TABLE IF NOT EXISTS context_search_migrations(version INT PRIMARY KEY);
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM context_search_migrations WHERE version=1) THEN
  INSERT INTO context_search_documents SELECT c.* FROM exploration_nodes n CROSS JOIN LATERAL context_search_chunks(n.id) c ON CONFLICT DO NOTHING;
  INSERT INTO context_search_migrations VALUES(1);
 END IF;
END $$;

-- Read-heavy recall must not scan a large GIN pending list after evidence bursts.
CREATE INDEX IF NOT EXISTS idx_context_search_grams ON context_search_documents USING GIN(grams) WITH (fastupdate=off);
