import { validateClientIdUrl } from "@better-auth/cimd";

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Fetches Client ID Metadata Documents (CIMD) safely on Cloudflare Workers.
 * - Rejects non-public/invalid client_id URLs before fetching.
 * - Uses redirect: "manual" and refuses 301/302/303/307/308 redirects.
 * - Allows 304 Not Modified so Better Auth can revalidate cached metadata with If-None-Match.
 */
export async function fetchClientMetadataResource(
  input: RequestInfo | URL,
  init?: RequestInit,
  fetchImpl: typeof fetch = fetch
): Promise<Response> {
  const url =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input.url;

  const urlError = validateClientIdUrl(url);
  if (urlError) {
    throw new Error(`Invalid CIMD metadata URL "${url}": ${urlError}`);
  }

  const response = await fetchImpl(input, {
    ...init,
    redirect: "manual",
  });

  if (REDIRECT_STATUSES.has(response.status)) {
    throw new Error(
      `Refused HTTP ${response.status} redirect while fetching CIMD metadata from "${url}"`
    );
  }

  return response;
}
