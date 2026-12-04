import { ImapFlow } from "imapflow";
import { simpleParser, ParsedMail } from "mailparser";
import prisma from "@/lib/prisma";
import { decryptData, encryptData } from "@/lib/encryption";
import { logger } from "@/lib/logger";
import { addYears, addMonths } from "date-fns";
import { evaluatePaymentThreshold, PaymentThresholdResult } from "./payment-threshold-engine";

export interface ScrapedPayment {
    provider: "VENMO" | "PAYPAL" | "ZELLE" | "CASHAPP" | "OTHER";
    externalTxId?: string;
    senderName?: string;
    senderEmail?: string;
    senderHandle?: string;
    amount: number;
    currency: string;
    note?: string;
    emailSubject: string;
    emailDate: Date;
    emailUid: string;
    rawSnippet?: string;
}

/**
 * Test IMAP connection to an email source
 */
export async function testPaymentEmailConnection(config: {
    host: string;
    port: number;
    secure: boolean;
    user: string;
    pass: string;
    mailbox?: string;
}): Promise<{ success: boolean; message: string; mailboxCount?: number }> {
    const client = new ImapFlow({
        host: config.host,
        port: config.port,
        secure: config.secure,
        auth: {
            user: config.user,
            pass: config.pass
        },
        logger: false
    });

    try {
        await client.connect();
        const mailboxName = config.mailbox || "INBOX";
        const lock = await client.getMailboxLock(mailboxName);
        let count = 0;
        try {
            const status = await client.status(mailboxName, { messages: true, unseen: true });
            count = (status && status.messages) ? status.messages : 0;
        } finally {
            lock.release();
        }
        await client.logout();
        return {
            success: true,
            message: `Successfully connected to ${config.host} as ${config.user}. Mailbox "${mailboxName}" contains ${count} messages.`,
            mailboxCount: count
        };
    } catch (err: any) {
        try {
            await client.logout();
        } catch (_) {}
        return {
            success: false,
            message: `Connection failed: ${err.message || String(err)}`
        };
    }
}

/**
 * Check if the email subject or body is clearly noise / non-P2P transaction:
 * - Legal / Class Action settlement notices
 * - Insurance dividends / rebates / cash back promos
 * - Debit card purchases / merchant transactions (Walmart, Amazon, Target, etc.)
 * - Generic bank statements, security alerts, fraud alerts, tax documents (1099)
 * - Outgoing payments sent by the account owner
 * - Direct deposits, payroll, refunds, ATM withdrawals
 */
function isDisallowedSubjectOrBody(subject: string, text: string): boolean {
    const combined = `${subject} ${text}`.toLowerCase();

    const disallowedKeywords = [
        "class action",
        "class-action",
        "settlement",
        "legal notice",
        "notice of settlement",
        "dividend payment",
        "mutual dividend",
        "cash back",
        "cashback",
        "rebate",
        "claim payment",
        "qualified auto customers",
        "purchase with their debit card",
        "purchase with your debit card",
        "debit card purchase",
        "card purchase",
        "made a purchase",
        "purchase at",
        "transaction with",
        "walmart.com",
        "walmart",
        "amazon.com",
        "target.com",
        "best buy",
        "home depot",
        "costco",
        "uber eats",
        "doordash",
        "instacart",
        "statement available",
        "e-statement",
        "security alert",
        "fraud alert",
        "tax document",
        "form 1099",
        "1099-k",
        "1099-misc",
        "direct deposit",
        "payroll",
        "atm withdrawal",
        "withdrawal of",
        "you sent a payment",
        "you paid",
        "you sent money",
        "you made a payment",
        "you transferred",
        "scheduled transfer",
        "pre-approved",
        "special offer",
        "rate your experience",
        "refunded",
        "issued a refund",
        "you sent a refund",
        "refund for",
        "payment failed",
        "payment declined",
        "payment reversed",
        "payment canceled",
        "payment cancelled",
        "chargeback",
        "dispute"
    ];

    for (const kw of disallowedKeywords) {
        if (combined.includes(kw)) {
            return true;
        }
    }

    return false;
}

/**
 * Extract clean payment amount from text or subjects
 * Supports formats: $180.00, $180, 180.00 USD, split HTML lines ($ \n 180 \n 00 \n .), etc.
 * Enforces valid P2P bounds: $0 < amount <= $5,000.00
 */
export function extractAmount(text: string): number | null {
    if (!text) return null;

    // 1. Look for split format (e.g. Venmo HTML text rendering: "$\n180\n00\n." or "$\s*180\s+00\s*\.")
    const splitMatches = text.matchAll(/\$\s*(\d{1,5})\s*[\r\n\s]+(\d{2})\s*\./gi);
    for (const splitMatch of splitMatches) {
        if (splitMatch[1] && splitMatch[2]) {
            const val = parseFloat(`${splitMatch[1]}.${splitMatch[2]}`);
            if (!isNaN(val) && val > 0 && val <= 5000) return val;
        }
    }

    // 1.5 Prefer payment-context anchored dollar amounts over generic promo/balance amounts
    const anchoredMatches = text.matchAll(/(?:paid you|sent you|sent|received|payment(?:\s+of)?|total|amount(?:\s+received)?)[\s:\r\n]*\$\s*([0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]{2})?)/gi);
    for (const match of anchoredMatches) {
        if (match[1]) {
            const clean = match[1].replace(/,/g, "");
            const val = parseFloat(clean);
            if (!isNaN(val) && val > 0 && val <= 5000) return val;
        }
    }

    // 2. Look for standard dollar formatting: $180.00 or $180 or $ 180.00 or $1,200.00
    // Use matchAll so "$0.00 fee" doesn't hide the actual positive payment amount later in the text
    const dollarMatches = text.matchAll(/\$\s*([0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]{2})?)/gi);
    for (const match of dollarMatches) {
        if (match[1]) {
            const clean = match[1].replace(/,/g, "");
            const val = parseFloat(clean);
            if (!isNaN(val) && val > 0 && val <= 5000) return val;
        }
    }

    // 3. Look for 180.00 USD or 180 USD or 180.00 dollars
    const usdMatches = text.matchAll(/([0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]{2})?)\s*(?:USD|dollars)/gi);
    for (const match of usdMatches) {
        if (match[1]) {
            const clean = match[1].replace(/,/g, "");
            const val = parseFloat(clean);
            if (!isNaN(val) && val > 0 && val <= 5000) return val;
        }
    }

    return null;
}

function htmlToPlainText(html: string): string {
    if (!html) return "";
    return html
        .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
        .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
        .replace(/<!--[\s\S]*?-->/g, " ")
        .replace(/<\s*(?:br\s*\/?|\/(?:p|div|tr|h[1-6]|li))\s*>/gi, "\n")
        .replace(/<[^>]+>/g, " ")
        .replace(/&nbsp;/gi, " ")
        .replace(/&amp;/gi, "&")
        .replace(/&lt;/gi, "<")
        .replace(/&gt;/gi, ">")
        .replace(/&quot;/gi, "\"")
        .replace(/&#39;/gi, "'")
        .replace(/[ \t]+/g, " ")
        .replace(/ *\n */g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

function extractEmailBodyText(parsed: ParsedMail): { text: string; html: string } {
    const html = typeof parsed.html === "string" ? parsed.html : "";
    const trimmedPlain = (parsed.text || "").trim();
    const text = trimmedPlain.length > 0 ? trimmedPlain : htmlToPlainText(html);
    return { text, html };
}

function formatPayerDisplay(senderName?: string | null, senderHandle?: string | null): string {
    const cleanName = (senderName || "").trim() || "Unknown";
    const cleanHandle = (senderHandle || "").trim();
    return cleanHandle ? `${cleanName} (${cleanHandle})` : cleanName;
}

/**
 * Extract payment details from Venmo notification emails
 */
export function parseVenmoEmail(parsed: ParsedMail, uid: string): ScrapedPayment | null {
    const subject = parsed.subject || "";
    const { text, html } = extractEmailBodyText(parsed);
    const fromAddress = parsed.from?.text || "";

    // 1. Must be from Venmo or mention Venmo
    const isVenmo = fromAddress.toLowerCase().includes("venmo.com") || 
                    subject.toLowerCase().includes("paid you") || 
                    subject.toLowerCase().includes("completed your request") ||
                    text.toLowerCase().includes("venmo.com");

    if (!isVenmo) return null;

    // 2. Reject noise, store purchases, debit card transactions
    if (isDisallowedSubjectOrBody(subject, text)) return null;

    // 3. Must be an INCOMING payment
    const isIncoming = /paid you/i.test(subject) || 
                       /completed your request/i.test(subject) || 
                       /money credited to your venmo account/i.test(text) ||
                       /paid you/i.test(text);

    if (!isIncoming) return null;

    // Explicitly reject outgoing / debit card transactions
    if (/purchase with their debit card/i.test(subject) || /purchase with your debit card/i.test(subject) || /you paid/i.test(subject) || /you sent/i.test(subject)) {
        return null;
    }

    const amount = extractAmount(subject) || extractAmount(text);
    if (!amount) return null;

    // Sender Name extraction
    let senderName = "";
    // e.g. "Jameson B paid you $180.00"
    const nameMatch = subject.match(/^(.*?)\s+(?:paid you|sent you|completed your request)/i) ||
                      text.match(/([A-Za-z\s.'-]{2,40})\s+(?:paid you|sent you)/i);
    if (nameMatch && nameMatch[1]) {
        senderName = nameMatch[1].replace(/["']/g, "").trim();
    }

    // Note / Memo extraction
    let note = "";
    // From subject quote: Jameson B paid you $180.00 - "Plex renewal for jameson"
    const subjectNoteMatch = subject.match(/-\s*["“](.*?)["”]/i) || subject.match(/["“](.*?)["”]/i);
    if (subjectNoteMatch && subjectNoteMatch[1]) {
        note = subjectNoteMatch[1].trim();
    } else {
        const htmlNoteMatch = html.match(/<p[^>]*class=["'][^"']*transaction-note[^"']*["'][^>]*>([\s\S]*?)<\/p>/i);
        if (htmlNoteMatch && htmlNoteMatch[1]) {
            note = htmlToPlainText(htmlNoteMatch[1]);
        }
        if (!note) {
            // From body: "Note: Plex" or "Note\n..." or "Message: ..." or "For: ..."
            const bodyNoteMatch = text.match(/(?:Note|Message|For):\s*([^\r\n]+)/i);
            if (bodyNoteMatch && bodyNoteMatch[1]) {
                note = bodyNoteMatch[1].trim();
            }
        }
    }

    // Handle extraction (e.g. @jamesonb) - exclude "Sent to @myhandle" and email domains
    let senderHandle = "";
    const cleanTextWithoutSentTo = text.replace(/sent to[\s\n\r]*@[a-zA-Z0-9_-]+/gi, "");
    const handleMatch = cleanTextWithoutSentTo.match(/(?:^|[\s(>])@([a-zA-Z0-9_-]{3,30})(?!\.[a-zA-Z]{2,})/);
    if (handleMatch && handleMatch[1]) {
        senderHandle = `@${handleMatch[1]}`;
    }

    // Transaction ID
    let externalTxId = "";
    const txMatch = text.match(/(?:Transaction ID|Payment ID|Story ID)[\s:\r\n]+([0-9a-zA-Z_-]{8,})/i) || 
                    html.match(/venmo\.com\/story\/([0-9a-zA-Z_-]+)/i) ||
                    text.match(/venmo\.com\/story\/([0-9a-zA-Z_-]+)/i);
    if (txMatch && txMatch[1]) {
        externalTxId = txMatch[1].trim();
    } else {
        externalTxId = `VENMO-${uid}-${amount}`;
    }

    return {
        provider: "VENMO",
        externalTxId,
        senderName,
        senderHandle,
        amount,
        currency: "USD",
        note,
        emailSubject: subject,
        emailDate: parsed.date || new Date(),
        emailUid: uid,
        rawSnippet: text.slice(0, 500)
    };
}

/**
 * Extract payment details from PayPal notification emails
 */
function parsePayPalEmail(parsed: ParsedMail, uid: string): ScrapedPayment | null {
    const subject = parsed.subject || "";
    const { text } = extractEmailBodyText(parsed);
    const fromAddress = parsed.from?.text || "";

    const isPayPal = fromAddress.toLowerCase().includes("paypal.com") || 
                     text.toLowerCase().includes("paypal.com") ||
                     subject.toLowerCase().includes("paypal");

    if (!isPayPal) return null;

    // Reject noise, store purchases, invoices, security codes
    if (isDisallowedSubjectOrBody(subject, text)) return null;

    // Must be an incoming payment
    const isIncoming = /payment received/i.test(subject) ||
                       /sent you/i.test(subject) ||
                       /you've got money/i.test(subject) ||
                       /you received a payment/i.test(subject) ||
                       /sent you money/i.test(text) ||
                       /payment received from/i.test(text);

    if (!isIncoming) return null;

    if (/you sent a payment/i.test(subject) || /receipt for your payment/i.test(subject) || /your invoice/i.test(subject)) {
        return null;
    }

    const amount = extractAmount(subject) || extractAmount(text);
    if (!amount) return null;

    // Sender Name & Email extraction
    let senderName = "";
    let senderEmail = "";

    const paypalFromMatch = subject.match(/(?:from|received from)\s+([^()]+)(?:\s*\((.*?)\))?/i) ||
                            subject.match(/^(.*?)\s+sent you/i);
    if (paypalFromMatch) {
        senderName = (paypalFromMatch[1] || "").replace(/["']/g, "").trim();
        if (paypalFromMatch[2]) {
            senderEmail = paypalFromMatch[2].trim().toLowerCase();
        }
    }

    if (!senderEmail) {
        const bodyEmailMatch = text.match(/([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/);
        if (bodyEmailMatch && !bodyEmailMatch[1].includes("paypal.com")) {
            senderEmail = bodyEmailMatch[1].trim().toLowerCase();
        }
    }

    // Note extraction
    let note = "";
    const noteMatch = text.match(/(?:Note from (?:buyer|customer|sender)|Message from (?:buyer|customer|sender)|Note|Message):\s*([^\r\n]+)/i);
    if (noteMatch && noteMatch[1]) {
        note = noteMatch[1].trim();
    }

    // Transaction ID
    let externalTxId = "";
    const txMatch = text.match(/Transaction ID:\s*([A-Za-z0-9]+)/i) || 
                    text.match(/Reference ID:\s*([A-Za-z0-9]+)/i);
    if (txMatch && txMatch[1]) {
        externalTxId = txMatch[1].trim();
    } else {
        externalTxId = `PAYPAL-${uid}-${amount}`;
    }

    return {
        provider: "PAYPAL",
        externalTxId,
        senderName,
        senderEmail,
        amount,
        currency: "USD",
        note,
        emailSubject: subject,
        emailDate: parsed.date || new Date(),
        emailUid: uid,
        rawSnippet: text.slice(0, 500)
    };
}

/**
 * Extract payment details from Zelle notification emails (from banks or Zelle)
 */
function parseZelleEmail(parsed: ParsedMail, uid: string): ScrapedPayment | null {
    const subject = parsed.subject || "";
    const { text } = extractEmailBodyText(parsed);
    const fromAddress = parsed.from?.text || "";

    // Reject noise, store purchases, debit card transactions, class action notices, dividend notices
    if (isDisallowedSubjectOrBody(subject, text)) return null;

    const isZelleSource = subject.toLowerCase().includes("zelle") || 
                          text.toLowerCase().includes("zelle") ||
                          fromAddress.toLowerCase().includes("zellepay.com") ||
                          fromAddress.toLowerCase().includes("chase.com") ||
                          fromAddress.toLowerCase().includes("bankofamerica.com") ||
                          fromAddress.toLowerCase().includes("wellsfargo.com") ||
                          fromAddress.toLowerCase().includes("capitalone.com") ||
                          fromAddress.toLowerCase().includes("ally.com") ||
                          fromAddress.toLowerCase().includes("citi.com") ||
                          fromAddress.toLowerCase().includes("navyfederal.org") ||
                          fromAddress.toLowerCase().includes("usbank.com") ||
                          fromAddress.toLowerCase().includes("pnc.com") ||
                          fromAddress.toLowerCase().includes("td.com") ||
                          fromAddress.toLowerCase().includes("truist.com");

    if (!isZelleSource) return null;

    // STRICT CHECK: Bank emails have endless noise; require explicit incoming Zelle payment phrases!
    const incomingZellePatterns = [
        /sent you money with zelle/i,
        /sent you a payment with zelle/i,
        /has sent you money with zelle/i,
        /sent you money/i,
        /sent you \$/i,
        /has sent you \$/i,
        /received a zelle payment/i,
        /zelle payment from/i,
        /received from (.*?) with zelle/i,
        /deposited \$[0-9.]+\s*from/i,
        /money received with zelle/i,
        /payment from (.*?) has arrived/i,
        /you received \$[0-9.]+\s*from/i
    ];

    const hasIncomingZellePhrase = incomingZellePatterns.some(p => p.test(subject) || p.test(text));
    if (!hasIncomingZellePhrase) return null;

    const amount = extractAmount(subject) || extractAmount(text);
    if (!amount) return null;

    // Sender Name extraction
    let senderName = "";
    const zelleNameMatch = subject.match(/^(.*?)\s+(?:sent you|has sent you)/i) ||
                           text.match(/(?:from|Sender:|Sender Name:|payment from)\s*([A-Za-z\s]+?)(?:\s+with|\s+via|\s+sent|\.|\r|\n)/i) ||
                           text.match(/([A-Za-z\s]{2,40})\s+sent you/i);
    if (zelleNameMatch && zelleNameMatch[1]) {
        const cleanName = zelleNameMatch[1].replace(/["']/g, "").trim();
        // Guard against generic names
        if (!/^(a class|bank|walmart|zelle|customer|reminder)/i.test(cleanName)) {
            senderName = cleanName;
        }
    }

    // Memo / Note extraction
    let note = "";
    const memoMatch = text.match(/(?:Memo|Message|Reason|Note|For):\s*([^\r\n]+)/i);
    if (memoMatch && memoMatch[1]) {
        note = memoMatch[1].trim();
    }

    // Confirmation / Reference #
    let externalTxId = "";
    const refMatch = text.match(/(?:Confirmation|Reference|Ref|Transaction)\s*(?:#|number|ID)?\s*[:#]?\s*([A-Za-z0-9_-]+)/i);
    if (refMatch && refMatch[1]) {
        externalTxId = refMatch[1].trim();
    } else {
        externalTxId = `ZELLE-${uid}-${amount}`;
    }

    return {
        provider: "ZELLE",
        externalTxId,
        senderName,
        amount,
        currency: "USD",
        note,
        emailSubject: subject,
        emailDate: parsed.date || new Date(),
        emailUid: uid,
        rawSnippet: text.slice(0, 500)
    };
}

/**
 * Extract payment details from Cash App notification emails
 */
export function parseCashAppEmail(parsed: ParsedMail, uid: string): ScrapedPayment | null {
    const subject = parsed.subject || "";
    const { text } = extractEmailBodyText(parsed);
    const fromAddress = parsed.from?.text || "";

    if (isDisallowedSubjectOrBody(subject, text)) return null;

    const isCashApp = fromAddress.toLowerCase().includes("square.com") || 
                      fromAddress.toLowerCase().includes("squareup.com") ||
                      fromAddress.toLowerCase().includes("cash.app") ||
                      subject.toLowerCase().includes("cash app") ||
                      text.toLowerCase().includes("cash.app");

    if (!isCashApp) return null;

    const isIncoming = /sent you/i.test(subject) || 
                       /completed your request/i.test(subject) || 
                       /you received/i.test(subject) ||
                       /sent you \$/i.test(text);

    if (!isIncoming) return null;

    if (/you sent/i.test(subject) || /cash card purchase/i.test(subject)) {
        return null;
    }

    const amount = extractAmount(subject) || extractAmount(text);
    if (!amount) return null;

    // Sender Name & Cashtag extraction
    let senderName = "";
    let senderHandle = "";

    const cashNameMatch = subject.match(/^(.*?)\s+(?:\(\$|\$|sent you)/i);
    if (cashNameMatch && cashNameMatch[1]) {
        senderName = cashNameMatch[1].replace(/["']/g, "").trim();
    }

    // Cashtag extraction - must start with or contain letters, never pure numbers/amounts like $180
    const tagMatch = text.match(/(?:Cashtag|Cash App tag|cashtag|tag):\s*\$([a-zA-Z][a-zA-Z0-9_-]{1,29})/i) ||
                     subject.match(/\(\$([a-zA-Z][a-zA-Z0-9_-]{1,29})\)/i) ||
                     text.match(/\$([a-zA-Z][a-zA-Z0-9_-]{1,29})/);
    if (tagMatch && tagMatch[1] && !/^\d+(\.\d+)?$/.test(tagMatch[1])) {
        senderHandle = `$${tagMatch[1]}`;
    }

    // Note extraction
    let note = "";
    const forMatch = subject.match(/for\s+["“](.*?)["”]/i) || text.match(/(?:For|Note|Message):\s*([^\r\n]+)/i);
    if (forMatch && forMatch[1]) {
        note = forMatch[1].trim();
    }

    // Transaction ID
    let externalTxId = "";
    const txMatch = text.match(/(?:Identifier|Receipt #|Transaction ID):\s*([A-Za-z0-9_-]+)/i);
    if (txMatch && txMatch[1]) {
        externalTxId = txMatch[1].trim();
    } else {
        externalTxId = `CASHAPP-${uid}-${amount}`;
    }

    return {
        provider: "CASHAPP",
        externalTxId,
        senderName,
        senderHandle,
        amount,
        currency: "USD",
        note,
        emailSubject: subject,
        emailDate: parsed.date || new Date(),
        emailUid: uid,
        rawSnippet: text.slice(0, 500)
    };
}

/**
 * Universal payment parser combining all providers
 */
export function parsePaymentEmail(parsed: ParsedMail, uid: string): ScrapedPayment | null {
    return parseVenmoEmail(parsed, uid) ||
           parsePayPalEmail(parsed, uid) ||
           parseZelleEmail(parsed, uid) ||
           parseCashAppEmail(parsed, uid);
}

/**
 * Calculate the prorated cost to cover from paymentDate through Jan 1 of the next year.
 */
export function getProratedRestOfYearAmount(paymentDate: Date, monthlyPrice: number, yearlyPrice: number): {
    amount: number;
    daysRemainingInMonth: number;
    remainingFullMonths: number;
} {
    const year = paymentDate.getFullYear();
    const month = paymentDate.getMonth(); // 0 = Jan, 11 = Dec
    const day = paymentDate.getDate();
    
    // Annual proration strictly derives the monthly base from the annual price (e.g. $180 / 12 = $15/mo)
    const annualMonthlyRate = yearlyPrice > 0 ? Math.round((yearlyPrice / 12) * 100) / 100 : monthlyPrice;

    // Days in current payment month
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const daysRemainingInMonth = Math.max(0, daysInMonth - day);
    const monthProration = Math.round(((daysRemainingInMonth / daysInMonth) * annualMonthlyRate) * 100) / 100;
    
    // Full remaining months after current month in this calendar year
    const remainingFullMonths = Math.max(0, 11 - month);
    const fullMonthsAmount = Math.round(remainingFullMonths * annualMonthlyRate * 100) / 100;
    
    const calculatedProrated = Math.round((monthProration + fullMonthsAmount) * 100) / 100;
    
    // In Q4 (Oct-Dec), if full yearly price is paid, it covers remainder + full upcoming year
    const amount = Math.min(yearlyPrice, Math.max(annualMonthlyRate, calculatedProrated));
    return {
        amount,
        daysRemainingInMonth,
        remainingFullMonths
    };
}

/**
 * Calculate aligned expiration date:
 * - Evaluates strictly against paymentDate (the email timestamp) for accurate historical & future calculations.
 * - Yearly: ALWAYS January 1st (Jan 1, YYYY at 23:59:59).
 * - Mid-Year Prorated: If totalAmount covers the prorated cost for the remainder of the year (within $5 tolerance),
 *   credits the user through January 1st of the upcoming year!
 * - Monthly: ALWAYS 1st day of target month (YYYY-MM-01 at 23:59:59).
 * - Tolerance buffer:
 *   - Yearly / Rest-of-Year ($180 standard or prorated): within $5 of target rate counts as full fulfillment.
 *   - Monthly ($15 standard): within $1.00 of monthly rate counts as full fulfillment.
 */
export function calculateAlignedExpiryDate(params: {
    paymentDate: Date;
    totalAmount: number;
    yearlyPrice: number;
    monthlyPrice: number;
    existingExpiry?: Date | null;
    forceCadence?: "YEARLY" | "MONTHLY";
}): { 
    newExpiryDate: Date; 
    periodGrantedText: string; 
    isYearly: boolean; 
    isProratedRestOfYear: boolean; 
    monthsGranted: number;
    cadence: "YEARLY" | "MONTHLY";
} {
    const { paymentDate, totalAmount, yearlyPrice, monthlyPrice, existingExpiry, forceCadence } = params;
    
    const payMonth = paymentDate.getMonth(); // 0-indexed (0=Jan, 9=Oct, 11=Dec)
    const payYear = paymentDate.getFullYear();
    
    // 1. Check if payment covers the Full Yearly rate (tolerance: >= yearlyPrice - 5) unless caller locked MONTHLY mode
    const isFullYearly = forceCadence === "MONTHLY" ? false : (totalAmount >= Math.max(1, yearlyPrice - 5));
    
    // 2. Check Mid-Year Prorated Rest-of-Year calculation (Jan-Sep only) unless caller locked MONTHLY mode
    const proratedInfo = getProratedRestOfYearAmount(paymentDate, monthlyPrice, yearlyPrice);
    const isProratedRestOfYear = forceCadence === "MONTHLY"
        ? false
        : (!isFullYearly && (payMonth < 9) && (totalAmount >= Math.max(1, proratedInfo.amount - 5)));

    let newExpiryDate: Date;
    let periodGrantedText = "";
    let isYearly = false;
    let monthsGranted = 1;

    if (isFullYearly) {
        isYearly = true;
        const yearsCount = Math.max(1, Math.round(totalAmount / yearlyPrice));
        
        // Cycle year that this payment belongs to:
        // - Payments made in Q4 (Oct, Nov, Dec; payMonth >= 9) target the upcoming calendar year (payYear + 1)
        // - Payments made in Q1-Q3 (Jan - Sep; payMonth < 9) target the current calendar year (payYear)
        const paymentCycleYear = payMonth >= 9 ? payYear + 1 : payYear;
        const baseTargetYear = paymentCycleYear + yearsCount;
        
        let targetYear: number;
        if (existingExpiry && existingExpiry.getTime() > paymentDate.getTime()) {
            const currentExpYear = existingExpiry.getFullYear();
            if (paymentCycleYear >= currentExpYear) {
                // Payment is for a future renewal cycle at or beyond the current expiration
                targetYear = Math.max(baseTargetYear, currentExpYear + yearsCount);
            } else {
                // Payment is for the current/past cycle already covered up to currentExpYear.
                // Do NOT add an extra year unless the amount paid exceeds the coverage!
                targetYear = Math.max(baseTargetYear, currentExpYear);
            }
        } else {
            targetYear = baseTargetYear;
        }

        newExpiryDate = new Date(targetYear, 0, 1, 23, 59, 59, 999);
        periodGrantedText = `${yearsCount > 1 ? `${yearsCount} Years` : "1 Year"} (Active until Jan 1, ${newExpiryDate.getFullYear()})`;
    } else if (isProratedRestOfYear) {
        // Mid-Year Prorated: Credits through Jan 1st of upcoming year
        const targetYear = payYear + 1;
        let finalYear = targetYear;
        if (existingExpiry && existingExpiry.getTime() > paymentDate.getTime()) {
            finalYear = Math.max(targetYear, existingExpiry.getFullYear());
        }
        newExpiryDate = new Date(finalYear, 0, 1, 23, 59, 59, 999);
        periodGrantedText = `Remainder of ${payYear} (Active until Jan 1, ${finalYear})`;
    } else {
        // Multi-Month / Monthly calculation with tolerance (e.g. $14+ counts for 1 month @ $15)
        monthsGranted = Math.max(1, Math.round(totalAmount / monthlyPrice));
        if (totalAmount < monthlyPrice && totalAmount >= (monthlyPrice - 1)) {
            monthsGranted = 1;
        }

        // Check if existingExpiry is active or expired within recent grace period (30 days)
        const isRecentExpiry = existingExpiry && (existingExpiry.getTime() > (paymentDate.getTime() - 30 * 24 * 60 * 60 * 1000));

        if (isRecentExpiry) {
            const origDay = existingExpiry.getDate();
            newExpiryDate = new Date(existingExpiry);
            // Clamp to day 1 before advancing months so Jan 29-31 doesn't roll over into March;
            // if expiry was >= 15th of month (e.g. Dec 31 year-end), step forward to the upcoming 1st first.
            const alignOffset = origDay >= 15 ? 1 : 0;
            newExpiryDate.setDate(1);
            newExpiryDate.setMonth(newExpiryDate.getMonth() + alignOffset + monthsGranted);
            newExpiryDate.setHours(23, 59, 59, 999);
        } else {
            // New user or lapsed account paying monthly
            if (paymentDate.getDate() <= 2) {
                // Paid on 1st or 2nd: expires on 1st of target month
                newExpiryDate = new Date(payYear, payMonth + monthsGranted, 1, 23, 59, 59, 999);
            } else if (totalAmount < monthlyPrice - 1) {
                // Prorated payment for remaining days in current month: credits through 1st of next month
                newExpiryDate = new Date(payYear, payMonth + 1, 1, 23, 59, 59, 999);
            } else {
                // Full monthly payment(s) made mid-month:
                // Guarantee the first month covers at least 25 days, then add any remaining full prepaid months
                newExpiryDate = new Date(payYear, payMonth + 1, 1, 23, 59, 59, 999);
                if ((newExpiryDate.getTime() - paymentDate.getTime()) < 25 * 24 * 60 * 60 * 1000) {
                    newExpiryDate.setMonth(newExpiryDate.getMonth() + 1);
                }
                if (monthsGranted > 1) {
                    newExpiryDate.setMonth(newExpiryDate.getMonth() + (monthsGranted - 1));
                }
            }
        }
        periodGrantedText = `${monthsGranted} Month${monthsGranted > 1 ? "s" : ""} (Active until ${newExpiryDate.toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" })})`;
    }

    const cadence: "YEARLY" | "MONTHLY" = isYearly || isProratedRestOfYear ? "YEARLY" : "MONTHLY";

    return {
        newExpiryDate,
        periodGrantedText,
        isYearly,
        isProratedRestOfYear,
        monthsGranted,
        cadence
    };
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasWholeTokenMatch(haystack: string, token: string): boolean {
    if (!haystack || !token) return false;
    const regex = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(token)}(?:$|[^a-z0-9])`, "i");
    return regex.test(haystack);
}

/**
 * Match a scraped payment to a User in the database
 */
export async function matchPaymentToUser(payment: ScrapedPayment): Promise<any | null> {
    const allUsers = await prisma.user.findMany({
        where: { parentUserId: null },
        select: {
            id: true,
            username: true,
            name: true,
            email: true,
            role: true,
            plexUsername: true,
            plexEmail: true,
            referralCode: true,
            status: true,
            membershipTier: true,
            subscriptionCadence: true,
            accountCredit: true,
            referredByUserId: true,
            convertedAt: true,
            referralBonusMonths: true,
            trialEndsAt: true,
            subscriptionEndsAt: true,
            plexLibrarySectionIds: true,
            referrals: {
                select: {
                    id: true,
                    username: true,
                    status: true,
                    convertedAt: true
                }
            }
        }
    });

    const note = (payment.note || "").toLowerCase().trim();
    const senderName = (payment.senderName || "").toLowerCase().trim();
    const senderEmail = (payment.senderEmail || "").toLowerCase().trim();
    const senderHandle = (payment.senderHandle || "").replace(/^[@$]/, "").toLowerCase().trim();

    // 1. Direct match by Username / Plex Username / Referral Code / Real Name in NOTE
    if (note) {
        const cleanNote = note.replace(/^(?:plex|subscription|sub|for|user|username|payment|renewal|annual|monthly)[\s:=-]+/i, "").trim();

        // Pass A: Exact cleanNote match (prevents short prefix/username collisions like "john" matching "john2")
        for (const u of allUsers) {
            const uName = u.username.toLowerCase().trim();
            const realName = (u.name || "").toLowerCase().trim();
            const pName = (u.plexUsername || "").toLowerCase().trim();
            const refCode = (u.referralCode || "").toLowerCase().trim();

            if ((uName && cleanNote === uName) || (realName && cleanNote === realName) || (pName && cleanNote === pName) || (refCode && cleanNote === refCode)) {
                return u;
            }
        }

        // Pass B: Whole-token match inside free-text notes (minimum length >= 3 to prevent short-token false positives)
        for (const u of allUsers) {
            const uName = u.username.toLowerCase().trim();
            const realName = (u.name || "").toLowerCase().trim();
            const pName = (u.plexUsername || "").toLowerCase().trim();
            const refCode = (u.referralCode || "").toLowerCase().trim();

            if (uName.length >= 3 && hasWholeTokenMatch(note, uName)) return u;
            if (realName.length >= 3 && hasWholeTokenMatch(note, realName)) return u;
            if (pName.length >= 3 && hasWholeTokenMatch(note, pName)) return u;
            if (refCode.length >= 3 && hasWholeTokenMatch(note, refCode)) return u;
        }
    }

    // 2. Direct match by Sender Email
    if (senderEmail) {
        const emailMatch = allUsers.find(u => 
            u.email.toLowerCase() === senderEmail || 
            (u.plexEmail && u.plexEmail.toLowerCase() === senderEmail)
        );
        if (emailMatch) return emailMatch;
    }

    // 3. Direct match by Sender Handle (@venmo or $cashapp)
    if (senderHandle) {
        const handleMatch = allUsers.find(u => 
            u.username.toLowerCase() === senderHandle || 
            (u.referralCode && u.referralCode.toLowerCase() === senderHandle) ||
            (u.plexUsername && u.plexUsername.toLowerCase() === senderHandle)
        );
        if (handleMatch) return handleMatch;
    }

    // 4. Match by Sender Name
    if (senderName) {
        // A. Direct Name Match with u.name
        const exactRealNameMatch = allUsers.find(u => 
            u.name && u.name.toLowerCase().trim() === senderName
        );
        if (exactRealNameMatch) return exactRealNameMatch;

        // B. Direct match with username / plexUsername
        const exactNameMatch = allUsers.find(u => 
            u.username.toLowerCase() === senderName || 
            (u.plexUsername && u.plexUsername.toLowerCase() === senderName)
        );
        if (exactNameMatch) return exactNameMatch;

        // C. Clean stripped sender name (e.g. "Jonathan Juliano" -> "jonathanjuliano", "Jameson B" -> "jamesonb")
        const strippedSenderName = senderName.replace(/[\s.'_-]+/g, "");
        const strippedMatches = allUsers.filter(u => {
            const emailPrefix = u.email.split("@")[0].toLowerCase().replace(/[\s.'_-]+/g, "");
            const plexEmailPrefix = (u.plexEmail || "").split("@")[0].toLowerCase().replace(/[\s.'_-]+/g, "");
            const uClean = u.username.toLowerCase().replace(/[\s.'_-]+/g, "");
            const uNoDigits = uClean.replace(/\d+$/, "");
            const emailNoDigits = emailPrefix.replace(/\d+$/, "");
            const pClean = (u.plexUsername || "").toLowerCase().replace(/[\s.'_-]+/g, "");
            const realClean = (u.name || "").toLowerCase().replace(/[\s.'_-]+/g, "");
            return emailPrefix === strippedSenderName || 
                   plexEmailPrefix === strippedSenderName || 
                   uClean === strippedSenderName || 
                   uNoDigits === strippedSenderName ||
                   emailNoDigits === strippedSenderName ||
                   pClean === strippedSenderName ||
                   (realClean && realClean === strippedSenderName);
        });
        if (strippedMatches.length === 1) return strippedMatches[0];

        // D. First Initial + Last Name pattern & Shortened First Name patterns
        // e.g. "Edward McDonald" vs "edwmcdonald", "EdwardMcDonald1"
        // "Patrick King" vs "patrick.j.king", "patrick304"
        // "Dane Miller" vs "dmiller", "dmill7"
        // "Chris Larson" vs "chris.larson@example.com", "clarson0"
        // "David Garcia" vs "dgarcia"
        // "Taylor Scott" vs "tscott1121", "tscott313@example.com"
        const nameParts = senderName.split(/\s+/).filter(Boolean);
        if (nameParts.length >= 2) {
            const firstName = nameParts[0];
            const lastName = nameParts[nameParts.length - 1];
            const firstInitialLastName = `${firstName[0]}${lastName}`.replace(/[\s.'_-]+/g, "");
            const firstTwoLastName = `${firstName.slice(0, 2)}${lastName}`.replace(/[\s.'_-]+/g, "");
            const firstThreeLastName = `${firstName.slice(0, 3)}${lastName}`.replace(/[\s.'_-]+/g, "");
            const firstThreeLastPrefix = `${firstName.slice(0, 4)}${lastName.slice(0, 4)}`.replace(/[\s.'_-]+/g, "");

            const initialMatches = allUsers.filter(u => {
                const uClean = u.username.toLowerCase().replace(/[\s.'_-]+/g, "");
                const uNoDigits = uClean.replace(/\d+$/, "");
                const pClean = (u.plexUsername || "").toLowerCase().replace(/[\s.'_-]+/g, "");
                const emailPrefix = u.email.split("@")[0].toLowerCase().replace(/[\s.'_-]+/g, "");
                const emailNoDigits = emailPrefix.replace(/\d+$/, "");
                
                return uClean === firstInitialLastName || 
                       uNoDigits === firstInitialLastName ||
                       pClean === firstInitialLastName || 
                       emailPrefix === firstInitialLastName ||
                       emailNoDigits === firstInitialLastName ||
                       uClean === firstTwoLastName ||
                       uClean === firstThreeLastName ||
                       emailPrefix === firstThreeLastName ||
                       emailNoDigits === firstThreeLastName ||
                       (firstThreeLastPrefix.length >= 6 && uClean.startsWith(firstThreeLastPrefix)) ||
                       (firstThreeLastPrefix.length >= 6 && emailPrefix.startsWith(firstThreeLastPrefix)) ||
                       pClean === firstTwoLastName;
            });
            if (initialMatches.length === 1) return initialMatches[0];
        }

        // E. First Name alone if unique (e.g. "Jameson B" -> "jameson")
        const firstNamePart = nameParts[0];
        if (firstNamePart && firstNamePart.length >= 3) {
            const firstNameMatches = allUsers.filter(u => {
                const uClean = u.username.toLowerCase().replace(/[\s.'_-]+/g, "").replace(/\d+$/, "");
                const emailPrefix = u.email.split("@")[0].toLowerCase().replace(/[\s.'_-]+/g, "").replace(/\d+$/, "");
                const pClean = (u.plexUsername || "").toLowerCase().replace(/[\s.'_-]+/g, "").replace(/\d+$/, "");
                return uClean === firstNamePart || pClean === firstNamePart || emailPrefix === firstNamePart;
            });
            if (firstNameMatches.length === 1) {
                return firstNameMatches[0];
            }
        }
    }

    return null;
}

/**
 * Grant subscription to a matched user based on the payment amount and cumulative installments
 */
export async function applySubscriptionForPayment(user: any, payment: ScrapedPayment): Promise<{
    newExpiryDate?: Date | null;
    periodGrantedText: string;
    totalCumulativeAmount: number;
    thresholdResult: PaymentThresholdResult;
}> {
    const settings = await prisma.settings.findUnique({ where: { id: "global" } });
    const thresholdResult = evaluatePaymentThreshold({
        user,
        payment,
        settings
    });

    const paymentDate = payment.emailDate ? new Date(payment.emailDate) : new Date();
    const now = new Date();
    const convertedAtDate = user.convertedAt || payment.emailDate || now;

    if (thresholdResult.action === "FULL_YEARLY" || thresholdResult.action === "FULL_MONTHLY") {
        const newExpiryDate = thresholdResult.newExpiryDate;
        const periodGrantedText = thresholdResult.periodGrantedText;
        const isCurrentlyActive = newExpiryDate > now;
        const targetStatus = user.role === "ADMIN" ? "APPROVED" : (isCurrentlyActive ? "APPROVED" : "EXPIRED");
        const newTier = (user.membershipTier === "TRIAL" || !user.membershipTier) && targetStatus === "APPROVED" 
            ? "STANDARD" 
            : user.membershipTier;

        // Update User in database with new subscription, excess credit, and payment tracking
        await prisma.user.update({
            where: { id: user.id },
            data: {
                status: targetStatus,
                membershipTier: newTier,
                subscriptionCadence: thresholdResult.cadence,
                trialEndsAt: targetStatus === "APPROVED" ? null : user.trialEndsAt,
                subscriptionEndsAt: newExpiryDate,
                convertedAt: convertedAtDate,
                accountCredit: thresholdResult.newAccountCredit,
                lastPaymentAmount: payment.amount,
                lastPaymentDate: paymentDate,
                lastPaymentProvider: payment.provider
            }
        });

        // Cascade updated subscription status, tier, cadence, and dates to nested sub-accounts
        await prisma.user.updateMany({
            where: { parentUserId: user.id },
            data: {
                status: targetStatus,
                membershipTier: newTier,
                subscriptionCadence: thresholdResult.cadence,
                trialEndsAt: targetStatus === "APPROVED" ? null : user.trialEndsAt,
                subscriptionEndsAt: newExpiryDate,
                convertedAt: convertedAtDate
            }
        }).catch(() => {});

        // Ensure Plex Sharing access is granted/synced if active
        if (isCurrentlyActive) {
            try {
                if (user.status === "EXPIRED" || user.status === "SUSPENDED" || user.status === "PENDING" || user.status === "TRIAL") {
                    const [{ setUserTrialOrSubscriptionInternal }, { runAsServerInternal }] = await Promise.all([
                        import("@/app/actions"),
                        import("@/lib/internal-context")
                    ]);
                    await runAsServerInternal(() => setUserTrialOrSubscriptionInternal(user.id, "CUSTOM", newExpiryDate.toISOString()));
                }
            } catch (plexErr) {
                logger.addLog("WARN", "PLEX", `[PAYMENT-SCRAPER] Failed to sync Plex sharing for "${user.username}": ${plexErr}`);
            }
        }

        logger.addLog(
            "INFO", 
            "SYSTEM", 
            `[PAYMENT-FULFILLMENT] Applied ${periodGrantedText} for user "${user.username}" (Amount: $${payment.amount.toFixed(2)}, Available Credit: $${thresholdResult.newAccountCredit.toFixed(2)}) via ${payment.provider}`
        );

        // If this payment marks a referred user's first conversion, log and optionally notify the referrer
        if (!user.convertedAt && user.referredByUserId && targetStatus === "APPROVED") {
            try {
                const referrer = await prisma.user.findUnique({
                    where: { id: user.referredByUserId },
                    select: {
                        id: true,
                        username: true,
                        email: true,
                        membershipTier: true,
                        subscriptionEndsAt: true,
                        referralBonusMonths: true,
                        referrals: {
                            select: {
                                id: true,
                                username: true,
                                name: true,
                                status: true,
                                convertedAt: true
                            }
                        }
                    }
                });
                if (referrer) {
                    const { calculateUserRenewalSummary } = await import("@/lib/referral-rewards");
                    const isRefTier2 = referrer.membershipTier === "TIER_2_VIP";
                    const refYearly = isRefTier2 ? (settings?.tier2YearlyPrice || 240) : (settings?.yearlyPrice || 180);
                    const refMonthly = isRefTier2 ? (settings?.tier2MonthlyPrice || 25) : (settings?.monthlyPrice || 17.50);
                    const rewardSummary = calculateUserRenewalSummary({
                        user: referrer,
                        yearlyPrice: refYearly,
                        monthlyPrice: refMonthly
                    });
                    logger.addLog(
                        "INFO",
                        "AUTH",
                        `[REFERRAL-CONVERTED] "${user.username}" converted via ${payment.provider} ($${payment.amount.toFixed(2)}) — credited referrer "${referrer.username}" (${rewardSummary.convertedReferralsCount} total credit(s), next annual renewal $${rewardSummary.discountedYearlyPrice.toFixed(2)}).`
                    );
                    if (referrer.email && settings?.emailNotificationsEnabled && settings?.notifyReferralReward) {
                        const [{ renderEmailTemplate }, { sendOrQueueEmail }, { getAppUrl }] = await Promise.all([
                            import("@/lib/email-templates"),
                            import("@/lib/email-dispatcher"),
                            import("@/lib/app-url")
                        ]);
                        const appUrl = await getAppUrl();
                        const { subject, html } = await renderEmailTemplate("referral_reward_credited", {
                            username: referrer.username,
                            friendUsername: user.username,
                            totalReferralsCount: rewardSummary.convertedReferralsCount,
                            renewalImpactText: `1 Month Off Next Statement ($${rewardSummary.rewardDiscountAmount.toFixed(2)} discount)`,
                            annualDiscountText: `$${rewardSummary.discountedYearlyPrice.toFixed(2)} instead of $${refYearly.toFixed(2)}`,
                            delayedMonthDate: rewardSummary.delayedMonthlyStartDate || "Next Month",
                            appUrl
                        });
                        await sendOrQueueEmail({
                            to: referrer.email,
                            subject,
                            html,
                            templateId: "referral_reward_credited",
                            targetUser: referrer.username,
                            userId: referrer.id
                        });
                    }
                }
            } catch (refErr: any) {
                logger.addLog("WARN", "AUTH", `[REFERRAL-CONVERTED] Non-fatal error notifying referrer for "${user.username}": ${refErr?.message || refErr}`);
            }
        }

        // Dispatch payment confirmation receipt email to the user
        try {
            if (user.email && isCurrentlyActive) {
                if (settings?.emailNotificationsEnabled && settings?.notifySubscriptionActive) {
                    const { renderEmailTemplate } = await import("@/lib/email-templates");
                    const { sendOrQueueEmail } = await import("@/lib/email-dispatcher");
                    const { getAppUrl } = await import("@/lib/app-url");
                    const appUrl = await getAppUrl();

                    const formattedDate = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric" }).format(paymentDate);
                    const validUntilFormatted = new Intl.DateTimeFormat("en-US", { month: "long", day: "numeric", year: "numeric" }).format(newExpiryDate);

                    const { subject, html } = await renderEmailTemplate("payment_received", {
                        username: user.username,
                        email: user.email,
                        amount: `$${payment.amount.toFixed(2)}`,
                        provider: payment.provider,
                        paymentDate: formattedDate,
                        periodGranted: periodGrantedText,
                        validUntil: validUntilFormatted,
                        transactionId: payment.externalTxId || payment.emailUid || "N/A",
                        billingUrl: `${appUrl}/profile`,
                        appUrl,
                        loginUrl: `${appUrl}/login`
                    });

                    await sendOrQueueEmail({
                        to: user.email,
                        subject,
                        html,
                        templateId: "payment_received",
                        targetUser: user.username,
                        userId: user.id
                    });
                    logger.addLog("INFO", "EMAIL", `Dispatched payment confirmation receipt to "${user.username}" (${user.email}) for $${payment.amount.toFixed(2)} via ${payment.provider}`);
                }
            }
        } catch (emailErr: any) {
            logger.addLog("WARN", "EMAIL", `Failed to dispatch payment receipt email to "${user.username}": ${emailErr.message || emailErr}`);
        }

        // Dispatch admin payment notification alert if enabled
        try {
            if (settings?.emailNotificationsEnabled && settings?.notifySubscriptionActive) {
                const admins = await prisma.user.findMany({
                    where: { role: "ADMIN" },
                    select: { email: true }
                });
                const adminEmails = admins.map(a => a.email).filter((e): e is string => Boolean(e));
                const recipientEmails = adminEmails.length > 0 ? adminEmails : (settings.smtpUser ? [settings.smtpUser] : []);

                if (recipientEmails.length > 0) {
                    const { renderEmailTemplate } = await import("@/lib/email-templates");
                    const { sendOrQueueEmail } = await import("@/lib/email-dispatcher");
                    const { getAppUrl } = await import("@/lib/app-url");
                    const appUrl = await getAppUrl();

                    const { subject, html } = await renderEmailTemplate("admin_payment_received", {
                        amount: `$${payment.amount.toFixed(2)}`,
                        provider: payment.provider,
                        senderName: payment.senderName || "Unknown",
                        senderHandle: payment.senderHandle || "",
                        payerDisplay: formatPayerDisplay(payment.senderName, payment.senderHandle),
                        matchedUser: user.username,
                        periodGranted: `${periodGrantedText} (Remaining Credit: $${thresholdResult.newAccountCredit.toFixed(2)})`,
                        note: payment.note || "None",
                        accessUrl: `${appUrl}/settings/access`,
                        appUrl
                    });

                    await sendOrQueueEmail({
                        to: recipientEmails,
                        subject,
                        html,
                        templateId: "admin_payment_received",
                        targetUser: "admin"
                    });
                }
            }
        } catch (adminEmailErr: any) {}

        return {
            newExpiryDate,
            periodGrantedText,
            totalCumulativeAmount: payment.amount,
            thresholdResult
        };
    } else {
        // PARTIAL PAYMENT / UNDERPAYMENT (Threshold not yet met)
        const isPartialMonthly = thresholdResult.action === "PARTIAL_MONTHLY";
        const shortfall = isPartialMonthly ? thresholdResult.monthlyShortfall : thresholdResult.shortfall;
        const planType = isPartialMonthly ? "Monthly Plan" : "Annual Plan";
        const targetPrice = isPartialMonthly 
            ? `$${thresholdResult.targetMonthlyPrice.toFixed(2)}/month`
            : `$${thresholdResult.targetPrice.toFixed(2)}/year`;
        const periodGrantedText = `Partial Payment ($${payment.amount.toFixed(2)} credited to balance, $${shortfall.toFixed(2)} remaining for ${planType})`;

        // Store payment amount, date, provider and credited balance on User
        await prisma.user.update({
            where: { id: user.id },
            data: {
                accountCredit: thresholdResult.newAccountCredit,
                lastPaymentAmount: payment.amount,
                lastPaymentDate: paymentDate,
                lastPaymentProvider: payment.provider
            }
        });

        logger.addLog(
            "INFO",
            "SYSTEM",
            `[PAYMENT-THRESHOLD] User "${user.username}" sent $${payment.amount.toFixed(2)} (Credited Balance: $${thresholdResult.newAccountCredit.toFixed(2)}). Shortfall: $${shortfall.toFixed(2)} for ${planType}.`
        );

        // Send payment_underpayment email notice to user
        try {
            if (user.email && (settings?.notifyPaymentUnderpayment ?? true)) {
                const { renderEmailTemplate } = await import("@/lib/email-templates");
                const { sendOrQueueEmail } = await import("@/lib/email-dispatcher");
                const { getAppUrl } = await import("@/lib/app-url");
                const appUrl = await getAppUrl();

                const formattedDate = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric" }).format(paymentDate);

                let yearlyOptionNote = "";
                if (isPartialMonthly) {
                    const avgMonthlyNum = thresholdResult.targetYearlyPrice / 12;
                    const avgMonthlyVal = avgMonthlyNum.toFixed(2);
                    const monthlySavingsVal = Math.max(0, thresholdResult.targetMonthlyPrice - avgMonthlyNum).toFixed(2);
                    yearlyOptionNote = `
<div style="background-color: #f0fdf4; border: 1px solid #bbf7d0; border-left: 4px solid #10b981; padding: 14px; border-radius: 6px; margin: 20px 0;">
    <p style="margin: 0; color: #166534; font-size: 13px;">
        <strong>Prefer the discounted Annual Plan?</strong> The annual plan is $${thresholdResult.targetYearlyPrice.toFixed(2)}/year ($${avgMonthlyVal}/month), saving you $${monthlySavingsVal}/month over the $${thresholdResult.targetMonthlyPrice.toFixed(2)}/month rate. In order to start a full year instead, you can send the remaining <strong>$${thresholdResult.yearlyShortfall.toFixed(2)}</strong> ($${thresholdResult.targetYearlyPrice.toFixed(2)} - $${thresholdResult.totalCredit.toFixed(2)}).
    </p>
</div>`;
                }

                const { subject, html } = await renderEmailTemplate("payment_underpayment", {
                    username: user.username,
                    amountPaid: `$${payment.amount.toFixed(2)}`,
                    accountCredit: `$${thresholdResult.newAccountCredit.toFixed(2)}`,
                    provider: payment.provider,
                    paymentDate: formattedDate,
                    planType,
                    targetPrice,
                    shortfall: `$${shortfall.toFixed(2)}`,
                    yearlyOptionNote,
                    appUrl,
                    profileUrl: `${appUrl}/profile`
                });

                await sendOrQueueEmail({
                    to: user.email,
                    subject,
                    html,
                    templateId: "payment_underpayment",
                    targetUser: user.username,
                    userId: user.id
                });
                logger.addLog("INFO", "EMAIL", `Dispatched underpayment notice to "${user.username}" (${user.email}) for $${payment.amount.toFixed(2)} ($${shortfall.toFixed(2)} remaining for ${planType})`);
            }
        } catch (emailErr: any) {
            logger.addLog("WARN", "EMAIL", `Failed to dispatch underpayment notice to "${user.username}": ${emailErr.message || emailErr}`);
        }

        // Send alert to admin about partial payment / underpayment
        try {
            if (settings?.emailNotificationsEnabled) {
                const admins = await prisma.user.findMany({
                    where: { role: "ADMIN" },
                    select: { email: true }
                });
                const adminEmails = admins.map(a => a.email).filter((e): e is string => Boolean(e));
                const recipientEmails = adminEmails.length > 0 ? adminEmails : (settings.smtpUser ? [settings.smtpUser] : []);

                if (recipientEmails.length > 0) {
                    const { renderEmailTemplate } = await import("@/lib/email-templates");
                    const { sendOrQueueEmail } = await import("@/lib/email-dispatcher");
                    const { getAppUrl } = await import("@/lib/app-url");
                    const appUrl = await getAppUrl();

                    const { subject, html } = await renderEmailTemplate("admin_payment_received", {
                        amount: `$${payment.amount.toFixed(2)}`,
                        provider: payment.provider,
                        senderName: payment.senderName || "Unknown",
                        senderHandle: payment.senderHandle || "",
                        payerDisplay: formatPayerDisplay(payment.senderName, payment.senderHandle),
                        matchedUser: user.username,
                        periodGranted: `[UNDERPAYMENT] Credited $${payment.amount.toFixed(2)} to balance ($${thresholdResult.newAccountCredit.toFixed(2)} total). Shortfall: $${shortfall.toFixed(2)} for ${planType}.`,
                        note: payment.note || "None",
                        accessUrl: `${appUrl}/settings/access`,
                        appUrl
                    });

                    await sendOrQueueEmail({
                        to: recipientEmails,
                        subject,
                        html,
                        templateId: "admin_payment_received",
                        targetUser: "admin"
                    });
                }
            }
        } catch (adminEmailErr: any) {}

        return {
            newExpiryDate: user.subscriptionEndsAt ? new Date(user.subscriptionEndsAt) : null,
            periodGrantedText,
            totalCumulativeAmount: payment.amount,
            thresholdResult
        };
    }
}

/**
 * Scan payment emails across all enabled sources (or a specific source)
 * @param sourceId Optional specific source ID
 * @param lookbackDays Number of days to search back (default: 365 days / 1 year; 0 = last 300 messages)
 */
export async function scanPaymentEmailsInternal(sourceId?: string, lookbackDays?: number): Promise<{
    success: boolean;
    totalSources: number;
    scannedMessages: number;
    newPaymentsFound: number;
    autoAttributed: number;
    unmatched: number;
    duplicatePaymentsSkipped: number;
    errors: string[];
}> {
    const settings = await prisma.settings.findUnique({ where: { id: "global" } });
    const effectiveLookbackDays = typeof lookbackDays === "number" 
        ? lookbackDays 
        : (settings?.paymentEmailLookbackDays ?? 365);

    const whereClause = sourceId ? { id: sourceId, enabled: true } : { enabled: true };
    const sources = await prisma.paymentEmailSource.findMany({ where: whereClause });

    let scannedMessages = 0;
    let newPaymentsFound = 0;
    let autoAttributed = 0;
    let unmatched = 0;
    let duplicatePaymentsSkipped = 0;
    const errors: string[] = [];

    if (sources.length === 0) {
        await prisma.settings.upsert({
            where: { id: "global" },
            update: {
                ...(lookbackDays === undefined ? { paymentEmailLookbackDays: effectiveLookbackDays } : {}),
                paymentLastScanAt: new Date(),
                paymentLastScanResult: JSON.stringify({
                    scannedAt: new Date().toISOString(),
                    totalSources: 0,
                    scannedMessages: 0,
                    newPaymentsFound: 0,
                    autoAttributed: 0,
                    unmatched: 0,
                    duplicatePaymentsSkipped: 0,
                    lookbackDays: effectiveLookbackDays,
                    errors: []
                })
            },
            create: {
                id: "global",
                ...(lookbackDays === undefined ? { paymentEmailLookbackDays: effectiveLookbackDays } : {}),
                paymentLastScanAt: new Date()
            }
        }).catch(() => {});

        return {
            success: true,
            totalSources: 0,
            scannedMessages: 0,
            newPaymentsFound: 0,
            autoAttributed: 0,
            unmatched: 0,
            duplicatePaymentsSkipped: 0,
            errors: []
        };
    }

    for (const src of sources) {
        let client: ImapFlow | null = null;
        try {
            const pass = decryptData(src.pass);
            client = new ImapFlow({
                host: src.host,
                port: src.port,
                secure: src.secure,
                auth: {
                    user: src.user,
                    pass: pass
                },
                logger: false
            });

            await client.connect();
            const mailboxName = src.mailbox || "INBOX";
            const lock = await client.getMailboxLock(mailboxName);

            try {
                let messages;
                if (effectiveLookbackDays && effectiveLookbackDays > 0) {
                    const sinceDate = new Date();
                    sinceDate.setDate(sinceDate.getDate() - effectiveLookbackDays);
                    const lookbackLabel = effectiveLookbackDays === 1 ? "Today (1 day lookback)" : `${effectiveLookbackDays} days lookback`;
                    logger.addLog("INFO", "SYSTEM", `[PAYMENT-SCRAPER] Scanning source "${src.name}" (${src.user}) in mailbox "${mailboxName}" since ${sinceDate.toLocaleDateString()} (${lookbackLabel})`);
                    messages = client.fetch(
                        { since: sinceDate },
                        { uid: true, envelope: true, source: true }
                    );
                } else {
                    const status = await client.status(mailboxName, { messages: true });
                    const totalMsgs = (status && status.messages) ? status.messages : 0;
                    const startSeq = Math.max(1, totalMsgs - 300);
                    logger.addLog("INFO", "SYSTEM", `[PAYMENT-SCRAPER] Scanning source "${src.name}" (${src.user}) in mailbox "${mailboxName}" across sequence ${startSeq}:* (last ${totalMsgs - startSeq + 1} messages)`);
                    messages = client.fetch(
                        `${startSeq}:*`,
                        { uid: true, envelope: true, source: true }
                    );
                }

                let highestUid = src.lastUid || 0;

                for await (const msg of messages) {
                    scannedMessages++;
                    const uidStr = String(msg.uid);
                    if (msg.uid > highestUid) {
                        highestUid = msg.uid;
                    }

                    try {
                        if (!msg.source) continue;
                        const parsed: ParsedMail = await simpleParser(msg.source);
                        const scraped = parsePaymentEmail(parsed, uidStr);

                        if (scraped) {
                            // Check if transaction was already processed
                            const existing = await prisma.paymentTransaction.findFirst({
                                where: {
                                    provider: scraped.provider,
                                    externalTxId: scraped.externalTxId
                                }
                            });

                            if (!existing) {
                                newPaymentsFound++;
                                logger.addLog("INFO", "SYSTEM", `[PAYMENT-SCRAPER] Detected inbound payment: ${scraped.provider} $${scraped.amount.toFixed(2)} from "${scraped.senderName || scraped.senderHandle || scraped.senderEmail || 'Unknown'}" (TxID: ${scraped.externalTxId})`);
                                
                                // Match with user
                                const matchedUser = await matchPaymentToUser(scraped);

                                if (matchedUser) {
                                    // Auto-evaluate payment threshold and apply subscription or credit
                                    const { periodGrantedText, thresholdResult } = await applySubscriptionForPayment(matchedUser, scraped);
                                    autoAttributed++;

                                    const isFullFulfillment = thresholdResult.action === "FULL_YEARLY" || thresholdResult.action === "FULL_MONTHLY";

                                    await prisma.paymentTransaction.create({
                                        data: {
                                            sourceId: src.id,
                                            provider: scraped.provider,
                                            externalTxId: scraped.externalTxId,
                                            senderName: scraped.senderName || null,
                                            senderEmail: scraped.senderEmail || null,
                                            senderHandle: scraped.senderHandle || null,
                                            amount: scraped.amount,
                                            currency: scraped.currency,
                                            note: scraped.note || null,
                                            emailSubject: scraped.emailSubject,
                                            emailDate: scraped.emailDate,
                                            emailUid: uidStr,
                                            matchedUserId: matchedUser.id,
                                            status: "PROCESSED",
                                            appliedSubscription: isFullFulfillment,
                                            subscriptionPeriodGranted: periodGrantedText,
                                            rawPayload: JSON.stringify({
                                                snippet: scraped.rawSnippet,
                                                autoMatched: true,
                                                thresholdAction: thresholdResult.action,
                                                accountCredit: thresholdResult.newAccountCredit
                                            })
                                        }
                                    });
                                } else {
                                    // Record unmatched payment
                                    unmatched++;
                                    await prisma.paymentTransaction.create({
                                        data: {
                                            sourceId: src.id,
                                            provider: scraped.provider,
                                            externalTxId: scraped.externalTxId,
                                            senderName: scraped.senderName || null,
                                            senderEmail: scraped.senderEmail || null,
                                            senderHandle: scraped.senderHandle || null,
                                            amount: scraped.amount,
                                            currency: scraped.currency,
                                            note: scraped.note || null,
                                            emailSubject: scraped.emailSubject,
                                            emailDate: scraped.emailDate,
                                            emailUid: uidStr,
                                            status: "UNMATCHED",
                                            appliedSubscription: false,
                                            rawPayload: JSON.stringify({
                                                snippet: scraped.rawSnippet,
                                                autoMatched: false
                                            })
                                        }
                                    });
                                }
                            } else {
                                duplicatePaymentsSkipped++;
                            }
                        }
                    } catch (parseMsgErr: any) {
                        logger.addLog("WARN", "SYSTEM", `[PAYMENT-SCRAPER] Error parsing message UID ${msg.uid} on source "${src.name}": ${parseMsgErr.message}`);
                    }
                }

                // Update source last scanned timestamp and status
                await prisma.paymentEmailSource.update({
                    where: { id: src.id },
                    data: {
                        lastScannedAt: new Date(),
                        lastUid: highestUid,
                        lastStatus: `Active: Scanned OK at ${new Date().toLocaleTimeString()} (${scannedMessages} msgs checked)`
                    }
                });

            } finally {
                lock.release();
            }

            await client.logout();
        } catch (srcErr: any) {
            const errMsg = `Source "${src.name}" (${src.user}): ${srcErr.message || String(srcErr)}`;
            errors.push(errMsg);
            logger.addLog("ERROR", "SYSTEM", `[PAYMENT-SCRAPER-ERROR] ${errMsg}`);
            
            await prisma.paymentEmailSource.update({
                where: { id: src.id },
                data: {
                    lastScannedAt: new Date(),
                    lastStatus: `Error: ${srcErr.message || String(srcErr)}`
                }
            }).catch(() => {});

            if (client) {
                try {
                    await client.logout();
                } catch (_) {}
            }
        }
    }

    const summaryResult = {
        scannedAt: new Date().toISOString(),
        totalSources: sources.length,
        scannedMessages,
        newPaymentsFound,
        autoAttributed,
        unmatched,
        duplicatePaymentsSkipped,
        lookbackDays: effectiveLookbackDays,
        errors
    };

    // Update global settings
    await prisma.settings.upsert({
        where: { id: "global" },
        update: {
            ...(lookbackDays === undefined ? { paymentEmailLookbackDays: effectiveLookbackDays } : {}),
            paymentLastScanAt: new Date(),
            paymentLastScanResult: JSON.stringify(summaryResult)
        },
        create: {
            id: "global",
            ...(lookbackDays === undefined ? { paymentEmailLookbackDays: effectiveLookbackDays } : {}),
            paymentLastScanAt: new Date(),
            paymentLastScanResult: JSON.stringify(summaryResult)
        }
    });

    return {
        success: errors.length === 0,
        totalSources: sources.length,
        scannedMessages,
        newPaymentsFound,
        autoAttributed,
        unmatched,
        duplicatePaymentsSkipped,
        errors
    };
}
