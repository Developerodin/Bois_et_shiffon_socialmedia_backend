-- Its own migration: an enum value added in a transaction can't be used in it (as POST_DATE, 20261203100000).
ALTER TYPE "NotificationKind" ADD VALUE 'PUBLISH_PROBLEM';
