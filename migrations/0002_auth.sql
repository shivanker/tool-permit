-- Better Auth's tables, for the owner login (src/decide/auth.ts).
--
-- The CREATE statements below are what Better Auth's CLI generated for our
-- configuration, unchanged:
--
--   npx auth@1.7.27 generate --config <a file that exports buildAuth(...).library> --output schema.sql
--
-- against an empty database. Do not edit them by hand. When Better Auth is
-- upgraded, test/login/schema.test.ts fails if it expects a different schema;
-- then generate again against a database migrated up to the previous file and
-- add the difference as a new migration.
--
-- The column names are Better Auth's (camelCase, so they are quoted).
-- Its timestamps default to CURRENT_TIMESTAMP, but Better Auth always writes
-- them itself; our own comparisons use clock_timestamp().

create table "user" ("id" text not null primary key, "name" text not null, "email" text not null unique, "emailVerified" boolean not null, "image" text, "createdAt" timestamptz default CURRENT_TIMESTAMP not null, "updatedAt" timestamptz default CURRENT_TIMESTAMP not null, "profile" text not null unique);

create table "session" ("id" text not null primary key, "expiresAt" timestamptz not null, "token" text not null unique, "createdAt" timestamptz default CURRENT_TIMESTAMP not null, "updatedAt" timestamptz not null, "ipAddress" text, "userAgent" text, "userId" text not null references "user" ("id") on delete cascade);

create table "account" ("id" text not null primary key, "accountId" text not null, "providerId" text not null, "userId" text not null references "user" ("id") on delete cascade, "accessToken" text, "refreshToken" text, "idToken" text, "accessTokenExpiresAt" timestamptz, "refreshTokenExpiresAt" timestamptz, "scope" text, "password" text, "createdAt" timestamptz default CURRENT_TIMESTAMP not null, "updatedAt" timestamptz not null);

create table "verification" ("id" text not null primary key, "identifier" text not null, "value" text not null, "expiresAt" timestamptz not null, "createdAt" timestamptz default CURRENT_TIMESTAMP not null, "updatedAt" timestamptz default CURRENT_TIMESTAMP not null);

create table "passkey" ("id" text not null primary key, "name" text, "publicKey" text not null, "userId" text not null references "user" ("id") on delete cascade, "credentialID" text not null, "counter" integer not null, "deviceType" text not null, "backedUp" boolean not null, "transports" text, "createdAt" timestamptz, "aaguid" text);

create table "rateLimit" ("id" text not null primary key, "key" text not null unique, "count" integer not null, "lastRequest" bigint not null);

create index "session_userId_idx" on "session" ("userId");

create index "account_userId_idx" on "account" ("userId");

create index "verification_identifier_idx" on "verification" ("identifier");

create index "passkey_userId_idx" on "passkey" ("userId");

create index "passkey_credentialID_idx" on "passkey" ("credentialID");

-- Our additions.

-- Each user is a profile, made by `migrate` (src/migrate.ts) and never by a
-- request. The profile must exist; the generated UNIQUE above keeps it to
-- one user per profile.
ALTER TABLE "user" ADD CONSTRAINT user_profile_fkey FOREIGN KEY (profile) REFERENCES profiles (name);

-- A credential can be registered once. Better Auth looks a passkey up by its
-- credential id at sign-in, so two rows with one id must never exist.
CREATE UNIQUE INDEX passkey_credential_id_key ON passkey ("credentialID");
