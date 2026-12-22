-- The low-review bell's notice kind (R3 writes it). Its own migration and unused here: Postgres can't use an enum value
-- in the transaction that adds it. Code from before it never selects the kind, so it hides nothing that exists.
ALTER TYPE "NotificationKind" ADD VALUE 'REVIEW_ALERT';
