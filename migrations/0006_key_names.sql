-- an optional label for an API key ("Production", "Claude agent"), shown on the Keys tab and in the audit log.
ALTER TABLE keys ADD COLUMN name TEXT;
