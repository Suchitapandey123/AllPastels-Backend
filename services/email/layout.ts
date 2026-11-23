import { getEnv } from "../../config/env";

export type EmailCta = { label: string; url: string };

export function escapeHtml(value: unknown): string {
  return String(value === undefined || value === null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function supportEmail(): string {
  const env = getEnv();
  return env.SUPPORT_EMAIL || env.TRAFFSITE_FROM || "support@allpastels.com";
}

function supportPhone(): string {
  return getEnv().SUPPORT_PHONE || "";
}

function socialEntries(): Array<{ label: string; slug: string; url: string }> {
  const env = getEnv();
  const out: Array<{ label: string; slug: string; url: string }> = [];
  if (env.SOCIAL_INSTAGRAM_URL) out.push({ label: "Instagram", slug: "instagram", url: env.SOCIAL_INSTAGRAM_URL });
  if (env.SOCIAL_FACEBOOK_URL) out.push({ label: "Facebook", slug: "facebook", url: env.SOCIAL_FACEBOOK_URL });
  if (env.SOCIAL_PINTEREST_URL) out.push({ label: "Pinterest", slug: "pinterest", url: env.SOCIAL_PINTEREST_URL });
  return out;
}

export function renderEmail(o: { preheader?: string; title: string; subtitleHtml?: string; bodyHtml: string; cta?: EmailCta }): string {
  const env = getEnv();
  const logoUrlValue = env.EMAIL_LOGO_URL || "";
  const useLogoImage = Boolean(logoUrlValue) && !/\.svg$/i.test(logoUrlValue);

  const headerLogo = useLogoImage
    ? `<img src="${escapeHtml(logoUrlValue)}" alt="AllPastels" height="36" style="height:36px;max-width:220px;display:inline-block;" />`
    : `<span style="color:#fff8ef;font-size:26px;letter-spacing:1px;font-family:Georgia,serif;">AllPastels</span>`;

  const preheaderDiv = o.preheader
    ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(o.preheader)}</div>`
    : "";

  const ctaHtml = o.cta
    ? `<div style="margin-top:26px;text-align:center;"><a href="${escapeHtml(o.cta.url)}" style="display:inline-block;background:#dc7954;color:#fff8ef;text-decoration:none;padding:12px 24px;font-size:13px;font-weight:bold;letter-spacing:0.5px;">${escapeHtml(o.cta.label)}</a></div>`
    : "";

  const socials = socialEntries();
  const iconBase = (env.EMAIL_ICON_BASE_URL || "").replace(/\/+$/, "");
  let socialRow = "";
  if (socials.length > 0) {
    const links = socials.map((s) => {
      if (iconBase) {
        return `<a href="${escapeHtml(s.url)}"><img src="${escapeHtml(`${iconBase}/${s.slug}.png`)}" alt="${escapeHtml(s.label)}" width="24" height="24" style="display:inline-block;border:0;"></a>`;
      }
      return `<a href="${escapeHtml(s.url)}" style="font-size:12px;color:#dc7954;text-decoration:none;">${escapeHtml(s.label)}</a>`;
    });
    socialRow = `<p style="margin:6px 0 0;font-size:12px;color:#51613a;">${links.join('<span style="display:inline-block;width:10px;"></span>')}</p>`;
  }

  const phone = supportPhone();
  const support = supportEmail();
  const year = new Date().getFullYear();

  return `<!doctype html>
<html lang="en">
  <body style="margin:0;padding:0;background:#f3f6f0;color:#29301d;font-family:Arial,Helvetica,sans-serif;">
    ${preheaderDiv}
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f6f0;padding:24px 12px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:640px;background:#fff8ef;border:1px solid #dce3d1;">
            <tr>
              <td style="background:#29301d;padding:24px 28px;text-align:center;">
                ${headerLogo}
                <div style="color:#c5d1b3;font-size:11px;letter-spacing:2px;text-transform:uppercase;margin-top:8px;">Everyday, elevated.</div>
              </td>
            </tr>
            <tr>
              <td style="padding:32px 28px 12px;">
                <h1 style="margin:0 0 8px;font-family:Georgia,serif;font-size:28px;font-weight:400;color:#29301d;">${escapeHtml(o.title)}</h1>
                ${
                  o.subtitleHtml
                    ? `<p style="margin:0 0 18px;font-size:14px;line-height:1.6;color:#51613a;">${o.subtitleHtml}</p>`
                    : ""
                }
              </td>
            </tr>
            <tr>
              <td style="padding:0 28px 36px;">${o.bodyHtml}${ctaHtml}</td>
            </tr>
            <tr>
              <td style="background:#f3f6f0;border-top:1px solid #dce3d1;padding:20px 28px;text-align:center;">
                <p style="margin:0 0 6px;font-size:12px;color:#51613a;">Need help? Email <a href="mailto:${escapeHtml(support)}" style="color:#dc7954;text-decoration:none;">${escapeHtml(support)}</a>${phone ? ` or call ${escapeHtml(phone)}` : ""}.</p>
                ${socialRow}
                <p style="margin:6px 0 0;font-size:11px;color:#7a9157;">&copy; ${year} AllPastels. All rights reserved.</p>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;
}

export function renderText(o: { greeting?: string; lines: string[]; cta?: EmailCta }): string {
  const env = getEnv();
  const support = env.SUPPORT_EMAIL || env.TRAFFSITE_FROM || "support@allpastels.com";
  const phone = env.SUPPORT_PHONE || "";
  const socials = socialEntries();

  let text = "";
  if (o.greeting) text += `${o.greeting}\n\n`;
  text += o.lines.join("\n");
  if (o.cta) text += `\n\n${o.cta.label}: ${o.cta.url}`;

  text += `\n\n—\nNeed help? Email ${support}${phone ? ` or call ${phone}` : ""}.`;
  for (const s of socials) {
    text += `\n${s.label}: ${s.url}`;
  }
  text += `\nAllPastels`;

  return text;
}