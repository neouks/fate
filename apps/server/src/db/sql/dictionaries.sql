CREATE TABLE IF NOT EXISTS dictionary_categories (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  nkey TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS dictionaries (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  category_id BIGINT REFERENCES dictionary_categories(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE dictionaries ADD COLUMN IF NOT EXISTS category_id BIGINT REFERENCES dictionary_categories(id) ON DELETE SET NULL;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
    WHERE table_schema=current_schema() AND table_name='dictionaries' AND column_name='category') THEN
    INSERT INTO dictionary_categories(name,nkey)
      SELECT DISTINCT ON (lower(btrim(category))) btrim(category),lower(btrim(category))
      FROM dictionaries WHERE btrim(category)<>'' ORDER BY lower(btrim(category)),btrim(category)
      ON CONFLICT (nkey) DO NOTHING;
    UPDATE dictionaries d SET category_id=c.id FROM dictionary_categories c
      WHERE d.category_id IS NULL AND lower(btrim(d.category))=c.nkey;
    ALTER TABLE dictionaries DROP COLUMN category;
  END IF;
END $$;
ALTER TABLE dictionaries DROP COLUMN IF EXISTS kind;
ALTER TABLE dictionaries DROP COLUMN IF EXISTS tags;
ALTER TABLE dictionaries DROP COLUMN IF EXISTS description;
DROP INDEX IF EXISTS dictionaries_name_key;
CREATE UNIQUE INDEX IF NOT EXISTS dictionaries_category_name_key ON dictionaries (COALESCE(category_id,0),lower(name));
CREATE INDEX IF NOT EXISTS dictionaries_category_order ON dictionaries(category_id,id);

CREATE TABLE IF NOT EXISTS dictionary_entries (
  id BIGSERIAL PRIMARY KEY,
  dictionary_id BIGINT NOT NULL REFERENCES dictionaries(id) ON DELETE CASCADE,
  value TEXT NOT NULL CHECK (length(value) BETWEEN 1 AND 2048),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS dictionary_entries_unique ON dictionary_entries(dictionary_id, md5(value));
CREATE INDEX IF NOT EXISTS dictionary_entries_order ON dictionary_entries(dictionary_id, id);
