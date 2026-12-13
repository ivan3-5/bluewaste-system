BEGIN;

CREATE TABLE "NotificationInbox" (
    "userId" TEXT PRIMARY KEY REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "revision" BIGINT NOT NULL DEFAULT 0
);

ALTER TABLE "Notification" ADD COLUMN "createdRevision" BIGINT;
CREATE INDEX "Notification_userId_createdRevision_idx" ON "Notification"("userId", "createdRevision");

-- Existing rows are history. Keep their creation revision null.
INSERT INTO "NotificationInbox" ("userId")
SELECT DISTINCT "userId" FROM "Notification";

-- Updating the recipient's inbox row serializes revisions in commit order,
-- including when API requests land on different instances.
CREATE FUNCTION number_notification_insert() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO "NotificationInbox" ("userId", "revision")
      VALUES (NEW."userId", 1)
      ON CONFLICT ("userId") DO UPDATE
      SET "revision" = "NotificationInbox"."revision" + 1
      RETURNING "revision" INTO NEW."createdRevision";
    RETURN NEW;
END;
$$;

CREATE TRIGGER notification_insert_revision BEFORE INSERT ON "Notification"
FOR EACH ROW EXECUTE FUNCTION number_notification_insert();

CREATE FUNCTION advance_notification_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    UPDATE "NotificationInbox"
    SET "revision" = "revision" + 1
    WHERE "userId" IN (SELECT "userId" FROM changed_notifications);
    RETURN NULL;
END;
$$;

-- Advance once per recipient for bulk read changes and cascading deletions.
CREATE TRIGGER notification_update_revision AFTER UPDATE ON "Notification"
REFERENCING NEW TABLE AS changed_notifications
FOR EACH STATEMENT EXECUTE FUNCTION advance_notification_revision();

CREATE TRIGGER notification_delete_revision AFTER DELETE ON "Notification"
REFERENCING OLD TABLE AS changed_notifications
FOR EACH STATEMENT EXECUTE FUNCTION advance_notification_revision();

COMMIT;
