import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Per-request context for the HTTP transport. `clientId` comes from the
 * `x-figma-client` header that each MCP client process sends (the desktop
 * app's stdio proxy generates one per process), so state such as a pinned
 * target file can belong to one agent session instead of the whole server.
 */
export interface RequestContext {
	clientId?: string;
}

export const requestContext = new AsyncLocalStorage<RequestContext>();

export const CLIENT_ID_HEADER = "x-figma-client";

export function clientIdFromHeader(value: string | string[] | undefined): string | undefined {
	const v = Array.isArray(value) ? value[0] : value;
	return typeof v === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(v) ? v : undefined;
}

export function currentClientId(): string | undefined {
	return requestContext.getStore()?.clientId;
}
