/**
 * Shared visual theme for every MTL Ledger email.
 *
 * Mirrors the web design tokens in `src/app/globals.css`: obsidian graphite
 * surfaces, hairline borders, brass as the single brand signal, and the same
 * MTL monogram used by the tab icon and launcher icon. Email clients do not
 * support CSS variables reliably, so the values are inlined here.
 */

export const EMAIL_COLORS = {
  background: '#08090c',
  surface: '#0e1015',
  surfaceLight: '#151820',
  border: '#22262f',
  borderStrong: '#2f3542',
  foreground: '#e9ecf1',
  body: '#c8cbd2',
  muted: '#98a1b0',
  faint: '#6f747d',
  primary: '#d5a44e',
  primaryLight: '#e7bd72',
  ink: '#120d04',
} as const

export const EMAIL_FONT =
  "-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif"

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** Outer page + graphite card with the brass top rule. */
export function emailShellOpenHtml(): string {
  return `<!doctype html>
<html>
  <body style="margin:0;padding:0;background:${EMAIL_COLORS.background};font-family:${EMAIL_FONT};">
    <div style="width:100%;padding:24px 12px;box-sizing:border-box;">
      <div style="max-width:560px;margin:0 auto;padding:28px 26px;background:${EMAIL_COLORS.surface};border:1px solid ${EMAIL_COLORS.border};border-top:3px solid ${EMAIL_COLORS.primary};border-radius:14px;color:${EMAIL_COLORS.foreground};box-sizing:border-box;font-family:${EMAIL_FONT};">
`
}

export function emailShellCloseHtml(): string {
  return `      </div>
    </div>
  </body>
</html>`
}

/**
 * Logo + wordmark on the left and the email type on the right. The logo is
 * attached inline with a CID so it loads without a remote request; the text
 * wordmark stays visible when images are blocked.
 */
export function brandHeaderHtml(appUrl: string, label: string): string {
  const base = appUrl.replace(/\/+$/, '')
  const link = escapeHtml(base)
  const alt = escapeHtml('MTL Ledger')
  return `      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;margin:0 0 24px;">
        <tr>
          <td style="padding:0 0 16px;border-bottom:1px solid ${EMAIL_COLORS.border};vertical-align:middle;">
            <a href="${link}" style="text-decoration:none;display:inline-block;">
              <img src="cid:mtl-ledger-logo" width="44" height="44" alt="${alt}" style="display:inline-block;vertical-align:middle;border:0;border-radius:9px;background:#0b0d10;" />
              <span style="display:inline-block;vertical-align:middle;margin-left:10px;font-family:${EMAIL_FONT};font-size:18px;font-weight:700;letter-spacing:-0.02em;color:${EMAIL_COLORS.foreground};">MTL Ledger</span>
            </a>
          </td>
          <td align="right" style="padding:0 0 16px;border-bottom:1px solid ${EMAIL_COLORS.border};vertical-align:middle;font-family:${EMAIL_FONT};font-size:10px;font-weight:700;letter-spacing:0.14em;text-transform:uppercase;color:${EMAIL_COLORS.primary};">${escapeHtml(label)}</td>
        </tr>
      </table>`
}

export function brandSignoffHtml(): string {
  return `      <p style="margin:22px 0 18px;font-family:${EMAIL_FONT};font-size:14px;line-height:1.6;color:${EMAIL_COLORS.body};">
        <span style="display:block;color:${EMAIL_COLORS.primaryLight};font-weight:600;letter-spacing:0.04em;">Track. Analyze. Improve.</span>
        <span style="display:block;color:${EMAIL_COLORS.muted};">— The MTL Ledger team</span>
      </p>`
}
