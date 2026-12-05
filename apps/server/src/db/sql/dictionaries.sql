CREATE TABLE IF NOT EXISTS dictionaries (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('username', 'password')),
  category TEXT NOT NULL DEFAULT '',
  tags TEXT[] NOT NULL DEFAULT '{}',
  description TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS dictionaries_name_key ON dictionaries (lower(name));

CREATE TABLE IF NOT EXISTS dictionary_entries (
  id BIGSERIAL PRIMARY KEY,
  dictionary_id BIGINT NOT NULL REFERENCES dictionaries(id) ON DELETE CASCADE,
  value TEXT NOT NULL CHECK (length(value) BETWEEN 1 AND 2048),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS dictionary_entries_unique ON dictionary_entries(dictionary_id, md5(value));
CREATE INDEX IF NOT EXISTS dictionary_entries_order ON dictionary_entries(dictionary_id, id);
