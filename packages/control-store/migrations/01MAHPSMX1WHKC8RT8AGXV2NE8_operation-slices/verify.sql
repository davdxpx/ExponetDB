-- check: only the worker takes up a run and gives it back
SELECT has_column_privilege('exdb_worker', 'operations.operation_slices', 'returned_at', 'UPDATE')
       AND NOT has_column_privilege('exdb_serve', 'operations.operation_slices', 'returned_at', 'UPDATE')
       AND NOT has_column_privilege('exdb_serve', 'operations.operation_slices', 'progress', 'UPDATE')
       AND NOT has_table_privilege('exdb_serve', 'operations.operation_slices', 'INSERT') AS ok;

-- check: a person's stop is no decision of the worker, and nobody removes a run
SELECT has_column_privilege('exdb_serve', 'operations.operation_slices', 'stop_requested_at', 'UPDATE')
       AND NOT has_column_privilege('exdb_worker', 'operations.operation_slices', 'stop_requested_at', 'UPDATE')
       AND NOT has_table_privilege('exdb_serve', 'operations.operation_slices', 'DELETE')
       AND NOT has_table_privilege('exdb_worker', 'operations.operation_slices', 'DELETE') AS ok;
