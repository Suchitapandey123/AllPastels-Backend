import { getEnv } from "../../config/env";
import { splitForAuthKey } from "../../utils/phone";

export type AuthKeySendResult = { ok: boolean; status: number };

export type AuthKeySender = (
  e164: string,
  templateId: string,
  values: string[]
) => Promise<AuthKeySendResult>;

let override: AuthKeySender | null = null;

export function setAuthKeySenderForTests(fn: AuthKeySender | null): void {
  override = fn;
}

function normalizeResult(r: unknown): AuthKeySendResult {
  if (typeof r === "boolean") {
    return { ok: r, status: r ? 200 : 0 };
  }
  if (r && typeof r === "object") {
    const o = r as Record<string, unknown>;
    const ok = o.ok === true;
    const status = typeof o.status === "number" ? o.status : ok ? 200 : 0;
    return { ok, status };
  }
  return { ok: false, status: 0 };
}

export async function sendAuthKeyTemplate(
  e164: string,
  templateId: string,
  values: string[]
): Promise<AuthKeySendResult> {
  if (override) {
    try {
      const r = await override(e164, templateId, values);
      return normalizeResult(r);
    } catch {
      return { ok: false, status: 0 };
    }
  }

  const env = getEnv();
  const apiKey = env.AUTHKEY_API_KEY;
  const split = splitForAuthKey(e164);
  if (!apiKey || !split) {
    return { ok: false, status: 0 };
  }

  const bodyValues: Record<string, string> = {};
  values.forEach((v, i) => {
    bodyValues[String(i + 1)] = v;
  });

  const body = {
    country_code: split.countryCode,
    mobile: split.mobile,
    wid: templateId,
    bodyValues,
  };

  try {
    const res = await fetch("https://console.authkey.io/restapi/requestjson.php", {
      method: "POST",
      headers: {
        Authorization: `Basic ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    return { ok: res.ok, status: res.status };
  } catch {
    return { ok: false, status: 0 };
  }
}
