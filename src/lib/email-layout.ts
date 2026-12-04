import { escapeHtml, sanitizeHttpUrl, sanitizeRichHtml } from "@/lib/security";

export const EMAIL_URL_VAR_KEYS = new Set([
    "appUrl",
    "loginUrl",
    "accessUrl",
    "actionUrl",
    "ticketsUrl",
    "billingUrl",
    "requestsUrl",
    "manageUrl",
    "renewUrl",
    "profileUrl",
    "approvalsUrl",
    "plexUrl",
]);

export const EMAIL_RICH_HTML_VAR_KEYS = new Set([
    "detailsHtml",
    "customHtml",
    "adminCommentBlock",
    "userNoteBlock",
    "yearlyOptionNote",
    "referralCreditRows",
]);

export type EmailPreviewViewingMode = "light" | "dark" | "outlook-dark";

export function interpolateEmailVariables(
    subjectTemplate: string,
    bodyTemplate: string,
    variables: Record<string, string | number | undefined | null>
): { subject: string; body: string } {
    let subject = subjectTemplate;
    let body = bodyTemplate;

    for (const [key, rawVal] of Object.entries(variables)) {
        const placeholder = `{${key}}`;
        const strVal = rawVal !== undefined && rawVal !== null ? String(rawVal) : "";
        const safeSubjectVal = strVal.replace(/[\r\n]+/g, " ");
        const safeBodyVal = EMAIL_URL_VAR_KEYS.has(key)
            ? escapeHtml(sanitizeHttpUrl(strVal) || strVal)
            : EMAIL_RICH_HTML_VAR_KEYS.has(key)
            ? sanitizeRichHtml(strVal)
            : escapeHtml(strVal);

        subject = subject.split(placeholder).join(safeSubjectVal);
        body = body.split(placeholder).join(safeBodyVal);
    }

    return { subject, body };
}

export function buildDarkModeEmailRules(prefix: string): string {
    const p = prefix ? `${prefix.trim()} ` : "";
    const sel = (...selectors: string[]) => selectors.map((s) => `${p}${s}`).join(", ");
    const styleProp = (prop: string, hex: string, scope = ".email-card ") =>
        `${p}${scope}[style*="${prop}: ${hex}"], ${p}${scope}[style*="${prop}:${hex}"]`;

    return `
        ${sel("body", ".email-preview-root")} { background-color: #0b0c10 !important; color: #e2e8f0 !important; }
        ${sel(".email-card")} { background-color: #13141f !important; border-color: #27273a !important; color: #e2e8f0 !important; }
        ${sel(".email-body-content")} { color: #cbd5e1 !important; }
        ${sel(".email-card h1", ".email-card h2", ".email-card h3", ".email-card h4", ".email-heading")} { color: #f8fafc !important; border-color: #334155 !important; }
        ${sel(".email-card p", ".email-card li", ".email-card td", ".email-card th", ".email-card div", ".email-card span", ".email-card strong", ".email-card b", ".email-card em", ".email-text")} { color: #cbd5e1 !important; }
        ${sel(".email-card strong", ".email-card b")} { color: #f1f5f9 !important; }
        ${sel(".email-card a")} { color: #93c5fd !important; }
        ${sel(".email-muted")} { color: #94a3b8 !important; }
        ${sel(".email-link")} { color: #60a5fa !important; }

        /* Neutral & tinted container boxes */
        ${[
            styleProp("background-color", "#f8fafc"),
            styleProp("background-color", "#f1f5f9"),
            styleProp("background-color", "#e2e8f0"),
            styleProp("background-color", "#ffffff"),
            styleProp("background-color", "#f5f3ff"),
            styleProp("background", "#e2e8f0"),
            styleProp("background", "#f8fafc"),
            styleProp("background", "#eef2ff"),
            styleProp("background", "linear-gradient(135deg, #eef2ff"),
            `${p}.email-box-neutral`,
        ].join(", ")} { background: #1c1f2e !important; background-color: #1c1f2e !important; border-color: #334155 !important; color: #e2e8f0 !important; }

        ${[
            styleProp("background-color", "#f0fdf4"),
            styleProp("background-color", "#dcfce7"),
            `${p}.email-box-green`,
        ].join(", ")} { background-color: #0f291e !important; border-color: #166534 !important; border-left-color: #22c55e !important; color: #dcfce7 !important; }

        ${[
            styleProp("background-color", "#fef2f2"),
            `${p}.email-box-red`,
        ].join(", ")} { background-color: #2c1418 !important; border-color: #7f1d1d !important; color: #fee2e2 !important; }

        ${[
            styleProp("background-color", "#fffbeb"),
            styleProp("background-color", "#fefce8"),
            `${p}.email-box-amber`,
        ].join(", ")} { background-color: #291e0b !important; border-color: #78350f !important; color: #fef3c7 !important; }

        ${[
            styleProp("background-color", "#eff6ff"),
            `${p}.email-box-info`,
        ].join(", ")} { background-color: #132238 !important; border-color: #1e40af !important; color: #dbeafe !important; }

        /* Inline dark/mid text color remapping */
        ${[
            styleProp("color", "#0f172a"),
            styleProp("color", "#1e293b"),
            styleProp("color", "#000000"),
            styleProp("color", "#111827"),
        ].join(", ")} { color: #f8fafc !important; }

        ${[
            styleProp("color", "#334155"),
            styleProp("color", "#475569"),
            styleProp("color", "#64748b"),
        ].join(", ")} { color: #cbd5e1 !important; }

        ${[
            styleProp("color", "#166534"),
            styleProp("color", "#15803d"),
            styleProp("color", "#047857"),
            styleProp("color", "#14532d"),
            `${p}.email-box-green-title`,
            `${p}.email-green-text`,
        ].join(", ")} { color: #4ade80 !important; }

        ${[
            styleProp("color", "#991b1b"),
            styleProp("color", "#dc2626"),
            styleProp("color", "#ef4444"),
            styleProp("color", "#b91c1c"),
            styleProp("color", "#7f1d1d"),
            `${p}.email-red-text`,
            `${p}.email-pre-error`,
        ].join(", ")} { color: #fca5a5 !important; }

        ${[
            styleProp("color", "#92400e"),
            styleProp("color", "#b45309"),
            styleProp("color", "#854d0e"),
            styleProp("color", "#78350f"),
        ].join(", ")} { color: #fcd34d !important; }

        ${[
            styleProp("color", "#4338ca"),
            styleProp("color", "#4f46e5"),
            styleProp("color", "#2563eb"),
            styleProp("color", "#0284c7"),
            styleProp("color", "#0369a1"),
        ].join(", ")} { color: #93c5fd !important; }

        ${[
            styleProp("color", "#5b21b6"),
            styleProp("color", "#7c3aed"),
        ].join(", ")} { color: #c4b5fd !important; }

        /* Code & preformatted blocks */
        ${sel(".email-card code")} { background-color: #1e293b !important; color: #e2e8f0 !important; border: 1px solid #334155 !important; }
        ${sel(".email-code")} { background-color: #14532d !important; color: #dcfce7 !important; border-color: #166534 !important; }
        ${sel(".email-card pre")} { background-color: transparent !important; color: #e2e8f0 !important; }
        ${sel('.email-card [style*="background-color: #fef2f2"] pre', '.email-card [style*="background-color:#fef2f2"] pre', ".email-pre-error")} { color: #fecaca !important; }

        /* CTA buttons */
        ${sel('.email-card a[style*="background-color:"]', '.email-card a[style*="background:"]', ".open-dashboard-btn")} { color: #ffffff !important; }
        ${sel('.email-card a[style*="#e5a00d"]')} { background-color: #e5a00d !important; color: #0f172a !important; }
        ${sel(".open-dashboard-btn")} { background-color: #4f46e5 !important; border: 1px solid rgba(255, 255, 255, 0.2) !important; }

        /* Tables, dividers, safe-sender & footer */
        ${sel(".email-table")} { border-color: #334155 !important; }
        ${sel(".email-table-head")} { background-color: #1e293b !important; color: #f8fafc !important; }
        ${sel(".email-table-cell")} { border-color: #334155 !important; color: #e2e8f0 !important; }
        ${sel(".email-table-highlight")} { background-color: #0f291e !important; }
        ${sel(".email-divider")} { border-top-color: #27273a !important; }
        ${sel(".email-footer-text")} { color: #cbd5e1 !important; }
        ${sel(".email-footer-copyright")} { color: #94a3b8 !important; }
        ${sel(".safe-sender-box")} { background-color: #1a1c29 !important; border-color: #27273a !important; border-left-color: #6366f1 !important; color: #cbd5e1 !important; }
        ${sel(".safe-sender-title")} { color: #f1f5f9 !important; }
    `.trim();
}

/**
 * Standard Responsive Cross-Platform Email Container Layout
 */
export function wrapInPortalarrEmailLayout(options: {
    title: string;
    contentHtml: string;
    previewText?: string;
    appUrl?: string;
    portalName?: string;
    serverName?: string;
    actionButton?: { text: string; url: string; color?: string };
}): string {
    const appUrl = sanitizeHttpUrl(options.appUrl) || options.appUrl || "https://home.domshomelab.com";
    const profileUrl = `${appUrl.replace(/\/+$/, "")}/profile`;
    const portalName = options.portalName || "DomsHomeLab";
    const serverName = options.serverName || "d281knilb";
    const currentYear = new Date().getFullYear();
    const portalHeader = portalName.toLowerCase() === "domshomelab"
        ? `DOMS<span style="color: #818cf8;">HOMELAB</span>`
        : escapeHtml(portalName.toUpperCase());

    const safeTitle = escapeHtml(options.title);
    const safePreviewText = options.previewText?.trim() ? escapeHtml(options.previewText.trim()) : "";
    const safeActionUrl = options.actionButton ? (sanitizeHttpUrl(options.actionButton.url) || options.actionButton.url) : "";

    return `
<!DOCTYPE html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
    <meta charset="utf-8">
    <meta http-equiv="X-UA-Compatible" content="IE=edge">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta name="x-apple-disable-message-reformatting">
    <meta name="format-detection" content="telephone=no,address=no,email=no,date=no,url=no">
    <meta name="color-scheme" content="light dark">
    <meta name="supported-color-schemes" content="light dark">
    <title>${safeTitle}</title>
    <!--[if mso]>
    <noscript>
        <xml>
            <o:OfficeDocumentSettings>
                <o:AllowPNG/>
                <o:PixelsPerInch>96</o:PixelsPerInch>
            </o:OfficeDocumentSettings>
        </xml>
    </noscript>
    <![endif]-->
    <style>
        :root {
            color-scheme: light dark;
            supported-color-schemes: light dark;
        }
        html, body {
            margin: 0 !important;
            padding: 0 !important;
            width: 100% !important;
            -webkit-text-size-adjust: 100%;
            -ms-text-size-adjust: 100%;
        }
        table, td {
            mso-table-lspace: 0pt;
            mso-table-rspace: 0pt;
        }
        .email-card pre, .email-card code {
            max-width: 100%;
            overflow-wrap: anywhere;
            word-break: break-word;
        }
        @media (prefers-color-scheme: dark) {
            ${buildDarkModeEmailRules("")}
        }
        ${buildDarkModeEmailRules("[data-ogsc]")}
        ${buildDarkModeEmailRules("[data-ogsb]")}
        @media (prefers-color-scheme: light) {
            body { background-color: #f1f5f9 !important; color: #1e293b !important; }
            .email-card { background-color: #ffffff !important; border-color: #e2e8f0 !important; color: #1e293b !important; }
            .email-footer-text { color: #475569 !important; }
            .email-footer-copyright { color: #475569 !important; }
            .open-dashboard-btn { background-color: #4f46e5 !important; color: #ffffff !important; }
        }
        @media only screen and (max-width: 600px) {
            .email-wrapper { padding: 14px 8px !important; }
            .email-card { padding: 20px 14px !important; }
            .recap-kv-row, .recap-kv-label, .recap-kv-value,
            .email-kv-row, .email-kv-label, .email-kv-value { display: block !important; width: 100% !important; box-sizing: border-box !important; }
            .recap-kv-label, .email-kv-label { padding: 4px 0 2px 0 !important; }
            .recap-kv-value, .email-kv-value { padding: 0 0 10px 0 !important; }
            .email-table th, .email-table td { padding: 7px 6px !important; font-size: 12px !important; }
            .email-cta-btn { padding: 11px 14px !important; font-size: 13px !important; width: 100% !important; text-align: center !important; }
        }
    </style>
</head>
<body class="email-preview-root" bgcolor="#f1f5f9" style="margin: 0; padding: 0; background-color: #f1f5f9; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; -webkit-font-smoothing: antialiased; color: #1e293b;">
    ${safePreviewText ? `
    <div class="email-preheader" style="display: none; font-size: 1px; color: #f1f5f9; line-height: 1px; max-height: 0px; max-width: 0px; opacity: 0; overflow: hidden; mso-hide: all;">
        ${safePreviewText}&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;
    </div>
    ` : ""}
    <!--[if mso]>
    <table role="presentation" width="600" align="center" cellpadding="0" cellspacing="0" border="0" style="width:600px;">
    <tr>
    <td style="padding: 24px 12px;">
    <![endif]-->
    <div class="email-wrapper" style="max-width: 600px; width: 100%; margin: 0 auto; padding: 32px 16px; box-sizing: border-box;">
        <!-- Header Banner (solid background-color fallback before gradient for Outlook Desktop) -->
        <div style="background-color: #0f172a; background: linear-gradient(135deg, #1e1b4b 0%, #0f172a 100%); border-radius: 12px 12px 0 0; padding: 24px; border: 1px solid #334155; border-bottom: none; text-align: center; box-sizing: border-box;">
            <div style="text-align: center;">
                <span style="font-size: 24px; font-weight: 800; letter-spacing: -0.5px; color: #ffffff;">
                    ${portalHeader}
                </span>
            </div>
            <div style="font-size: 11px; color: #cbd5e1; letter-spacing: 1px; text-transform: uppercase; margin-top: 4px;">
                ${escapeHtml(serverName)} Media Server &amp; Dashboard
            </div>
        </div>

        <!-- Main Card Body -->
        <div class="email-card" style="background-color: #ffffff; padding: 32px 28px; border-radius: 0 0 12px 12px; border: 1px solid #e2e8f0; border-top: none; box-shadow: 0 10px 25px -5px rgba(0, 0, 0, 0.15); box-sizing: border-box; word-break: break-word; overflow-wrap: anywhere;">
            <div class="email-body-content" style="font-size: 15px; line-height: 1.65; color: #334155; word-break: break-word; overflow-wrap: anywhere;">
                ${options.contentHtml}
            </div>

            ${options.actionButton ? `
                <div style="text-align: center; margin: 32px 0 16px 0;">
                    <a href="${escapeHtml(safeActionUrl)}" style="background-color: ${options.actionButton.color || "#4f46e5"}; color: #ffffff !important; padding: 12px 28px; text-decoration: none; border-radius: 8px; font-weight: 700; font-size: 14px; display: inline-block;">
                        ${escapeHtml(options.actionButton.text)}
                    </a>
                </div>
            ` : ""}

            <!-- Safe Sender & Preferences Footer -->
            <div class="safe-sender-box" style="margin: 28px 0 16px 0; padding: 14px 16px; background-color: #f8fafc; border: 1px solid #e2e8f0; border-left: 4px solid #6366f1; border-radius: 8px; font-size: 12px; line-height: 1.55; color: #475569;">
                <div class="safe-sender-title" style="font-weight: 700; color: #1e293b; margin-bottom: 4px;">
                    <span>Email Delivery &amp; Preferences:</span>
                </div>
                <div style="margin: 0 0 6px 0;">
                    Please mark this email as <strong>not spam</strong> (or add <strong>domshomelab.com</strong> to your contacts) so you don&rsquo;t miss any important emails.
                </div>
                <div style="margin: 0;">
                    Access your <a href="${escapeHtml(profileUrl)}" class="email-link" style="color: #4f46e5; font-weight: 600; text-decoration: underline;">Account Settings</a> to customize which emails you receive. Have another email address you want these sent to? <a href="${escapeHtml(profileUrl)}" class="email-link" style="color: #4f46e5; font-weight: 600; text-decoration: underline;">Add it here</a>.
                </div>
            </div>

            <hr class="email-divider" style="border: 0; border-top: 1px solid #e2e8f0; margin: 24px 0 20px 0;" />

            <!-- Footer -->
            <div style="text-align: center; font-size: 12px; line-height: 1.6;">
                <p class="email-footer-text" style="margin: 0 0 10px 0; font-weight: 600; color: #475569;">
                    ${escapeHtml(portalName)} &bull; ${escapeHtml(serverName)} Media Server
                </p>
                ${!options.actionButton && !options.contentHtml.includes("Open Dashboard") && !options.contentHtml.includes("open-dashboard-btn") && !options.contentHtml.includes("email-cta-btn") ? `
                <div style="margin: 8px 0 12px 0;">
                    <a href="${escapeHtml(appUrl)}" class="open-dashboard-btn" style="background-color: #4f46e5; color: #ffffff !important; text-decoration: none; font-weight: 700; font-size: 12px; padding: 8px 18px; border-radius: 6px; display: inline-block;">
                        Open Dashboard &rarr;
                    </a>
                </div>
                ` : ""}
                <p class="email-footer-copyright" style="margin: 8px 0 0 0; font-size: 11px; color: #475569;">
                    &copy; ${currentYear} ${escapeHtml(portalName)}. All rights reserved.
                </p>
            </div>
        </div>
    </div>
    <!--[if mso]>
    </td>
    </tr>
    </table>
    <![endif]-->
</body>
</html>
    `.trim();
}

/**
 * Prepares a sanitized HTML document for an isolated preview iframe under a chosen viewing style.
 */
export function buildPreviewEmailHtml(
    rawHtml: string,
    mode: EmailPreviewViewingMode,
    fallbackTitle = "Email Preview"
): string {
    const safeHtml = sanitizeRichHtml(rawHtml || "");
    const isFullDoc = /<html[\s>]/i.test(safeHtml) || /<!DOCTYPE/i.test(safeHtml);
    let doc = isFullDoc
        ? safeHtml
        : wrapInPortalarrEmailLayout({
              title: fallbackTitle,
              contentHtml: safeHtml,
          });

    // Make links inside preview open safely in a new tab instead of navigating inside the iframe
    doc = doc.replace(/<head([^>]*)>/i, `<head$1><base target="_blank" rel="noopener noreferrer" />`);

    if (mode === "light") {
        // Prevent OS dark mode from overriding the Light Mode preview
        doc = doc
            .replace(/@media\s*\(\s*prefers-color-scheme\s*:\s*dark\s*\)/gi, "@media not all")
            .replace(/<meta[^>]*name=["']color-scheme["'][^>]*>/gi, '<meta name="color-scheme" content="light">')
            .replace(/<meta[^>]*name=["']supported-color-schemes["'][^>]*>/gi, '<meta name="supported-color-schemes" content="light">');

        const lightReset = `<style>
            :root { color-scheme: light !important; }
            html, body { background-color: #f1f5f9 !important; color: #1e293b !important; }
            .email-card { background-color: #ffffff !important; border-color: #e2e8f0 !important; color: #1e293b !important; }
        </style>`;
        doc = /<\/head>/i.test(doc) ? doc.replace(/<\/head>/i, `${lightReset}</head>`) : `${lightReset}${doc}`;
        return doc;
    }

    if (mode === "outlook-dark") {
        doc = doc
            .replace(/@media\s*\(\s*prefers-color-scheme\s*:\s*dark\s*\)/gi, "@media not all")
            .replace(/@media\s*\(\s*prefers-color-scheme\s*:\s*light\s*\)/gi, "@media not all")
            .replace(/<html\b([^>]*)>/i, `<html$1 data-ogsc="1" data-ogsb="1">`)
            .replace(/<body\b([^>]*)>/i, `<body$1 data-ogsc="1" data-ogsb="1">`);

        const ogscStyle = `<style>
            :root { color-scheme: dark !important; }
            ${buildDarkModeEmailRules("[data-ogsc]")}
        </style>`;
        doc = /<\/head>/i.test(doc) ? doc.replace(/<\/head>/i, `${ogscStyle}</head>`) : `${ogscStyle}${doc}`;
        return doc;
    }

    // mode === "dark"
    doc = doc
        .replace(/@media\s*\(\s*prefers-color-scheme\s*:\s*light\s*\)/gi, "@media not all")
        .replace(/<html\b([^>]*)>/i, `<html$1 class="force-email-dark">`);

    const darkForceStyle = `<style>
        :root { color-scheme: dark !important; }
        ${buildDarkModeEmailRules("html.force-email-dark")}
    </style>`;
    doc = /<\/head>/i.test(doc) ? doc.replace(/<\/head>/i, `${darkForceStyle}</head>`) : `${darkForceStyle}${doc}`;
    return doc;
}
