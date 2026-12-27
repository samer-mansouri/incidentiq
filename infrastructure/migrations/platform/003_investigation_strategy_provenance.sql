-- IncidentIQ platform schema (003_investigation_strategy_provenance.sql)
-- 002 labelled every investigation 'agent' by default, whatever really ran. A strategy is now NULL until the
-- worker records it, and labels that nothing confirms are cleared. No other strategy is filled in for them:
-- what the engine reported stays readable in findings.structured_output->'execution'.
ALTER TABLE platform.investigations ALTER COLUMN strategy DROP DEFAULT;
ALTER TABLE platform.investigations ALTER COLUMN strategy DROP NOT NULL;

DO $$
DECLARE
  cleared integer;
BEGIN
  IF EXISTS (SELECT 1 FROM platform.schema_migrations WHERE version = '003_investigation_strategy_provenance') THEN
    RETURN;
  END IF;
  UPDATE platform.investigations i SET strategy = NULL
  WHERE i.strategy = 'agent'
    AND (
      EXISTS (SELECT 1 FROM platform.findings f
              WHERE f.investigation_id = i.id AND f.structured_output->'execution'->>'strategy' IS DISTINCT FROM 'agent')
      OR NOT EXISTS (SELECT 1 FROM platform.findings f WHERE f.investigation_id = i.id)
         AND NOT EXISTS (SELECT 1 FROM platform.investigation_steps s WHERE s.investigation_id = i.id)
    );
  GET DIAGNOSTICS cleared = ROW_COUNT;
  RAISE NOTICE 'Cleared % unconfirmed strategy labels', cleared;
END $$;

INSERT INTO platform.schema_migrations (version)
VALUES ('003_investigation_strategy_provenance')
ON CONFLICT (version) DO NOTHING;
