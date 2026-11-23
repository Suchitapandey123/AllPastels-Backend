import { getEnv } from "../../config/env";

export class EmailSendError extends Error {
  public code: string;
  public status: number;
  public retryable: boolean;
  public requestId?: string;

  constructor(code: string, status: number, retryable: boolean, requestId?: string) {
    super(code);
    this.name = "EmailSendError";
    this.code = code;
    this.status = status;
    this.retryable = retryable;
    this.requestId = requestId;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function sendEmail(input: {
  to: string;
  subject: string;
  html: string;
  text: string;
  idempotencyKey: string;
}): Promise<{ messageId: string; deduped: boolean }> {
  const env = getEnv();
  const apiKey = env.TRAFFSITE_API_KEY;
  const from = env.TRAFFSITE_FROM;
  const domain = env.TRAFFSITE_DOMAIN;
  const apiUrl = env.TRAFFSITE_API_URL || "https://api.traffsite.com";
  const fromNameRaw = env.TRAFFSITE_FROM_NAME || "AllPastels";
  const fromName = fromNameRaw.replace(/[<>"\r\n]/g, "").slice(0, 64);

  const url = `${apiUrl.replace(/\/+$/, "")}/v1/send`;

  const body = JSON.stringify({
    to: input.to,
    from,
    fromName,
    subject: input.subject,
    html: input.html,
    body: input.text,
    domain,
  });

  async function attempt(): Promise<
    { messageId: string; deduped: boolean } | EmailSendError
  > {
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey ?? ""}`,
          "Content-Type": "application/json",
          "Idempotency-Key": input.idempotencyKey,
        },
        body,
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      return new EmailSendError("NETWORK_ERROR", 0, true);
    }

    if (!response.ok) {
      let parsed: unknown = null;
      try {
        parsed = await response.json();
      } catch {
        parsed = null;
      }
      const obj = (parsed && typeof parsed === "object" ? parsed : {}) as Record<
        string,
        unknown
      >;
      const code =
        typeof obj.code === "string" ? obj.code : `HTTP_${response.status}`;
      const retryable = obj.retryable === true;
      const requestId =
        typeof obj.requestId === "string" ? obj.requestId : undefined;
      return new EmailSendError(code, response.status, retryable, requestId);
    }

    let parsed: unknown = null;
    try {
      parsed = await response.json();
    } catch {
      parsed = null;
    }
    const obj = (parsed && typeof parsed === "object" ? parsed : {}) as Record<
      string,
      unknown
    >;
    const messageId =
      typeof obj.messageId === "string" ? obj.messageId : undefined;
    const deduped = obj.deduped === true;
    if (typeof messageId === "string") {
      return { messageId, deduped };
    }
    return new EmailSendError("BAD_RESPONSE", response.status, false);
  }

  let result = await attempt();
  if (result instanceof EmailSendError && result.retryable) {
    await sleep(500);
    result = await attempt();
  }
  if (result instanceof EmailSendError) {
    throw result;
  }
  return result;
}
