import "server-only";

/**
 * Minimal Salesforce REST client.
 *
 * Authentication uses the OAuth 2.0 client credentials flow against a
 * Connected App (or External Client App) whose "Run As" user has read access
 * to Account, Contact and Opportunity and create access to Task. Configure:
 *
 *   SALESFORCE_LOGIN_URL      https://<my-domain>.my.salesforce.com
 *   SALESFORCE_CLIENT_ID      consumer key
 *   SALESFORCE_CLIENT_SECRET  consumer secret
 */

export const SALESFORCE_API_VERSION = "v62.0";

export interface SalesforceConfig {
  loginUrl: string;
  clientId: string;
  clientSecret: string;
}

export function salesforceConfig(): SalesforceConfig | null {
  const loginUrl = process.env.SALESFORCE_LOGIN_URL?.trim().replace(/\/+$/, "");
  const clientId = process.env.SALESFORCE_CLIENT_ID?.trim();
  const clientSecret = process.env.SALESFORCE_CLIENT_SECRET?.trim();
  if (!loginUrl || !clientId || !clientSecret) return null;
  return { loginUrl, clientId, clientSecret };
}

export class SalesforceError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly errorCode?: string,
  ) {
    super(message);
    this.name = "SalesforceError";
  }
}

/** The operations the sync needs. Tests substitute an in-memory implementation. */
export interface SalesforceApi {
  query<T>(soql: string): Promise<T[]>;
  create(sobject: string, fields: Record<string, unknown>): Promise<string>;
  update(sobject: string, id: string, fields: Record<string, unknown>): Promise<void>;
}

type Token = { accessToken: string; instanceUrl: string };

export class SalesforceClient implements SalesforceApi {
  private token: Token | null = null;

  constructor(
    private readonly config: SalesforceConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async authenticate(): Promise<Token> {
    const response = await this.fetchImpl(`${this.config.loginUrl}/services/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret,
      }),
      cache: "no-store",
    });
    const body = (await response.json().catch(() => ({}))) as {
      access_token?: string;
      instance_url?: string;
      error?: string;
      error_description?: string;
    };
    if (!response.ok || !body.access_token || !body.instance_url) {
      throw new SalesforceError(
        `Salesforce sign-in failed: ${body.error_description ?? body.error ?? response.statusText}`,
        response.status,
        body.error,
      );
    }
    this.token = { accessToken: body.access_token, instanceUrl: body.instance_url };
    return this.token;
  }

  private async request(path: string, init: RequestInit = {}, retried = false): Promise<Response> {
    const token = this.token ?? (await this.authenticate());
    const url = path.startsWith("http") ? path : `${token.instanceUrl}${path}`;
    const response = await this.fetchImpl(url, {
      ...init,
      headers: { ...init.headers, Authorization: `Bearer ${token.accessToken}`, "Content-Type": "application/json" },
      cache: "no-store",
    });
    if (response.status === 401 && !retried) {
      // Access tokens expire; sign in again once.
      this.token = null;
      return this.request(path, init, true);
    }
    if (!response.ok) {
      const errors = (await response.json().catch(() => [])) as { message?: string; errorCode?: string }[];
      const first = Array.isArray(errors) ? errors[0] : undefined;
      throw new SalesforceError(first?.message ?? `Salesforce request failed (${response.status})`, response.status, first?.errorCode);
    }
    return response;
  }

  async query<T>(soql: string): Promise<T[]> {
    const records: T[] = [];
    let next: string | null = `/services/data/${SALESFORCE_API_VERSION}/query?q=${encodeURIComponent(soql)}`;
    while (next) {
      const page = (await (await this.request(next)).json()) as { records: T[]; done: boolean; nextRecordsUrl?: string };
      records.push(...page.records);
      next = page.done ? null : (page.nextRecordsUrl ?? null);
    }
    return records;
  }

  async create(sobject: string, fields: Record<string, unknown>): Promise<string> {
    const response = await this.request(`/services/data/${SALESFORCE_API_VERSION}/sobjects/${sobject}`, {
      method: "POST",
      body: JSON.stringify(fields),
    });
    const body = (await response.json()) as { id: string };
    return body.id;
  }

  async update(sobject: string, id: string, fields: Record<string, unknown>): Promise<void> {
    await this.request(`/services/data/${SALESFORCE_API_VERSION}/sobjects/${sobject}/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(fields),
    });
  }
}

let shared: SalesforceClient | null = null;

/** Shared client, or null when Salesforce is not configured. */
export function getSalesforceClient(): SalesforceClient | null {
  const config = salesforceConfig();
  if (!config) return null;
  shared ??= new SalesforceClient(config);
  return shared;
}
