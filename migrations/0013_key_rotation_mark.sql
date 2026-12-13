-- a scheduled email no longer leaves once the key that created it is revoked, but still does after a rotation.
-- The two are told apart by rotated_at = revoked_at, which a rotation without grace writes from now on. Keys revoked
-- before this had no such mark: they all get it, so what they scheduled leaves as it would have before the change.
UPDATE keys SET rotated_at = revoked_at WHERE state = 'revoked' AND rotated_at IS NULL AND revoked_at IS NOT NULL;
