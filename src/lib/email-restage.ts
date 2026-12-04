import prisma from "@/lib/prisma";
import { logger } from "@/lib/logger";
import { getAppUrl } from "@/lib/app-url";
import { escapeHtml } from "@/lib/security";
import {
    renderEmailTemplate,
    buildRenewalSavingsVars,
    getDefaultEmailTemplate,
    resolveSenderAddress,
    resolveEmailProviderConfig,
} from "@/lib/email-templates";
import {
    calculateUserRenewalSummary,
    formatReferralDiscountText,
    buildReferralCreditEmailRows,
} from "@/lib/referral-rewards";
import { getSubscriptionDaysRemaining } from "@/lib/subscription-reminders";

function decodeBasicHtmlEntities(input: string): string {
    return input
        .replace(/&amp;/gi, "&")
        .replace(/&lt;/gi, "<")
        .replace(/&gt;/gi, ">")
        .replace(/&quot;/gi, '"')
        .replace(/&#39;/gi, "'")
        .replace(/&nbsp;/gi, " ");
}

function stripHtmlTags(input: string): string {
    return decodeBasicHtmlEntities(input.replace(/<[^>]+>/g, " "))
        .replace(/\s+/g, " ")
        .trim();
}

/**
 * Extracts normalized label -> value pairs from Portalarr's 2-column HTML recap tables.
 */
export function extractKvTableFromHtml(html: string): Record<string, string> {
    const out: Record<string, string> = {};
    if (!html) return out;

    const rowRegex = /<tr[^>]*>[\s\S]*?<td[^>]*>([\s\S]*?)<\/td>[\s\S]*?<td[^>]*>([\s\S]*?)<\/td>[\s\S]*?<\/tr>/gi;
    let match: RegExpExecArray | null;
    while ((match = rowRegex.exec(html)) !== null) {
        const rawLabel = stripHtmlTags(match[1]).replace(/:+$/, "").trim().toLowerCase();
        const rawValue = stripHtmlTags(match[2]).trim();
        if (rawLabel) {
            out[rawLabel] = rawValue;
        }
    }
    return out;
}

function extractGreetingUsername(html: string): string {
    if (!html) return "";
    const match = html.match(/Hi\s+(?:<strong[^>]*>)?([^<,]+)(?:<\/strong>)?\s*,/i);
    return match ? decodeBasicHtmlEntities(match[1]).trim() : "";
}

function cleanLegacyPayerDisplay(raw: string): string {
    const cleaned = (raw || "")
        .replace(/\(\s*\)/g, "")
        .replace(/\s+/g, " ")
        .trim();
    return cleaned || "Unknown";
}

function deriveSenderParts(payerDisplay: string): { senderName: string; senderHandle: string } {
    const parenMatch = payerDisplay.match(/^(.+?)\s*\(([^)]+)\)\s*$/);
    if (parenMatch) {
        return {
            senderName: parenMatch[1].trim() || "Unknown",
            senderHandle: parenMatch[2].trim(),
        };
    }
    return {
        senderName: payerDisplay || "Unknown",
        senderHandle: "",
    };
}

export interface RestageApprovalEmailResult {
    success: boolean;
    mode?: "UPDATED_PENDING" | "RESTAGED_NEW";
    approval?: any;
    message?: string;
    error?: string;
}

/**
 * Re-renders a staged or previously queued approval email using the latest template
 * in DB/code, preserving or reconstructing template variables.
 * - For PENDING approvals: updates payload and title atomically in place.
 * - For APPROVED/REJECTED approvals: creates a fresh PENDING copy in the Approval Queue.
 */
export async function restageApprovalEmail(
    approvalId: string,
    actorUsername: string
): Promise<RestageApprovalEmailResult> {
    try {
        const approvalInclude = {
            user: {
                select: {
                    id: true,
                    username: true,
                    email: true,
                    status: true,
                    role: true,
                    kindleEmail: true,
                    membershipTier: true,
                    accountCredit: true,
                    subscriptionEndsAt: true,
                    trialEndsAt: true,
                    subscriptionCadence: true,
                    referrals: {
                        select: {
                            id: true,
                            username: true,
                            name: true,
                            status: true,
                            convertedAt: true,
                        },
                    },
                },
            },
        };

        const approval = await prisma.adminApproval.findUnique({
            where: { id: approvalId },
            include: approvalInclude,
        });

        if (!approval) {
            return { success: false, error: "Approval request not found." };
        }
        if (approval.type !== "EMAIL") {
            return { success: false, error: "Only outgoing email approvals can be re-rendered." };
        }

        let payload: any;
        try {
            payload = JSON.parse(approval.payload);
        } catch {
            return { success: false, error: "Invalid approval payload format." };
        }

        const templateId = typeof payload.templateId === "string" ? payload.templateId.trim() : "";
        if (!templateId || templateId === "manual_email" || templateId === "broadcast") {
            return {
                success: false,
                error: "Custom or manual emails without a template cannot be automatically re-rendered.",
            };
        }

        const defaultDef = getDefaultEmailTemplate(templateId);
        const customTemplate = await prisma.emailTemplate
            .findUnique({ where: { id: templateId } })
            .catch(() => null);
        if (!defaultDef && !customTemplate) {
            return { success: false, error: `Unknown email template "${templateId}".` };
        }

        const primaryEmailRaw = Array.isArray(payload.to) ? payload.to[0] : payload.to;
        const primaryEmail = (primaryEmailRaw || approval.targetEmail || "").trim();
        const targetUsernameHint = (payload.targetUser || approval.targetUser || "").trim();

        let targetUser: any = approval.user || null;
        if (!targetUser && approval.userId) {
            targetUser = await prisma.user
                .findUnique({
                    where: { id: approval.userId },
                    include: {
                        referrals: {
                            select: { id: true, username: true, name: true, status: true, convertedAt: true },
                        },
                    },
                })
                .catch(() => null);
        }
        if (!targetUser && targetUsernameHint && targetUsernameHint.toLowerCase() !== "admin") {
            targetUser = await prisma.user
                .findFirst({
                    where: { username: targetUsernameHint },
                    include: {
                        referrals: {
                            select: { id: true, username: true, name: true, status: true, convertedAt: true },
                        },
                    },
                })
                .catch(() => null);
        }
        if (!targetUser && primaryEmail) {
            targetUser = await prisma.user
                .findFirst({
                    where: {
                        OR: [
                            { email: primaryEmail.toLowerCase() },
                            { plexEmail: primaryEmail.toLowerCase() },
                        ],
                    },
                    include: {
                        referrals: {
                            select: { id: true, username: true, name: true, status: true, convertedAt: true },
                        },
                    },
                })
                .catch(() => null);
        }

        const settings = await prisma.settings.findFirst({ where: { id: "global" } }).catch(() => null);
        const appUrl = await getAppUrl();
        const savedVars: Record<string, string> | undefined =
            payload.templateVariables && typeof payload.templateVariables === "object"
                ? { ...payload.templateVariables }
                : undefined;
        let resolvedRenderOptions =
            payload.renderOptions && typeof payload.renderOptions === "object"
                ? { ...payload.renderOptions }
                : undefined;

        const existingHtml = typeof payload.html === "string" ? payload.html : "";
        let resolvedVariables: Record<string, string> | null = null;

        if (
            templateId === "subscription_renewal_reminder_yearly" ||
            templateId === "subscription_renewal_reminder_monthly"
        ) {
            const isYearly = templateId === "subscription_renewal_reminder_yearly";
            const htmlDaysMatch = existingHtml.match(/(\d+)\s+days?\s+remaining/i)?.[1] || "";

            if (targetUser) {
                const isTier2 = targetUser.membershipTier === "TIER_2_VIP";
                const yearlyPrice = isTier2 ? (settings?.tier2YearlyPrice || 240) : (settings?.yearlyPrice || 180);
                const monthlyPrice = isTier2 ? (settings?.tier2MonthlyPrice || 25) : (settings?.monthlyPrice || 17.50);

                const summary = calculateUserRenewalSummary({
                    user: targetUser,
                    yearlyPrice,
                    monthlyPrice,
                });

                const renewalDateStr = summary.expirationDateFormatted || "Upcoming Renewal";
                const referralDiscountText = formatReferralDiscountText(summary);
                const monthlyAlternativeText = summary.delayedMonthlyStartDate
                    ? `$${monthlyPrice.toFixed(2)}/month starting ${summary.delayedMonthlyStartDate}`
                    : `$${monthlyPrice.toFixed(2)}/month starting ${renewalDateStr}`;
                const existingCredit = Math.max(0, Number(targetUser.accountCredit || 0));
                const netYearlyDue = Math.max(0, summary.discountedYearlyPrice - existingCredit);
                const netMonthlyDue = Math.max(0, monthlyPrice - existingCredit);
                const effectiveAmountDue = isYearly ? netYearlyDue : netMonthlyDue;
                const amountDueStr = `$${effectiveAmountDue.toFixed(2)}`;
                const referralCreditRows = isYearly ? buildReferralCreditEmailRows(summary, amountDueStr) : "";
                const daysRemainingVal = targetUser.subscriptionEndsAt
                    ? String(Math.max(1, getSubscriptionDaysRemaining(new Date(targetUser.subscriptionEndsAt), new Date())))
                    : (savedVars?.daysRemaining || htmlDaysMatch || (isYearly ? "30" : "3"));

                resolvedVariables = {
                    username: targetUser.username,
                    daysRemaining: daysRemainingVal,
                    renewalDate: renewalDateStr,
                    basePrice: isYearly ? `$${yearlyPrice.toFixed(2)} / year` : `$${monthlyPrice.toFixed(2)} / month`,
                    ...buildRenewalSavingsVars(yearlyPrice, monthlyPrice),
                    referralDiscountText,
                    amountDue: amountDueStr,
                    referralCreditRows,
                    monthlyAlternativeText,
                    referralNoticeDetails: summary.reminderNoticeText,
                    paymentMemo: targetUser.username,
                    billingUrl: `${appUrl}/profile`,
                    appUrl,
                };
            } else if (savedVars) {
                const refreshed = { ...savedVars };
                if (
                    typeof refreshed.referralCreditRows === "string" &&
                    refreshed.referralCreditRows.includes("No active referral credits")
                ) {
                    refreshed.referralCreditRows = "";
                }
                if (!refreshed.paymentMemo) {
                    refreshed.paymentMemo = refreshed.username || targetUsernameHint;
                }
                if (!refreshed.billingUrl) {
                    refreshed.billingUrl = `${appUrl}/profile`;
                }
                if (!refreshed.appUrl) {
                    refreshed.appUrl = appUrl;
                }
                resolvedVariables = refreshed;
            } else {
                const kv = extractKvTableFromHtml(existingHtml);
                const username =
                    targetUsernameHint || extractGreetingUsername(existingHtml) || "Member";
                const basePrice = kv["annual membership rate"] || kv["monthly membership rate"] || "";
                const renewalDate = kv["renewal expiration date"] || kv["renewal date"] || "";
                const monthlyAlternativeText = kv["switch to monthly"] || "";
                const paymentMemo = kv["payment note / memo"] || kv["reconciliation memo"] || username;
                const rawReferralRewards = kv["referral rewards earned"] || "";
                const hasRealReferralCredit =
                    Boolean(rawReferralRewards) &&
                    !rawReferralRewards.toLowerCase().includes("no active referral credits");
                const amountDue =
                    kv["net amount due"] ||
                    kv["amount due"] ||
                    basePrice.replace(/\s*\/\s*(year|month)$/i, "").trim();

                if (!basePrice || !renewalDate || !amountDue) {
                    return {
                        success: false,
                        error: `Could not reconstruct required fields from older "${templateId}" email HTML.`,
                    };
                }

                const referralCreditRows =
                    isYearly && hasRealReferralCredit
                        ? `        <tr class="recap-kv-row">
            <td class="recap-kv-label" style="padding: 6px 0; font-weight: bold; color: #475569;">Referral Rewards Earned:</td>
            <td class="recap-kv-value" style="padding: 6px 0; color: #15803d; font-weight: 700;">${escapeHtml(rawReferralRewards)}</td>
        </tr>
        <tr class="recap-kv-row">
            <td class="recap-kv-label" style="padding: 6px 0; font-weight: bold; color: #475569;">Net Amount Due:</td>
            <td class="recap-kv-value" style="padding: 6px 0; color: #15803d; font-weight: 800; font-size: 16px;">${escapeHtml(amountDue)}</td>
        </tr>`
                        : "";

                const fallbackYearly = settings?.yearlyPrice || 180;
                const fallbackMonthly = settings?.monthlyPrice || 17.50;
                resolvedVariables = {
                    username,
                    daysRemaining: htmlDaysMatch || (isYearly ? "30" : "3"),
                    renewalDate,
                    basePrice,
                    ...buildRenewalSavingsVars(fallbackYearly, fallbackMonthly),
                    referralDiscountText: hasRealReferralCredit ? rawReferralRewards : "$0.00",
                    amountDue,
                    referralCreditRows,
                    monthlyAlternativeText,
                    referralNoticeDetails: "",
                    paymentMemo,
                    billingUrl: `${appUrl}/profile`,
                    appUrl,
                };
            }
        } else if (savedVars) {
            const nextVars = { ...savedVars };
            if (templateId === "admin_payment_received") {
                const candidatePayer =
                    nextVars.payerDisplay ||
                    [nextVars.senderName || "Unknown", nextVars.senderHandle ? `(${nextVars.senderHandle})` : ""]
                        .filter(Boolean)
                        .join(" ");
                if (!nextVars.payerDisplay || /\(\s*\)/.test(nextVars.payerDisplay)) {
                    nextVars.payerDisplay = cleanLegacyPayerDisplay(candidatePayer);
                }
            }
            resolvedVariables = nextVars;
        } else if (templateId === "payment_received") {
            const kv = extractKvTableFromHtml(existingHtml);
            const username = targetUser?.username || targetUsernameHint || extractGreetingUsername(existingHtml);
            const email = targetUser?.email || primaryEmail;
            let amount = kv["amount received"] || "";
            let provider = kv["payment method"] || "";
            let paymentDate = kv["date received"] || "";
            let periodGranted = kv["period granted"] || "";
            const validUntil = kv["active until"] || "";
            let transactionId = kv["transaction ref"] || "";

            if (!amount || !provider || !paymentDate || !transactionId) {
                const tx = transactionId && transactionId !== "N/A"
                    ? await prisma.paymentTransaction
                          .findFirst({ where: { externalTxId: transactionId }, orderBy: { emailDate: "desc" } })
                          .catch(() => null)
                    : targetUser?.id
                    ? await prisma.paymentTransaction
                          .findFirst({ where: { matchedUserId: targetUser.id }, orderBy: { emailDate: "desc" } })
                          .catch(() => null)
                    : null;
                if (tx) {
                    if (!amount && typeof tx.amount === "number") amount = `$${tx.amount.toFixed(2)}`;
                    if (!provider && tx.provider) provider = tx.provider;
                    if (!paymentDate && tx.emailDate) {
                        paymentDate = new Intl.DateTimeFormat("en-US", {
                            month: "short",
                            day: "numeric",
                            year: "numeric",
                        }).format(new Date(tx.emailDate));
                    }
                    if (!periodGranted && tx.subscriptionPeriodGranted) {
                        periodGranted = tx.subscriptionPeriodGranted;
                    }
                    if (!transactionId) {
                        transactionId = tx.externalTxId || tx.emailUid || "N/A";
                    }
                }
            }

            if (!username || !amount || !provider || !paymentDate || !periodGranted || !validUntil || !transactionId) {
                return {
                    success: false,
                    error: "Could not reconstruct all required fields from this legacy payment_received email.",
                };
            }

            resolvedVariables = {
                username,
                email,
                amount,
                provider,
                paymentDate,
                periodGranted,
                validUntil,
                transactionId,
                billingUrl: `${appUrl}/profile`,
                appUrl,
                loginUrl: `${appUrl}/login`,
            };
        } else if (templateId === "admin_payment_received") {
            const kv = extractKvTableFromHtml(existingHtml);
            const amount = kv["amount"] || "";
            const provider = kv["provider"] || "";
            const payerDisplay = cleanLegacyPayerDisplay(kv["payer"] || "");
            const matchedUser = kv["matched user"] || "";
            const periodGranted = kv["period granted"] || "";
            const note = kv["memo / note"] || "None";

            if (!amount || !provider || !payerDisplay || !matchedUser || !periodGranted) {
                return {
                    success: false,
                    error: "Could not reconstruct all required fields from this legacy admin_payment_received email.",
                };
            }

            const { senderName, senderHandle } = deriveSenderParts(payerDisplay);
            resolvedVariables = {
                amount,
                provider,
                senderName,
                senderHandle,
                payerDisplay,
                matchedUser,
                periodGranted,
                note,
                accessUrl: `${appUrl}/settings/access`,
                appUrl,
            };
        } else if (templateId === "payment_underpayment") {
            const kv = extractKvTableFromHtml(existingHtml);
            const username = targetUser?.username || targetUsernameHint || extractGreetingUsername(existingHtml);
            const amountPaid = kv["amount received"] || "";
            const provider = kv["payment method"] || "";
            const accountCredit = kv["account credit balance"] || "";
            const targetPrice = kv["plan target price"] || "";
            const shortfall = kv["remaining needed"] || "";
            const paymentDateMatch = existingHtml.match(/\bon\s+([^.<]+)\.<\/p>/i);
            const paymentDate = paymentDateMatch ? decodeBasicHtmlEntities(paymentDateMatch[1]).trim() : "";
            const planTypeMatch = existingHtml.match(/Remaining for\s+([^<]+)<\/h3>/i);
            const planType = planTypeMatch ? decodeBasicHtmlEntities(planTypeMatch[1]).trim() : "";
            const yearlyOptionMatch = existingHtml.match(
                /(<div[^>]*background-color:\s*#f0fdf4[^>]*>[\s\S]*?Prefer the discounted Annual Plan\?[\s\S]*?<\/div>)/i
            );
            const yearlyOptionNote = yearlyOptionMatch ? yearlyOptionMatch[1] : "";

            if (!username || !amountPaid || !provider || !accountCredit || !targetPrice || !shortfall || !paymentDate || !planType) {
                return {
                    success: false,
                    error: "Could not reconstruct all required fields from this legacy payment_underpayment email.",
                };
            }

            resolvedVariables = {
                username,
                amountPaid,
                accountCredit,
                provider,
                paymentDate,
                planType,
                targetPrice,
                shortfall,
                yearlyOptionNote,
                appUrl,
                profileUrl: `${appUrl}/profile`,
            };
        } else if (templateId === "trial_expiring_soon") {
            const username = targetUser?.username || targetUsernameHint || extractGreetingUsername(existingHtml);
            const email = targetUser?.email || primaryEmail;
            const htmlDaysLeft = existingHtml.match(/in\s+(\d+)\s+days?/i)?.[1] || "";
            const htmlExpDate = existingHtml.match(/expire on\s+<strong>([^<]+)<\/strong>/i)?.[1] || "";

            let daysRemaining = htmlDaysLeft;
            let expirationDate = decodeBasicHtmlEntities(htmlExpDate).trim();
            if (targetUser?.trialEndsAt) {
                const tExpiry = new Date(targetUser.trialEndsAt);
                daysRemaining = String(Math.max(1, getSubscriptionDaysRemaining(tExpiry, new Date())));
                expirationDate = new Intl.DateTimeFormat("en-US", {
                    month: "long",
                    day: "numeric",
                    year: "numeric",
                }).format(tExpiry);
            }

            if (!username || !email || !daysRemaining || !expirationDate) {
                return {
                    success: false,
                    error: "Could not reconstruct all required fields from this legacy trial_expiring_soon email.",
                };
            }

            resolvedVariables = {
                username,
                email,
                daysRemaining,
                expirationDate,
                renewUrl: `${appUrl}/profile`,
                appUrl,
            };
        } else if (templateId === "new_site_launch") {
            const username = targetUser?.username || targetUsernameHint || extractGreetingUsername(existingHtml) || "Member";
            const email = targetUser?.email || primaryEmail;
            resolvedVariables = {
                username,
                email,
                kindleEmail: targetUser?.kindleEmail || "",
                appUrl,
                loginUrl: `${appUrl}/login`,
                profileUrl: `${appUrl}/profile`,
                requestsUrl: `${appUrl}/requests`,
                libraryUrl: `${appUrl}/library`,
                guidesUrl: `${appUrl}/guides`,
                portalName: "DomsHomeLab",
            };
        } else {
            return {
                success: false,
                error: `This older staged email (${templateId}) was created before template variables were stored and cannot be automatically re-rendered.`,
            };
        }

        const { subject, html } = await renderEmailTemplate(
            templateId,
            resolvedVariables,
            resolvedRenderOptions
        );

        if (defaultDef?.variables) {
            const unresolved = defaultDef.variables.find(
                (v) => subject.includes(v.key) || html.includes(v.key)
            );
            if (unresolved) {
                return {
                    success: false,
                    error: "Re-rendering aborted: one or more template placeholders could not be resolved.",
                };
            }
        }

        const resolvedSender = resolveSenderAddress(
            templateId,
            resolveEmailProviderConfig(settings).from
        );

        const nextPayload: Record<string, any> = {
            ...payload,
            from: payload.from || resolvedSender.formatted,
            subject,
            html,
            templateId,
            templateVariables: resolvedVariables,
            ...(resolvedRenderOptions ? { renderOptions: resolvedRenderOptions } : {}),
            restagedAt: new Date().toISOString(),
            restagedBy: actorUsername,
        };

        if (approval.status === "PENDING") {
            const updatedClaim = await prisma.adminApproval.updateMany({
                where: { id: approval.id, status: "PENDING" },
                data: {
                    title: `Email: ${subject}`,
                    payload: JSON.stringify(nextPayload),
                },
            });
            if (updatedClaim.count !== 1) {
                return { success: false, error: "This approval item is no longer pending." };
            }

            const updated = await prisma.adminApproval.findUnique({
                where: { id: approval.id },
                include: {
                    user: { select: { id: true, username: true, email: true, status: true, role: true } },
                },
            });

            logger.addLog(
                "INFO",
                "APPROVAL",
                `Administrator ${actorUsername} re-rendered staged email "${subject}" (ID: ${approval.id}) using template "${templateId}".`
            );

            return {
                success: true,
                mode: "UPDATED_PENDING",
                approval: updated,
                message: `Re-rendered staged email "${subject}" with the latest template.`,
            };
        }

        const { restagedFromApprovalId: _ignored, ...restageBasePayload } = nextPayload;
        const created = await prisma.adminApproval.create({
            data: {
                type: "EMAIL",
                status: "PENDING",
                title: `Email: ${subject}`,
                description: approval.description,
                targetUser: approval.targetUser,
                targetEmail: approval.targetEmail,
                userId: approval.userId,
                payload: JSON.stringify({
                    ...restageBasePayload,
                    restagedFromApprovalId: approval.id,
                }),
            },
            include: {
                user: { select: { id: true, username: true, email: true, status: true, role: true } },
            },
        });

        logger.addLog(
            "INFO",
            "APPROVAL",
            `Administrator ${actorUsername} re-rendered and restaged email "${subject}" from approval ${approval.id} into new pending approval ${created.id}.`
        );

        return {
            success: true,
            mode: "RESTAGED_NEW",
            approval: created,
            message: `Re-rendered "${subject}" and staged a fresh copy in the Pending Approval Queue.`,
        };
    } catch (e: any) {
        console.error("[RESTAGE-APPROVAL-EMAIL-ERROR]:", e?.message || e);
        return { success: false, error: e?.message || "Failed to re-render staged email." };
    }
}
