-- Optional, local only. No names, IDs, question text or credentials in the output.
-- From the app root, sqlite3 -readonly -header .data/factory.db < docs/performance/history.sql
PRAGMA query_only = ON;
BEGIN;
SELECT role, coalesce(end_reason, 'no end') AS result, count(*) AS runs
FROM factory_open_runs GROUP BY role, end_reason ORDER BY role, result;
-- Current defaults and session state can change. They do not identify the model used by a past run.
SELECT count(*) AS projects, sum(CASE WHEN default_model_id LIKE '%-my-mac%' THEN 1 ELSE 0 END) AS full_access_defaults
FROM factory_projects;
SELECT count(*) AS source_sessions, count(materialized_at) AS materialized_sessions
FROM source_control_sessions;
WITH deliveries AS (
  SELECT r.started_at, r.ended_at, d.created_at AS queued, b.created_at AS created, b.accepted_at AS accepted,
         (SELECT max(w.ended_at) FROM factory_open_runs w
          WHERE w.work_item_id = r.work_item_id AND w.role = 'work' AND w.end_reason = 'complete'
            AND w.ended_at <= r.started_at) AS built
  FROM factory_open_runs r
  JOIN factory_board_items b ON b.id = r.work_item_id
  LEFT JOIN factory_deferred_decisions d ON d.id = r.kickoff_id
  WHERE r.role = 'review' AND r.end_reason = 'complete'
)
SELECT row_number() OVER (ORDER BY started_at) AS sample,
       round((ended_at/1000.0-unixepoch(created,'subsec'))/3600.0,2) AS created_to_end_h,
       round((started_at-built)/3600000.0,2) AS work_end_to_review_h,
       round(started_at-unixepoch(queued,'subsec')*1000) AS queue_to_run_ms,
       round((ended_at-started_at)/1000.0,1) AS review_s,
       round((ended_at/1000.0-unixepoch(accepted,'subsec'))/3600.0,2) AS accepted_to_end_h
FROM deliveries ORDER BY started_at;
COMMIT;
