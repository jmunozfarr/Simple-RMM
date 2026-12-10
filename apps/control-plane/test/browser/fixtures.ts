import { randomBytes } from "node:crypto";

import { expect, request, type APIRequestContext } from "@playwright/test";

// Records that the remote job, incident and device journeys need, made through
// the control plane's own JSON routes: an asset in Acme Field Services with an
// enrolled device, then jobs and incidents on it, and the device's own reports
// with the credential it enrolled with. Each run adds them to the development
// database, under names that start with "Browser test".

export const seed = {
  acme: "5eed0000-0000-4000-8000-0000000000a1",
  ana: "5eed0000-0000-4000-8000-000000000101",
  approvalRunbook: "5eed0000-0000-4000-8000-00000000c002",
  bea: "5eed0000-0000-4000-8000-000000000104",
  borealis: "5eed0000-0000-4000-8000-0000000000b1",
  directRunbook: "5eed0000-0000-4000-8000-00000000c001",
  morgan: "5eed0000-0000-4000-8000-000000000103",
  oscar: "5eed0000-0000-4000-8000-000000000102",
} as const;

export interface JobTarget {
  readonly assetId: string;
  readonly assetName: string;
  /**
   * The device's Authorization header value, from the credential it enrolled
   * with: a synthetic secret of this run only, never printed.
   */
  readonly deviceAuthorization: string;
  readonly deviceId: string;
}

async function context(baseURL: string): Promise<APIRequestContext> {
  return request.newContext({
    baseURL,
    // The exact Origin, as a browser sends it with an unsafe request.
    extraHTTPHeaders: { Origin: baseURL },
    ignoreHTTPSErrors: true,
  });
}

/** A request context signed in at the development sign-in as one seed user. */
async function signedIn(baseURL: string, userId: string): Promise<APIRequestContext> {
  const api = await context(baseURL);
  const response = await api.post("/dev/login", { form: { userId }, maxRedirects: 0 });
  expect(response.status(), "development sign-in").toBe(303);
  return api;
}

async function json(response: Awaited<ReturnType<APIRequestContext["post"]>>, status: number) {
  expect(response.status(), `${response.url()}: ${await response.text()}`).toBe(status);
  return (await response.json()) as Record<string, unknown>;
}

function text(value: unknown, name: string): string {
  if (typeof value !== "string") {
    throw new Error(`expected ${name} in the response`);
  }
  return value;
}

/** A new asset in Acme Field Services, with a device enrolled on it. */
export async function createJobTarget(baseURL: string): Promise<JobTarget> {
  const ana = await signedIn(baseURL, seed.ana);
  const device = await context(baseURL);
  try {
    const assetName = `Browser test asset ${randomBytes(3).toString("hex")}`;
    const asset = await json(
      await ana.post(`/organizations/${seed.acme}/assets`, { data: { displayName: assetName } }),
      201,
    );
    const assetId = text(asset.id, "the asset id");
    const material = await json(
      await ana.post(`/organizations/${seed.acme}/assets/${assetId}/device-registration-material`, {
        data: { expiresAt: new Date(Date.now() + 10 * 60_000).toISOString() },
      }),
      201,
    );
    const deviceCredentialSecret = randomBytes(32).toString("base64url");
    const enrolled = await json(
      // As the development device simulator enrolls: an exact JSON content type,
      // and a fresh attempt identifier and credential secret.
      await device.post("/v1/device/enrollment", {
        data: JSON.stringify({
          deviceCredentialSecret,
          enrollmentAttemptId: randomBytes(16).toString("base64url"),
        }),
        headers: {
          Authorization: `Bearer ${text(material.materialSelector, "the selector")}.${text(material.materialSecret, "the secret")}`,
          "Content-Type": "application/json",
        },
      }),
      201,
    );
    return {
      assetId,
      assetName,
      deviceAuthorization: `Bearer ${text(enrolled.credentialId, "the credential id")}.${deviceCredentialSecret}`,
      deviceId: text(enrolled.deviceId, "the device id"),
    };
  } finally {
    await Promise.all([ana.dispose(), device.dispose()]);
  }
}

/** A request context that acts as the target's enrolled device. */
async function asDevice(baseURL: string, target: JobTarget): Promise<APIRequestContext> {
  return request.newContext({
    baseURL,
    extraHTTPHeaders: { Authorization: target.deviceAuthorization },
    ignoreHTTPSErrors: true,
  });
}

/** A device's JSON body, with the exact content type that its routes require. */
function deviceJson(body: Record<string, unknown>) {
  return { data: JSON.stringify(body), headers: { "Content-Type": "application/json" } };
}

/** The device reports in: a heartbeat, then a health snapshot. */
export async function reportIn(
  baseURL: string,
  target: JobTarget,
  state: "degraded" | "healthy" | "unhealthy",
): Promise<void> {
  const device = await asDevice(baseURL, target);
  try {
    expect((await device.post("/v1/device/heartbeat")).status(), "the heartbeat").toBe(204);
    expect(
      (
        await device.post("/v1/device/health", deviceJson({ service: { state }, version: 1 }))
      ).status(),
      "the health snapshot",
    ).toBe(204);
  } finally {
    await device.dispose();
  }
}

/**
 * A job that Oscar Operator requests with the runbook that runs without
 * approval, and that the device polls, starts and reports with an unknown
 * outcome, so that only an administrator can close it.
 */
export async function createAmbiguousJob(baseURL: string, target: JobTarget): Promise<string> {
  const oscar = await signedIn(baseURL, seed.oscar);
  const device = await asDevice(baseURL, target);
  try {
    const job = await json(
      await oscar.post(`/organizations/${seed.acme}/remote-jobs`, {
        data: {
          assetId: target.assetId,
          deviceId: target.deviceId,
          expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
          runbookId: seed.directRunbook,
          runbookVersion: 1,
        },
      }),
      201,
    );
    expect(job.state).toBe("eligible");
    const jobId = text(job.id, "the job id");

    const polled = await json(await device.post("/v1/device/jobs/poll"), 200);
    expect(polled.jobs).toEqual(expect.arrayContaining([expect.objectContaining({ jobId })]));
    const executionAttemptId = randomBytes(16).toString("base64url");
    const started = await json(
      await device.post(`/v1/device/jobs/${jobId}/start`, deviceJson({ executionAttemptId })),
      200,
    );
    expect(started.decision).toBe("start");
    const reported = await json(
      await device.post(
        `/v1/device/jobs/${jobId}/outcome`,
        deviceJson({ executionAttemptId, outcome: "ambiguous" }),
      ),
      200,
    );
    expect(reported.outcome).toBe("ambiguous");
    return jobId;
  } finally {
    await Promise.all([oscar.dispose(), device.dispose()]);
  }
}

/** A job that Oscar Operator requests with the runbook that needs approval. */
export async function createPendingJob(baseURL: string, target: JobTarget): Promise<string> {
  const oscar = await signedIn(baseURL, seed.oscar);
  try {
    const job = await json(
      await oscar.post(`/organizations/${seed.acme}/remote-jobs`, {
        data: {
          assetId: target.assetId,
          deviceId: target.deviceId,
          expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
          runbookId: seed.approvalRunbook,
          runbookVersion: 1,
        },
      }),
      201,
    );
    expect(job.state).toBe("pending_approval");
    return text(job.id, "the job id");
  } finally {
    await oscar.dispose();
  }
}

/** An open incident that Oscar Operator records on the target's asset and device. */
export async function createOpenIncident(
  baseURL: string,
  target: JobTarget,
  summary: string,
): Promise<string> {
  const oscar = await signedIn(baseURL, seed.oscar);
  try {
    const incident = await json(
      await oscar.post(`/organizations/${seed.acme}/incidents`, {
        data: { assetId: target.assetId, deviceId: target.deviceId, summary },
      }),
      201,
    );
    expect(incident.state).toBe("open");
    return text(incident.id, "the incident id");
  } finally {
    await oscar.dispose();
  }
}

/** Oscar Operator acknowledges an open incident through the JSON route. */
export async function acknowledgeIncident(baseURL: string, incidentId: string): Promise<void> {
  const oscar = await signedIn(baseURL, seed.oscar);
  try {
    const incident = await json(
      await oscar.post(`/incidents/${incidentId}/transitions`, {
        data: { expectedState: "open", state: "acknowledged" },
      }),
      200,
    );
    expect(incident.state).toBe("acknowledged");
  } finally {
    await oscar.dispose();
  }
}
