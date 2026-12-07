-- Its own migration: Postgres cannot use an enum value added in the same transaction.
ALTER TYPE "IntegrationProvider" ADD VALUE 'GOOGLE_ADS';
