import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiClient,
  ApiClientError,
  DEFAULT_API_URL,
  clearStoredTokens,
  getApiBaseUrl,
  getStoredTokens,
} from "@/lib/api-client";

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...headers,
    },
  });
}

describe("ApiClient", () => {
  beforeEach(() => {
    clearStoredTokens();
    delete process.env.NEXT_PUBLIC_API_URL;
  });

  it("uses http://127.0.0.1:4000/api/v1 as the default API base URL", () => {
    expect(getApiBaseUrl()).toBe(DEFAULT_API_URL);
    expect(DEFAULT_API_URL).toBe("http://127.0.0.1:4000/api/v1");
  });

  it("respects NEXT_PUBLIC_API_URL when configured", () => {
    process.env.NEXT_PUBLIC_API_URL = "http://localhost:4100/api/v1/";
    expect(getApiBaseUrl()).toBe("http://localhost:4100/api/v1");
  });

  it("logs in, stores tokens, and sends Authorization header on subsequent requests", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          access_token: "access-123",
          refresh_token: "refresh-456",
          user: { id: "u-1", email: "ops@incidentiq.local" },
        })
      )
      .mockResolvedValueOnce(
        jsonResponse({
          id: "u-1",
          email: "ops@incidentiq.local",
          role: "admin",
        })
      );

    const client = new ApiClient({ baseUrl: "http://127.0.0.1:4000/api/v1", fetchImpl: fetchMock });
    const loginRes = await client.login({
      email: "ops@incidentiq.local",
      password: "password123",
    });

    expect(loginRes.access_token).toBe("access-123");
    expect(getStoredTokens()?.access_token).toBe("access-123");

    const me = await client.getMe();
    expect(me.email).toBe("ops@incidentiq.local");

    const secondCallHeaders = new Headers(fetchMock.mock.calls[1]?.[1]?.headers);
    expect(secondCallHeaders.get("Authorization")).toBe("Bearer access-123");
  });

  it("parses ApiError payloads into ApiClientError", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse(
        {
          code: "INVALID_CREDENTIALS",
          message: "Email or password is incorrect.",
          correlation_id: "corr-xyz-999",
          details: { field: "password" },
        },
        401
      )
    );

    const client = new ApiClient({ baseUrl: "http://127.0.0.1:4000/api/v1", fetchImpl: fetchMock });

    await expect(
      client.login({ email: "ops@incidentiq.local", password: "wrong-password" })
    ).rejects.toMatchObject({
      name: "ApiClientError",
      status: 401,
      code: "INVALID_CREDENTIALS",
      message: "Email or password is incorrect.",
      correlationId: "corr-xyz-999",
      details: { field: "password" },
    });
  });

  it("refreshes token once on 401 and retries the original request", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      // Initial /projects -> 401
      .mockResolvedValueOnce(
        jsonResponse(
          {
            code: "TOKEN_EXPIRED",
            message: "Access token expired",
            correlation_id: "corr-1",
          },
          401
        )
      )
      // /auth/refresh -> 200
      .mockResolvedValueOnce(
        jsonResponse({
          access_token: "new-access-token",
          refresh_token: "new-refresh-token",
        })
      )
      // Retried /projects -> 200
      .mockResolvedValueOnce(
        jsonResponse([{ id: "proj-1", name: "E-Commerce Demo" }])
      );

    const client = new ApiClient({ baseUrl: "http://127.0.0.1:4000/api/v1", fetchImpl: fetchMock });
    const projects = await client.listProjects();

    expect(projects).toHaveLength(1);
    expect(projects[0]?.id).toBe("proj-1");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[1]?.[0]).toBe("http://127.0.0.1:4000/api/v1/auth/refresh");
  });

  it("calls onUnauthorized and clears tokens when refresh fails", async () => {
    const onUnauthorized = vi.fn();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse(
          { code: "UNAUTHORIZED", message: "Unauthorized", correlation_id: "corr-u1" },
          401
        )
      )
      .mockResolvedValueOnce(
        jsonResponse(
          { code: "REFRESH_FAILED", message: "Invalid refresh", correlation_id: "corr-u2" },
          401
        )
      );

    const client = new ApiClient({
      baseUrl: "http://127.0.0.1:4000/api/v1",
      fetchImpl: fetchMock,
      onUnauthorized,
    });

    await expect(client.listProjectServices("proj-1")).rejects.toBeInstanceOf(ApiClientError);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(getStoredTokens()).toBeNull();
  });

  it("fetches project incidents with filters and single incident detail", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          items: [
            {
              id: "inc-1",
              project_id: "proj-1",
              fingerprint: "fp-1",
              title: "Checkout timeout spike",
              state: "OPEN",
              severity: "critical",
              origin: "detector",
              affected_services: ["checkout-service"],
              occurrence_count: 4,
              version: 1,
              opened_at: "2026-12-24T00:00:00Z",
              last_seen_at: "2026-12-24T00:05:00Z",
            },
          ],
          next_cursor: "cursor-2",
          has_more: true,
        })
      )
      .mockResolvedValueOnce(
        jsonResponse({
          id: "inc-1",
          project_id: "proj-1",
          fingerprint: "fp-1",
          title: "Checkout timeout spike",
          state: "OPEN",
          severity: "critical",
          origin: "detector",
          affected_services: ["checkout-service"],
          occurrence_count: 4,
          version: 1,
          opened_at: "2026-12-24T00:00:00Z",
          last_seen_at: "2026-12-24T00:05:00Z",
        })
      );

    const client = new ApiClient({ baseUrl: "http://127.0.0.1:4000/api/v1", fetchImpl: fetchMock });
    const page = await client.listProjectIncidents("proj-1", {
      state: "OPEN",
      severity: "critical",
      limit: 25,
    });

    expect(page.items).toHaveLength(1);
    expect(page.has_more).toBe(true);
    expect(page.next_cursor).toBe("cursor-2");
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "http://127.0.0.1:4000/api/v1/projects/proj-1/incidents?state=OPEN&severity=critical&limit=25"
    );

    const detail = await client.getIncident("inc-1");
    expect(detail.id).toBe("inc-1");
    expect(fetchMock.mock.calls[1]?.[0]).toBe("http://127.0.0.1:4000/api/v1/incidents/inc-1");
  });

  it("clears tokens on logout even if API call succeeds", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ access_token: "tok-1" }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    const client = new ApiClient({ baseUrl: "http://127.0.0.1:4000/api/v1", fetchImpl: fetchMock });
    await client.login({ email: "ops@incidentiq.local", password: "password123" });
    expect(getStoredTokens()?.access_token).toBe("tok-1");

    await client.logout();
    expect(getStoredTokens()).toBeNull();
  });
});
