-- Its own migration: an enum value added in a transaction can't be used in it (as SEO_ALERT, 20261126150300).
ALTER TYPE "NotificationKind" ADD VALUE 'CHANNEL_DISCONNECTED';
