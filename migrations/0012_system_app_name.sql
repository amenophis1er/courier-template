-- the built-in system app is named "ownsend" (it was "courier"). Its id, app_system, is what code relies on.
-- An install whose own app already took the name "ownsend" keeps the system app as "courier": names are unique.
UPDATE apps SET name = 'ownsend', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE id = 'app_system' AND lower(name) = 'courier'
  AND NOT EXISTS (SELECT 1 FROM apps WHERE lower(name) = 'ownsend' AND id <> 'app_system');
