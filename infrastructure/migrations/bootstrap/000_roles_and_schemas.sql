-- IncidentIQ bootstrap: create isolated roles and schemas.
-- Invoked with psql -v iq_platform_password=... -v iq_sim_password=... -v iq_bench_password=...

\set ON_ERROR_STOP on

SELECT format(
  'CREATE ROLE iq_platform LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION',
  :'iq_platform_password'
)
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'iq_platform')
\gexec

SELECT format(
  'CREATE ROLE iq_sim LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION',
  :'iq_sim_password'
)
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'iq_sim')
\gexec

SELECT format(
  'CREATE ROLE iq_bench LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION',
  :'iq_bench_password'
)
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'iq_bench')
\gexec

-- Ensure passwords stay aligned if re-run
ALTER ROLE iq_platform WITH PASSWORD :'iq_platform_password';
ALTER ROLE iq_sim WITH PASSWORD :'iq_sim_password';
ALTER ROLE iq_bench WITH PASSWORD :'iq_bench_password';

CREATE SCHEMA IF NOT EXISTS platform AUTHORIZATION iq_platform;
CREATE SCHEMA IF NOT EXISTS simulation AUTHORIZATION iq_sim;
CREATE SCHEMA IF NOT EXISTS benchmark AUTHORIZATION iq_bench;

-- Lock down default PUBLIC privileges
REVOKE ALL ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON SCHEMA platform FROM PUBLIC;
REVOKE ALL ON SCHEMA simulation FROM PUBLIC;
REVOKE ALL ON SCHEMA benchmark FROM PUBLIC;

-- Strict per-role schema ownership & zero cross-schema reads
GRANT USAGE, CREATE ON SCHEMA platform TO iq_platform;
GRANT USAGE, CREATE ON SCHEMA simulation TO iq_sim;
GRANT USAGE, CREATE ON SCHEMA benchmark TO iq_bench;

REVOKE ALL ON SCHEMA benchmark FROM iq_platform, iq_sim;
REVOKE ALL ON SCHEMA simulation FROM iq_platform, iq_bench;
REVOKE ALL ON SCHEMA platform FROM iq_sim;

ALTER ROLE iq_platform SET search_path TO platform;
ALTER ROLE iq_sim SET search_path TO simulation;
ALTER ROLE iq_bench SET search_path TO benchmark;

CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public;
GRANT USAGE ON SCHEMA public TO iq_platform, iq_sim, iq_bench;
