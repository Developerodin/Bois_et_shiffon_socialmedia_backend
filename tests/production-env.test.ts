import { afterEach, describe, expect, it, vi } from "vitest";
import { assertProductionEnv } from "@/server/production-env";
import { storageSettings } from "@/server/storage/settings";

const ok = { NODE_ENV: "production", AUTH_URL: "https://app.example", STORAGE_ENDPOINT: "https://storage.example", STORAGE_ACCESS_KEY_ID: "k", STORAGE_SECRET_ACCESS_KEY: "s", VAPID_PUBLIC_KEY: "", VAPID_PRIVATE_KEY: "", VAPID_SUBJECT: "" };
const withEnv = (env: Record<string, string | undefined>) => {
  for (const [k, v] of Object.entries({ ...ok, ...env })) vi.stubEnv(k, v as string);
};

afterEach(() => vi.unstubAllEnvs());

describe("assertProductionEnv (api and worker startup)", () => {
  it("passes a complete production env", () => {
    withEnv({});
    expect(() => assertProductionEnv()).not.toThrow();
  });

  it("refuses an http or missing AUTH_URL", () => {
    withEnv({ AUTH_URL: "http://app.example" });
    expect(() => assertProductionEnv()).toThrow(/https/);
    withEnv({ AUTH_URL: "" });
    expect(() => assertProductionEnv()).toThrow(/https/);
  });

  it("refuses missing storage keys", () => {
    withEnv({ STORAGE_SECRET_ACCESS_KEY: "" });
    expect(() => assertProductionEnv()).toThrow(/STORAGE_ACCESS_KEY_ID and STORAGE_SECRET_ACCESS_KEY/);
  });

  it("takes AWS S3 under its own names, and refuses it without a region or a bucket", () => {
    const aws = { STORAGE_ENDPOINT: "", STORAGE_ACCESS_KEY_ID: "", STORAGE_SECRET_ACCESS_KEY: "", AWS_REGION: "eu-west-1", AWS_S3_BUCKET_NAME: "files", AWS_BUCKET_NAME: "", AWS_ACCESS_KEY_ID: "a", AWS_SECRET_ACCESS_KEY: "b" };
    withEnv(aws);
    expect(() => assertProductionEnv()).not.toThrow();
    expect(storageSettings()).toEqual({ endpoint: "https://s3.eu-west-1.amazonaws.com", region: "eu-west-1", bucket: "files", accessKeyId: "a", secretAccessKey: "b" });
    for (const missing of ["AWS_REGION", "AWS_S3_BUCKET_NAME"]) {
      withEnv({ ...aws, [missing]: "" });
      expect(() => assertProductionEnv()).toThrow(/AWS_REGION and AWS_S3_BUCKET_NAME/);
    }
    withEnv({ ...aws, AWS_SECRET_ACCESS_KEY: "" });
    expect(() => assertProductionEnv()).toThrow(/AWS_SECRET_ACCESS_KEY/);
  });

  it("AWS names win over STORAGE_ ones once their key is set, and neither borrows from the other", () => {
    const aws = { AWS_REGION: "eu-west-1", AWS_S3_BUCKET_NAME: "files", AWS_ACCESS_KEY_ID: "a", AWS_SECRET_ACCESS_KEY: "b" };
    withEnv({ ...aws, STORAGE_REGION: "r", STORAGE_BUCKET: "x" });
    expect(storageSettings()).toEqual({ endpoint: "https://s3.eu-west-1.amazonaws.com", region: "eu-west-1", bucket: "files", accessKeyId: "a", secretAccessKey: "b" });
    withEnv({ ...aws, AWS_SECRET_ACCESS_KEY: "" });
    expect(() => assertProductionEnv()).toThrow(/AWS_SECRET_ACCESS_KEY/);
  });

  it("STORAGE_ names are used without an AWS key and never borrow from the AWS ones", () => {
    const aws = { AWS_REGION: "eu-west-1", AWS_S3_BUCKET_NAME: "files", AWS_ACCESS_KEY_ID: "", AWS_SECRET_ACCESS_KEY: "b" };
    withEnv({ ...aws, STORAGE_REGION: "r", STORAGE_BUCKET: "" });
    expect(storageSettings()).toEqual({ endpoint: "https://storage.example", region: "r", bucket: "media", accessKeyId: "k", secretAccessKey: "s" });
    withEnv({ ...aws, STORAGE_SECRET_ACCESS_KEY: "" });
    expect(() => assertProductionEnv()).toThrow(/STORAGE_SECRET_ACCESS_KEY/);
  });

  it("takes all three web push values or none, and refuses a half or mistyped set", () => {
    const push = { VAPID_PUBLIC_KEY: "B".repeat(87), VAPID_PRIVATE_KEY: "k".repeat(43), VAPID_SUBJECT: "https://app.example" };
    withEnv(push);
    expect(() => assertProductionEnv()).not.toThrow();
    for (const bad of [{ VAPID_PUBLIC_KEY: "" }, { VAPID_PRIVATE_KEY: "" }, { VAPID_SUBJECT: "" }, { VAPID_SUBJECT: "app.example" }, { VAPID_PUBLIC_KEY: "B".repeat(86) }, { VAPID_PRIVATE_KEY: "k".repeat(44) }]) {
      withEnv({ ...push, ...bad });
      expect(() => assertProductionEnv()).toThrow(/VAPID/);
    }
  });

  it("checks nothing outside production", () => {
    withEnv({ NODE_ENV: "development", AUTH_URL: "http://localhost:3100", STORAGE_ACCESS_KEY_ID: "" });
    expect(() => assertProductionEnv()).not.toThrow();
  });
});
