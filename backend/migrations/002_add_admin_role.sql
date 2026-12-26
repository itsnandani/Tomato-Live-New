-- Tomato Live — Non-destructive migration to add 'admin' role support
-- Preserves all existing tables and records; does NOT promote any existing users.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'users_role_check'
      AND conrelid = 'users'::regclass
  ) THEN
    ALTER TABLE users DROP CONSTRAINT users_role_check;
  END IF;

  ALTER TABLE users
    ADD CONSTRAINT users_role_check
    CHECK (role IN ('customer', 'restaurant', 'rider', 'admin'));
END $$;
