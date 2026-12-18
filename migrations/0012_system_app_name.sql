-- The built-in system app is named "ownsend" from the first migration on. This step once settled that name on installs
-- made before it; it is kept so the sequence has no gap, and changes nothing.
UPDATE apps SET name = name WHERE 0;
