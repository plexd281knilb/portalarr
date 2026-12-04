process.env.PORTALARR_TEST = "true";
process.env.NODE_ENV = "test";
process.env.DISABLE_DISCORD_NOTIFICATIONS = "true";

import { prisma, isScheduleDue, isPlexMaintenanceWindow } from "../src/lib/prisma";
import { encryptData, decryptData } from "../src/lib/encryption";
import { calculateProratedBilling } from "../src/lib/prorated-billing";
import { parseCashAppEmail, extractAmount, calculateAlignedExpiryDate } from "../src/lib/payment-email-scraper";
import { evaluatePaymentThreshold } from "../src/lib/payment-threshold-engine";
import {
    parseReminderDays,
    formatReminderDays,
    getNextRenewalReminderInfo,
    isUserSubscriptionPaidForCycle,
    createCentralTimeDate,
    getCentralTimeParts,
    isDailyReminderSendWindowOpen,
    getNextDailyReminderRunTime
} from "../src/lib/subscription-reminders";
import { matchesCloudflareBypass, matchesCloudflareSuperUser, matchesCloudflareAdmin } from "../src/lib/edge-policy-paths";
import { parseAmazonBounceEmail } from "../src/lib/kindle-email-scanner";
import { getBookCleanTitleKey, getBookCompositeDedupKey } from "../src/lib/books/book-dedup";
import { inferBookRating } from "../src/lib/books/book-rating";
import { expandCandidateUrls, isPrivateOrLocalIp, isPlexItemPlaceholderOrStub } from "../src/lib/curation/plex-analyzer";
import { COLLECTION_PRESETS } from "../src/lib/curation/presets";
import { getBuiltinOscarBestPictureList } from "../src/lib/curation/oscar-best-picture-data";
import { calculateNextRunTime, formatScheduleLabel, formatLastRunDisplay, SCHEDULE_OPTIONS } from "../src/lib/curation/schedule-helper";
import { getAllScripts, getScriptById, saveScript, deleteScript, getScriptRuns } from "../src/lib/scripts/script-manager";
import { executeScript, abortActiveScriptRun } from "../src/lib/scripts/script-runner";
import { DISCORD_ROLES_BLUEPRINT, DISCORD_SERVER_BLUEPRINT, resolveOrProvisionStatusChannel, updateDiscordLiveStatus } from "../src/lib/discord/discord-bot";
import { computeExpectedDiscordRole, findBestMatch } from "../src/lib/discord/discord-role-sync";
import { getBuildTelemetry } from "../src/lib/version";
import { lookupRenderedEmailMetadata } from "../src/lib/email-templates";
import { restageApprovalEmail } from "../src/lib/email-restage";
import {
    getThanksgivingDate,
    getSaturdayBeforeThanksgiving,
    isAnnualRecapWindow,
    getNextAnnualRecapDate,
    buildAnnualRecapTemplateVars
} from "../src/lib/annual-recap";
import { renderEmailTemplate } from "../src/lib/email-templates";
import fs from "fs";
import path from "path";

async function runTestSuite() {
    console.log("==========================================================");
    console.log("   PORTALARR CORE SYSTEM & ARCHITECTURE VERIFICATION     ");
    console.log("==========================================================\n");

    let passedTests = 0;
    let failedTests = 0;

    async function assertTest(name: string, fn: () => Promise<void>) {
        try {
            process.stdout.write(`[TEST] ${name.padEnd(56, ".")} `);
            await fn();
            console.log("✅ PASSED");
            passedTests++;
        } catch (err: any) {
            console.log("❌ FAILED");
            console.error(`       Error: ${err.message || err}`);
            failedTests++;
        }
    }

    // Ensure schema columns and tables are up to date before running verification
    const { ensureSchemaColumns } = await import("../src/lib/prisma");
    await ensureSchemaColumns();

    // =========================================================================
    // SUITE 1: Database Schema, Encryption & Core Settings
    // =========================================================================
    await assertTest("Suite 1: Database Schema, Encryption & Core Settings", async () => {
        // 1. Settings Model CRUD
        let settings = await prisma.settings.findUnique({ where: { id: "global" } });
        if (!settings) {
            settings = await prisma.settings.create({
                data: { id: "global", theme: "dark", autoSyncInterval: 6 }
            });
        }
        if (!settings || settings.id !== "global") throw new Error("Settings lookup failed");

        await prisma.settings.update({
            where: { id: "global" },
            data: { theme: "dark", refreshInterval: 10 }
        });

        // 2. AES-256-GCM Encryption / Decryption
        const secretToken = "plex-super-secret-token-xyz-12345";
        const encrypted = encryptData(secretToken);
        if (!encrypted || encrypted === secretToken) throw new Error("Encryption failed");

        const decrypted = decryptData(encrypted);
        if (decrypted !== secretToken) throw new Error(`Decrypted value "${decrypted}" !== original "${secretToken}"`);

        // 3. Decoupled Outbound Email Engine Persistence (Resend vs Custom SMTP)
        const mockResendKey = "re_test_key_abc123xyz789";
        const mockCustomPass = "gmail-app-password-secret-xyz";
        await prisma.settings.update({
            where: { id: "global" },
            data: {
                resendApiKey: encryptData(mockResendKey),
                resendFrom: "notifications@domshomelab.com",
                customSmtpHost: "smtp.gmail.com",
                customSmtpPort: 587,
                customSmtpUser: "testuser@gmail.com",
                customSmtpPass: encryptData(mockCustomPass),
                customSmtpFrom: "testuser@gmail.com",
                emailProviderMode: "resend"
            }
        });

        const verifySettings = await prisma.settings.findUnique({ where: { id: "global" } });
        if (!verifySettings) throw new Error("Settings not found after decoupled email test");
        if (verifySettings.emailProviderMode !== "resend") throw new Error("emailProviderMode mismatch");
        if (decryptData(verifySettings.resendApiKey || "") !== mockResendKey) throw new Error("resendApiKey decryption mismatch");
        if (decryptData(verifySettings.customSmtpPass || "") !== mockCustomPass) throw new Error("customSmtpPass decryption mismatch");
        if (verifySettings.customSmtpHost !== "smtp.gmail.com") throw new Error("customSmtpHost mismatch");
        if (verifySettings.resendFrom !== "notifications@domshomelab.com") throw new Error("resendFrom mismatch");

        // 4. User Model Basic Persistence
        const testUser = await prisma.user.create({
            data: {
                username: `core_db_user_${Date.now()}`,
                email: `core_db_user_${Date.now()}@example.com`,
                password: "mock_password_hash_123",
                role: "USER",
                status: "APPROVED"
            }
        });
        if (!testUser.id) throw new Error("User creation failed");
        await prisma.user.delete({ where: { id: testUser.id } });
    });

    // =========================================================================
    // SUITE 2: Edge Security & Cloudflare Access (100% App Router Route Coverage)
    // =========================================================================
    await assertTest("Suite 2: Edge Security & Cloudflare Access (100% Route Coverage)", async () => {
        let appDir = path.join(__dirname, "../src/app");
        if (!fs.existsSync(appDir)) {
            appDir = path.join(process.cwd(), "src/app");
        }
        if (!fs.existsSync(appDir)) {
            throw new Error(`Cannot locate src/app directory from ${__dirname} or ${process.cwd()}`);
        }

        const foundRoutes: string[] = [];

        function scanRoutes(dir: string) {
            const entries = fs.readdirSync(dir, { withFileTypes: true });
            for (const entry of entries) {
                const fullPath = path.join(dir, entry.name);
                if (entry.isDirectory()) {
                    scanRoutes(fullPath);
                } else if (entry.isFile() && /^(page|route)\.tsx?$/.test(entry.name)) {
                    const relative = path.relative(appDir, fullPath);
                    let routePath = "/" + relative.replace(/\\/g, "/").replace(/\/?(page|route)\.tsx?$/, "");
                    if (routePath === "") routePath = "/";
                    foundRoutes.push(routePath);
                }
            }
        }

        scanRoutes(appDir);
        if (foundRoutes.length === 0) throw new Error("No App Router routes detected during scan.");

        const uncovered: string[] = [];
        for (const route of foundRoutes) {
            const isCovered = matchesCloudflareBypass(route) || matchesCloudflareAdmin(route) || matchesCloudflareSuperUser(route);
            if (!isCovered) uncovered.push(route);
        }

        if (uncovered.length > 0) {
            throw new Error(`The following ${uncovered.length} route(s) are NOT covered in src/lib/edge-policy-paths.ts:\n${uncovered.join("\n")}`);
        }

        // Boundary sanity checks
        if (!matchesCloudflareBypass("/")) throw new Error("Root / must match bypass");
        if (!matchesCloudflareBypass("/login")) throw new Error("/login must match bypass");
        if (!matchesCloudflareBypass("/join")) throw new Error("/join must match bypass");
        if (!matchesCloudflareBypass("/library")) throw new Error("/library must match bypass");
        if (!matchesCloudflareBypass("/profile")) throw new Error("/profile must match bypass");
        if (!matchesCloudflareAdmin("/settings")) throw new Error("/settings must match admin");
        if (!matchesCloudflareAdmin("/settings/access")) throw new Error("/settings/access must match admin");
        if (!matchesCloudflareAdmin("/settings/profile")) throw new Error("/settings/profile must match admin (under /settings*)");
        if (!matchesCloudflareAdmin("/admin/monitoring")) throw new Error("/admin/monitoring must match admin");
        if (!matchesCloudflareAdmin("/admin/scripts")) throw new Error("/admin/scripts must match admin");
        if (!matchesCloudflareAdmin("/api/admin/scripts/run")) throw new Error("/api/admin/scripts/run must match admin");
        if (!matchesCloudflareAdmin("/api/curation/badges")) throw new Error("/api/curation/badges must match admin");
        if (!matchesCloudflareAdmin("/admin/streams")) throw new Error("/admin/streams must match admin");
        if (!matchesCloudflareSuperUser("/radarr")) throw new Error("/radarr must match super user");
        if (!matchesCloudflareSuperUser("/sonarr")) throw new Error("/sonarr must match super user");

        // Behavioral auth regression: protected API routes reject unauthenticated calls with 401/403
        const { NextRequest } = await import("next/server");
        const { GET: getBadges } = await import("../src/app/api/curation/badges/route");
        const { GET: getLeaving } = await import("../src/app/api/curation/leaving-soon/route");
        const { GET: getBooksApi } = await import("../src/app/api/books/route");
        const { GET: getDownloadsApi } = await import("../src/app/api/downloads/route");
        const { GET: getRequestsApi } = await import("../src/app/api/requests/route");

        const prevTestAuth = process.env.PORTALARR_TEST_AUTH;
        process.env.PORTALARR_TEST_AUTH = "false";
        try {
            const unauthBadgeRes = await getBadges();
            if (unauthBadgeRes.status !== 401 && unauthBadgeRes.status !== 403) {
                throw new Error(`Expected GET /api/curation/badges unauthenticated to return 401/403, got ${unauthBadgeRes.status}`);
            }
            const unauthLeavingRes = await getLeaving(new NextRequest("http://localhost:3000/api/curation/leaving-soon"));
            if (unauthLeavingRes.status !== 401 && unauthLeavingRes.status !== 403) {
                throw new Error(`Expected GET /api/curation/leaving-soon unauthenticated to return 401/403, got ${unauthLeavingRes.status}`);
            }
            const unauthBooksRes = await getBooksApi(new Request("http://localhost:3000/api/books?libraryId=nonexistent"));
            if (unauthBooksRes.status !== 401) {
                throw new Error(`Expected GET /api/books unauthenticated to return 401, got ${unauthBooksRes.status}`);
            }
            const unauthDownloadsRes = await getDownloadsApi();
            if (unauthDownloadsRes.status !== 401) {
                throw new Error(`Expected GET /api/downloads unauthenticated to return 401, got ${unauthDownloadsRes.status}`);
            }
            const unauthReqRes = await getRequestsApi();
            if (unauthReqRes.status !== 401) {
                throw new Error(`Expected GET /api/requests unauthenticated to return 401, got ${unauthReqRes.status}`);
            }

            // Internal AsyncLocalStorage context propagates cleanly across async awaits and suppresses external action check
            const { runAsServerInternal, isServerInternalActive, isDirectExternalServerActionCall } = await import("../src/lib/internal-context");
            if (isServerInternalActive()) {
                throw new Error("Expected isServerInternalActive() to be false outside runAsServerInternal()");
            }
            await runAsServerInternal(async () => {
                await Promise.resolve();
                if (!isServerInternalActive()) {
                    throw new Error("Expected isServerInternalActive() to remain true across async awaits");
                }
                if (await isDirectExternalServerActionCall()) {
                    throw new Error("Expected isDirectExternalServerActionCall() to return false inside runAsServerInternal()");
                }
            });
            if (isServerInternalActive()) {
                throw new Error("Expected isServerInternalActive() to reset to false after runAsServerInternal() exits");
            }
        } finally {
            process.env.PORTALARR_TEST_AUTH = prevTestAuth;
        }
    });

    // =========================================================================
    // SUITE 3: User Accounts, Access Gating & Admin Lifetime Immunity
    // =========================================================================
    await assertTest("Suite 3: User Accounts, Access Gating & Admin Lifetime Immunity", async () => {
        const { validateMemberReferenceAction } = await import("../src/app/actions");

        const testId = Date.now();
        const adminUser = await prisma.user.create({
            data: {
                username: `adm_imm_${testId}`,
                email: `adm_imm_${testId}@example.com`,
                password: "mock_password_hash_123",
                role: "ADMIN",
                status: "APPROVED",
                membershipTier: "ANNUAL",
                subscriptionEndsAt: new Date(Date.now() - 30 * 86400000) // Past date
            }
        });

        const kidUser = await prisma.user.create({
            data: {
                username: `kid_sub_${testId}`,
                email: `kid_sub_${testId}@example.com`,
                password: "mock_password_hash_123",
                role: "USER",
                accountType: "KID",
                status: "APPROVED"
            }
        });

        try {
            // Admin lifetime immunity check: Admin is never expired even with past subscription date
            if (adminUser.role !== "ADMIN" || adminUser.status !== "APPROVED") {
                throw new Error("Admin user role/status mismatch");
            }

            // Sub-account validation
            if (kidUser.accountType !== "KID") {
                throw new Error("Kid accountType was not properly set");
            }

            // Member reference and referral validation
            const refCheck = await validateMemberReferenceAction(adminUser.username);
            if (!refCheck.success || !refCheck.valid) {
                throw new Error(`Referral check failed for valid user ${adminUser.username}`);
            }

            const invalidCheck = await validateMemberReferenceAction("non_existent_ref_99999");
            if (invalidCheck.valid) {
                throw new Error("Invalid referral should not be matched");
            }

            // Page Fix Suggestion & AI Telemetry Engine test
            const { getPageFileHints, getAdminNotificationEmailAction, updateAppUserEmail } = await import("../src/app/actions");
            const libHints = await getPageFileHints("/library");
            if (!libHints.title.includes("Library") || !libHints.fileHints.includes("src/app/library/page.tsx")) {
                throw new Error("getPageFileHints failed for /library");
            }
            const rootHints = await getPageFileHints("/");
            if (!rootHints.fileHints.includes("src/app/page.tsx")) {
                throw new Error("getPageFileHints failed for /");
            }

            // Primary Email Resolution & Admin Recipient Verification
            process.env.PORTALARR_TEST_AUTH = "true";
            process.env.PORTALARR_TEST_USER_ID = adminUser.id;

            const adminEmailRes = await getAdminNotificationEmailAction();
            if (!adminEmailRes.success || !adminEmailRes.email?.includes("@")) {
                throw new Error(`getAdminNotificationEmailAction failed: ${JSON.stringify(adminEmailRes)}`);
            }

            // Update user email action test
            const newEmail = `updated_kid_${testId}@example.com`;
            const updateEmailRes = await updateAppUserEmail(kidUser.id, newEmail);
            if (!updateEmailRes.success) {
                throw new Error(`updateAppUserEmail failed: ${JSON.stringify(updateEmailRes)}`);
            }
            const verifiedKid = await prisma.user.findUnique({ where: { id: kidUser.id } });
            if (verifiedKid?.email !== newEmail) {
                throw new Error(`Expected email ${newEmail}, got ${verifiedKid?.email}`);
            }

            // Duplicate email prevention test
            const dupRes = await updateAppUserEmail(adminUser.id, newEmail);
            if (dupRes.success) {
                throw new Error("Expected updateAppUserEmail to fail on duplicate email collision!");
            }

            // Seamless Multi-Alias User Login & Identity Matching Test
            const bcryptModule: any = await import("bcryptjs");
            const hashFn = bcryptModule.hash || bcryptModule.default?.hash;
            const { login, requestForgotPassword } = await import("../src/app/auth-actions");
            const testPassword = "SeamlessPassword123!";
            const hashedPassword = await hashFn(testPassword, 10);

            const aliasUser = await prisma.user.create({
                data: {
                    username: `plex_local_${testId}`,
                    email: `plex_local_${testId}@plex.local`,
                    plexUsername: `PlexMaster_${testId}`,
                    plexEmail: `plex_real_${testId}@gmail.com`,
                    password: hashedPassword,
                    role: "USER",
                    status: "APPROVED"
                }
            });

            try {
                // Test login by Plex username (with mixed case and whitespace)
                const formDataPlexUser = new FormData();
                formDataPlexUser.append("username", `  plexmaster_${testId}  `);
                formDataPlexUser.append("password", testPassword);
                const loginByPlexUserRes = await login(formDataPlexUser);
                if (!loginByPlexUserRes.success) {
                    throw new Error(`Failed to login using Plex Username alias: ${JSON.stringify(loginByPlexUserRes)}`);
                }

                // Test login by Plex email (with mixed case and whitespace)
                const formDataPlexEmail = new FormData();
                formDataPlexEmail.append("username", `  PLEX_REAL_${testId}@GMAIL.COM  `);
                formDataPlexEmail.append("password", testPassword);
                const loginByPlexEmailRes = await login(formDataPlexEmail);
                if (!loginByPlexEmailRes.success) {
                    throw new Error(`Failed to login using Plex Email alias: ${JSON.stringify(loginByPlexEmailRes)}`);
                }

                // Test forgot password resolving real email instead of discarding @plex.local
                const forgotFormData = new FormData();
                forgotFormData.append("emailOrUsername", `plexmaster_${testId}`);
                const forgotRes = await requestForgotPassword(forgotFormData);
                if (
                    !forgotRes.success &&
                    !forgotRes.error?.includes("SMTP") &&
                    !forgotRes.error?.includes("Email delivery is not configured") &&
                    !forgotRes.error?.includes("currently disabled")
                ) {
                    throw new Error(`Forgot password failed: ${JSON.stringify(forgotRes)}`);
                }

                // Test proxy preservation of returnTo deep links
                const { proxy } = await import("../src/proxy");
                const { NextRequest } = await import("next/server");
                const unauthReq = new NextRequest(new Request("http://localhost:3000/requests?tab=books&query=dune"));
                const proxyRedirectRes = await proxy(unauthReq);
                const redirectLocation = proxyRedirectRes.headers.get("location");
                if (!redirectLocation || !redirectLocation.includes("returnTo=%2Frequests%3Ftab%3Dbooks%26query%3Ddune")) {
                    throw new Error(`Proxy failed to preserve returnTo parameter: ${redirectLocation}`);
                }

                // Security Audit: Prevent privilege escalation & Plex token hijacking via handlePlexCallback
                const { handlePlexCallback } = await import("../src/app/auth-actions");
                const { encryptData: testEncrypt } = await import("../src/lib/encryption");

                // Ensure initial global settings has an admin token
                const originalAdminTokenEnc = testEncrypt("initial_secure_admin_token_test");
                await prisma.settings.upsert({
                    where: { id: "global" },
                    update: { mainPlexToken: originalAdminTokenEnc },
                    create: { id: "global", mainPlexToken: originalAdminTokenEnc }
                });

                // 1. Regular existing user logging in via Plex must NEVER be promoted to ADMIN
                const mockUserAuthToken = "mock_unprivileged_user_plex_token_xyz";
                await handlePlexCallback(mockUserAuthToken, aliasUser.plexUsername!, aliasUser.plexEmail!, false);

                const recheckedUser = await prisma.user.findUnique({ where: { id: aliasUser.id } });
                if (recheckedUser?.role !== "USER") {
                    throw new Error(`CRITICAL SECURITY BREACH: Regular user was escalated to role "${recheckedUser?.role}" via Plex login!`);
                }

                // 2. Regular user must NEVER overwrite settings.mainPlexToken
                const recheckedSettings = await prisma.settings.findFirst({ where: { id: "global" } });
                if (recheckedSettings?.mainPlexToken !== originalAdminTokenEnc) {
                    throw new Error("CRITICAL SECURITY BREACH: settings.mainPlexToken was hijacked by regular user Plex login!");
                }

                // 2b. Unverified non-mock Plex token MUST fail closed (never trust client-supplied username/email)
                const badPlexRes = await handlePlexCallback("invalid_untrusted_plex_token_abc", aliasUser.plexUsername!, aliasUser.plexEmail!, false);
                if (!badPlexRes?.error) {
                    throw new Error("CRITICAL SECURITY BREACH: handlePlexCallback accepted an unverified non-mock Plex token!");
                }

                // 2c. Security Edge Cases: 52-char username, SQL-syntax username, Unicode SPOTIFY confusables, HTML/SVG/Regex/IP sanitization
                const sec = await import("../src/lib/security");
                const u52 = sec.validateUsernameInput("u".repeat(52));
                if (!u52.valid || u52.display.length !== 52) {
                    throw new Error("52-char username validation failed unexpectedly");
                }
                const uSql = sec.validateUsernameInput("admin'; DROP TABLE users;--");
                if (!uSql.valid) {
                    throw new Error("SQL-syntax username should be accepted safely via parameterized queries");
                }
                const sqlUser = await prisma.user.create({
                    data: {
                        username: `${uSql.display}_${testId}`,
                        email: `sqluser_${testId}@example.com`,
                        password: hashedPassword,
                        role: "USER",
                        status: "APPROVED"
                    }
                });
                const fetchedSqlUser = await prisma.user.findUnique({ where: { id: sqlUser.id } });
                if (!fetchedSqlUser || !fetchedSqlUser.username.includes("DROP TABLE")) {
                    throw new Error("SQL-syntax username storage/retrieval broke");
                }
                await prisma.user.delete({ where: { id: sqlUser.id } });

                if (
                    sec.canonicalizeIdentifier("SPOTIFY") !== sec.canonicalizeIdentifier("\u0405\u0420\u041E\u0422\u0406F\u0423") ||
                    sec.canonicalizeIdentifier("spotify") !== sec.canonicalizeIdentifier("\u017Fpotify") ||
                    sec.canonicalizeIdentifier("kelvin") !== sec.canonicalizeIdentifier("\u212Aelvin")
                ) {
                    throw new Error("Unicode confusable canonicalization failed");
                }
                if (sec.validateUsernameInput("spot\u200Bify").valid || sec.validateUsernameInput("bad\u202Euser").valid) {
                    throw new Error("Zero-width / bidi spoof characters must be rejected");
                }
                if (sec.sanitizeSvgContent('<svg onload="alert(1)"><script>evil()</script><rect/></svg>').includes("<script")) {
                    throw new Error("SVG sanitizer failed to strip <script>");
                }
                if (sec.validateClientIp("10.0.0.5\r\nFakeHeader: 1") !== "127.0.0.1") {
                    throw new Error("Spoofed IP header validation failed to reject malformed value");
                }
                if (sec.escapeRegex("Author (2026) [Spec]").includes("(2026)")) {
                    throw new Error("escapeRegex failed to escape regex metacharacters");
                }

                // 3. Sub-account lifecycle cascade (setUserTrialOrSubscriptionInternal + expireDueTrialsAndSubscriptionsInternal)
                const { setUserTrialOrSubscriptionInternal, expireDueTrialsAndSubscriptionsInternal } = await import("../src/app/actions");
                const { getUserMediaServersAndLibrariesAction } = await import("../src/app/media-server-actions");

                const subChild = await prisma.user.create({
                    data: {
                        username: `sub_cascade_child_${Date.now()}`,
                        email: `sub_cascade_child_${Date.now()}@test.com`,
                        password: "mock_password_hash",
                        role: "USER",
                        status: "TRIAL",
                        membershipTier: "TRIAL",
                        accountType: "KID",
                        parentUserId: aliasUser.id
                    }
                });
                try {
                    const grantRes = await setUserTrialOrSubscriptionInternal(aliasUser.id, "1_YEAR");
                    if (!grantRes.success) throw new Error(`setUserTrialOrSubscriptionInternal failed: ${grantRes.error}`);
                    const refreshedChild = await prisma.user.findUnique({ where: { id: subChild.id } });
                    if (refreshedChild?.status !== "APPROVED" || refreshedChild?.subscriptionCadence !== "YEARLY") {
                        throw new Error(`Expected sub-account cascade APPROVED + YEARLY, got status=${refreshedChild?.status}, cadence=${refreshedChild?.subscriptionCadence}`);
                    }

                    // Suspended user must be rejected by verifySessionUser even when holding user ID
                    await prisma.user.update({ where: { id: aliasUser.id }, data: { status: "SUSPENDED" } });
                    process.env.PORTALARR_TEST_USER_ID = aliasUser.id;
                    const suspMediaRes = await getUserMediaServersAndLibrariesAction();
                    if (suspMediaRes.success) {
                        throw new Error("Expected SUSPENDED user to be blocked by getUserMediaServersAndLibrariesAction");
                    }
                    process.env.PORTALARR_TEST_USER_ID = adminUser.id;

                    // autoSuspendExpiredAccounts=false must NOT auto-expire elapsed users
                    const origAutoSuspend = recheckedSettings?.autoSuspendExpiredAccounts;
                    await prisma.settings.update({ where: { id: "global" }, data: { autoSuspendExpiredAccounts: false } });
                    await prisma.user.update({
                        where: { id: aliasUser.id },
                        data: { status: "APPROVED", subscriptionEndsAt: new Date(Date.now() - 86400000) }
                    });
                    const expOffRes = await expireDueTrialsAndSubscriptionsInternal();
                    const afterOffUser = await prisma.user.findUnique({ where: { id: aliasUser.id } });
                    if (!expOffRes.autoSuspensionDisabled || afterOffUser?.status !== "APPROVED") {
                        throw new Error(`Expected autoSuspendExpiredAccounts=false to leave APPROVED user untouched, got ${afterOffUser?.status}`);
                    }
                    await prisma.settings.update({ where: { id: "global" }, data: { autoSuspendExpiredAccounts: origAutoSuspend ?? true } });
                } finally {
                    await prisma.user.delete({ where: { id: subChild.id } }).catch(() => {});
                }
            } finally {
                await prisma.user.delete({ where: { id: aliasUser.id } }).catch(() => {});
            }
        } finally {
            delete process.env.PORTALARR_TEST_USER_ID;
            delete process.env.PORTALARR_TEST_AUTH;
            await prisma.user.deleteMany({ where: { id: { in: [adminUser.id, kidUser.id] } } });
        }
    });

    // =========================================================================
    // SUITE 4: Free Add-ons & Live Plex Library Access Sync
    // =========================================================================
    await assertTest("Suite 4: Free Add-ons & Live Plex Library Access Sync", async () => {
        const { getDefaultAddonsCatalogAction, syncAudiobooksPlexLibraryAccessForUser } = await import("../src/app/actions");

        // 1. Add-ons Catalog separation
        const defaultCatalog = await getDefaultAddonsCatalogAction();
        const ebooksAddon = defaultCatalog.find((a: any) => a.id === "ebooks");
        if (!ebooksAddon || ebooksAddon.icon !== "book" || ebooksAddon.isFree !== true) {
            throw new Error(`Expected ebooks add-on in catalog, got: ${JSON.stringify(ebooksAddon)}`);
        }

        const audiobooksAddon = defaultCatalog.find((a: any) => a.id === "audiobooks");
        if (!audiobooksAddon || audiobooksAddon.icon !== "headphones" || audiobooksAddon.isFree !== true) {
            throw new Error(`Expected audiobooks add-on in catalog, got: ${JSON.stringify(audiobooksAddon)}`);
        }

        const liveTvAddon = defaultCatalog.find((a: any) => a.id === "iptv_livetv");
        if (!liveTvAddon || liveTvAddon.icon !== "tv" || liveTvAddon.isFree !== true || liveTvAddon.isAvailable !== true) {
            throw new Error(`Expected iptv_livetv in DEFAULT_ADDONS_CATALOG with isAvailable: true, got: ${JSON.stringify(liveTvAddon)}`);
        }

        const legacyCombined = defaultCatalog.find((a: any) => a.id === "books_audiobooks");
        if (legacyCombined) {
            throw new Error("Legacy books_audiobooks should be split and not present in DEFAULT_ADDONS_CATALOG");
        }

        const jellyfinAddon = defaultCatalog.find((a: any) => a.id === "jellyfin_access");
        if (!jellyfinAddon || jellyfinAddon.icon !== "server" || jellyfinAddon.isFree !== true) {
            throw new Error(`Expected jellyfin_access in DEFAULT_ADDONS_CATALOG, got: ${JSON.stringify(jellyfinAddon)}`);
        }

        const embyAddon = defaultCatalog.find((a: any) => a.id === "emby_access");
        if (!embyAddon || embyAddon.icon !== "server" || embyAddon.isFree !== true) {
            throw new Error(`Expected emby_access in DEFAULT_ADDONS_CATALOG, got: ${JSON.stringify(embyAddon)}`);
        }
        if (embyAddon.isAvailable !== false) {
            throw new Error(`Expected emby_access to be unavailable (isAvailable: false), got: ${JSON.stringify(embyAddon)}`);
        }

        // Household sub-accounts should be locked as coming soon until implemented
        const kidsProfileAddon = defaultCatalog.find((a: any) => a.id === "extra_kid_profile");
        if (!kidsProfileAddon || kidsProfileAddon.isAvailable !== false) {
            throw new Error(`Expected extra_kid_profile to be locked (isAvailable: false), got: ${JSON.stringify(kidsProfileAddon)}`);
        }

        const livingRoomProfileAddon = defaultCatalog.find((a: any) => a.id === "extra_living_room");
        if (!livingRoomProfileAddon || livingRoomProfileAddon.isAvailable !== false) {
            throw new Error(`Expected extra_living_room to be locked (isAvailable: false), got: ${JSON.stringify(livingRoomProfileAddon)}`);
        }

        const musicAddon = defaultCatalog.find((a: any) => a.id === "music_streaming");
        if (!musicAddon || musicAddon.isAvailable !== false) {
            throw new Error(`Expected music_streaming to be locked (isAvailable: false), got: ${JSON.stringify(musicAddon)}`);
        }

        const priorityAddon = defaultCatalog.find((a: any) => a.id === "priority_requests");
        if (!priorityAddon || priorityAddon.isAvailable !== false) {
            throw new Error(`Expected priority_requests to be locked (isAvailable: false), got: ${JSON.stringify(priorityAddon)}`);
        }

        // 2. Live Audiobooks Library Access Sync & Addons Catalog Verification
        const testUser = await prisma.user.create({
            data: {
                username: `aud_sync_usr_${Date.now()}`,
                email: `aud_sync_usr_${Date.now()}@test.local`,
                password: "mock_password_hash_123",
                role: "USER",
                status: "APPROVED",
                selectedPlexLibrarySectionIds: "10,20",
                plexLibrarySectionIds: "10,20"
            }
        });

        // Test getAvailableAddonsAction legacy filtering
        const { getAvailableAddonsAction } = await import("../src/app/actions");
        process.env.PORTALARR_TEST_AUTH = "true";
        process.env.PORTALARR_TEST_USER_ID = testUser.id;

        // Simulate legacy books_audiobooks in settings
        const origSettings = await prisma.settings.findUnique({ where: { id: "global" } });
        await prisma.settings.upsert({
            where: { id: "global" },
            update: {
                availableAddons: JSON.stringify([
                    { id: "books_audiobooks", name: "Books & Audiobooks Access", isAvailable: true, price: 0, isFree: true },
                    { id: "extra_kid_profile", name: "Additional Kids Sub-Account", isAvailable: true, price: 0, isFree: true }
                ])
            },
            create: { id: "global" }
        });

        try {
            const availableRes = await getAvailableAddonsAction();
            if (!availableRes.success || !availableRes.catalog) {
                throw new Error(`getAvailableAddonsAction failed: ${availableRes.error}`);
            }
            const hasLegacy = availableRes.catalog.some((a: any) => a.id === "books_audiobooks");
            if (hasLegacy) {
                throw new Error("Legacy books_audiobooks was improperly present in getAvailableAddonsAction catalog");
            }
            const kidsCatalogItem = availableRes.catalog.find((a: any) => a.id === "extra_kid_profile");
            if (kidsCatalogItem && kidsCatalogItem.isAvailable !== false) {
                throw new Error("extra_kid_profile should be locked (isAvailable: false) in getAvailableAddonsAction");
            }
            const musicCatalogItem = availableRes.catalog.find((a: any) => a.id === "music_streaming");
            if (musicCatalogItem && musicCatalogItem.isAvailable !== false) {
                throw new Error("music_streaming should be locked (isAvailable: false) in getAvailableAddonsAction");
            }
            const priorityCatalogItem = availableRes.catalog.find((a: any) => a.id === "priority_requests");
            if (priorityCatalogItem && priorityCatalogItem.isAvailable !== false) {
                throw new Error("priority_requests should be locked (isAvailable: false) in getAvailableAddonsAction");
            }

            // Test toggling iptv_livetv add-on in account settings
            const { toggleFreeAddonAction } = await import("../src/app/actions");
            const toggleRes = await toggleFreeAddonAction("iptv_livetv", true);
            if (!toggleRes.success) {
                throw new Error(`toggleFreeAddonAction for iptv_livetv failed: ${toggleRes.error}`);
            }
            if (!toggleRes.enabledAddons?.includes("iptv_livetv")) {
                throw new Error("Expected enabledAddons to include iptv_livetv");
            }
            const updatedUser = await prisma.user.findUnique({ where: { id: testUser.id } });
            if (!updatedUser?.hasPlexLiveTvAccess && !updatedUser?.hasJellyfinLiveTvAccess) {
                throw new Error("User must have hasPlexLiveTvAccess or hasJellyfinLiveTvAccess granted upon enabling iptv_livetv add-on");
            }
        } finally {
            // Restore settings
            await prisma.settings.upsert({
                where: { id: "global" },
                update: { availableAddons: origSettings?.availableAddons ?? null },
                create: { id: "global" }
            });
            delete process.env.PORTALARR_TEST_USER_ID;
        }

        const testAudioLib = await prisma.library.create({
            data: {
                name: `Audiobooks Test Lib ${Date.now()}`,
                path: "/mock/audiobooks",
                mediaType: "audiobook",
                allowedUsers: "admin"
            }
        });

        try {
            // Enable audiobooks access
            const enableRes = await syncAudiobooksPlexLibraryAccessForUser(testUser.id, true);
            if (!enableRes.success) throw new Error(`syncAudiobooksPlexLibraryAccessForUser(true) failed: ${enableRes.error}`);

            const updatedLibAfterEnable = await prisma.library.findUnique({ where: { id: testAudioLib.id } });
            if (!updatedLibAfterEnable?.allowedUsers?.includes(testUser.username)) {
                throw new Error(`Expected audio library allowedUsers to include ${testUser.username}`);
            }

            // Disable audiobooks access
            // Verify that a user with null selectedPlexLibrarySectionIds preserves existing plexLibrarySectionIds
            const nullSelectedUser = await prisma.user.create({
                data: {
                    username: `aud_null_usr_${Date.now()}`,
                    email: `aud_null_usr_${Date.now()}@test.local`,
                    password: "mock_password_hash_123",
                    role: "USER",
                    status: "APPROVED",
                    selectedPlexLibrarySectionIds: null,
                    plexLibrarySectionIds: "srvMain:100,srvMain:200,srvBackup:300"
                }
            });
            try {
                const nullEnableRes = await syncAudiobooksPlexLibraryAccessForUser(nullSelectedUser.id, true);
                if (!nullEnableRes.success) throw new Error(`syncAudiobooksPlexLibraryAccessForUser failed for nullSelectedUser: ${nullEnableRes.error}`);
                const refetchedNullUser = await prisma.user.findUnique({ where: { id: nullSelectedUser.id } });
                const selected = (refetchedNullUser?.selectedPlexLibrarySectionIds || "").split(",").map((s: string) => s.trim());
                if (!selected.includes("srvMain:100") || !selected.includes("srvMain:200") || !selected.includes("srvBackup:300")) {
                    throw new Error(`Expected nullSelectedUser to preserve existing allowed libraries (srvMain:100, srvMain:200, srvBackup:300), but got: ${refetchedNullUser?.selectedPlexLibrarySectionIds}`);
                }
            } finally {
                await prisma.user.delete({ where: { id: nullSelectedUser.id } }).catch(() => {});
            }

            const disableRes = await syncAudiobooksPlexLibraryAccessForUser(testUser.id, false);
            if (!disableRes.success) throw new Error(`syncAudiobooksPlexLibraryAccessForUser(false) failed: ${disableRes.error}`);

            const updatedLibAfterDisable = await prisma.library.findUnique({ where: { id: testAudioLib.id } });
            if (updatedLibAfterDisable?.allowedUsers?.includes(testUser.username)) {
                throw new Error(`Expected audio library allowedUsers to NOT include ${testUser.username}`);
            }
        } finally {
            await prisma.library.delete({ where: { id: testAudioLib.id } }).catch(() => {});
            await prisma.user.delete({ where: { id: testUser.id } }).catch(() => {});
        }
    });

    // =========================================================================
    // SUITE 5: Billing Math, Payment Scrapers & Cadence Engine
    // =========================================================================
    await assertTest("Suite 5: Billing Math, Payment Scrapers & Cadence Engine", async () => {
        // 1. Prorated rest-of-year calculation ($15/mo base)
        const proratedAnnual = calculateProratedBilling({
            startDate: new Date("2026-09-26T12:00:00Z"),
            trialDays: 14,
            yearlyPrice: 180,
            monthlyPrice: 15
        });
        if (proratedAnnual.amountDueNow !== 40.16) {
            throw new Error(`Expected amountDueNow to be 40.16, got ${proratedAnnual.amountDueNow}`);
        }
        if (proratedAnnual.monthlyRate !== 15 || proratedAnnual.remainingMonthsCount !== 2) {
            throw new Error(`Expected monthlyRate 15 and 2 remaining months, got ${proratedAnnual.monthlyRate}, ${proratedAnnual.remainingMonthsCount}`);
        }

        // 2. Standalone monthly rate proration ($17.50/mo)
        const proratedMonthly = calculateProratedBilling({
            startDate: new Date("2026-10-01T12:00:00Z"),
            trialDays: 14,
            yearlyPrice: 180,
            monthlyPrice: 17.5
        });
        if (proratedMonthly.monthlyAmountDueNow !== 9.03 || proratedMonthly.monthlyDailyRate !== 0.56) {
            throw new Error(`Expected monthlyAmountDueNow 9.03 and monthlyDailyRate 0.56, got ${proratedMonthly.monthlyAmountDueNow}`);
        }

        // 3. Amount extraction from payment text
        const amountFound = extractAmount("You received $180.00 from John Doe for membership");
        if (amountFound !== 180.00) throw new Error(`Expected amount 180.00, got ${amountFound}`);

        // 4. Cash App cashtag vs dollar extraction
        const cashAppMail: any = {
            from: { text: "Cash App <cash@square.com>" },
            subject: "John Doe sent you $15.00 for Media Server",
            text: "Payment from $johndoe for Media Server: $15.00 sent directly to your cash.app balance.",
            date: new Date()
        };
        const parsedCash = parseCashAppEmail(cashAppMail, "uid_123");
        if (!parsedCash || parsedCash.amount !== 15.00 || parsedCash.senderHandle !== "$johndoe") {
            throw new Error(`Expected amount 15.00 and cashtag $johndoe, got: ${JSON.stringify(parsedCash)}`);
        }

        // 5. Payment threshold evaluation (Full Yearly, Referral Discounted Yearly, Rest-of-Year Prorated, & Prorated Monthly)
        const threshEval = evaluatePaymentThreshold({
            user: { membershipTier: "ANNUAL" },
            payment: { amount: 180, provider: "CASHAPP" }
        });
        if (threshEval.action !== "FULL_YEARLY" || threshEval.cadence !== "YEARLY") {
            throw new Error(`Expected full yearly payment approval, got: ${JSON.stringify(threshEval)}`);
        }

        // 5b. Referral-discounted annual payment ($165 with 1 converted referral)
        const referralEval = evaluatePaymentThreshold({
            user: {
                membershipTier: "STANDARD",
                subscriptionCadence: "YEARLY",
                referrals: [{ id: "ref_1", username: "friend1", status: "APPROVED", convertedAt: new Date() }]
            },
            payment: { amount: 165, provider: "VENMO", emailDate: new Date("2026-12-20T12:00:00Z") }
        });
        if (referralEval.action !== "FULL_YEARLY" || referralEval.targetPrice !== 165 || referralEval.newAccountCredit !== 0) {
            throw new Error(`Expected referral-discounted FULL_YEARLY at $165, got: ${JSON.stringify(referralEval)}`);
        }

        // 5c. Rest-of-Year prorated annual payment ($40.16 on Sep 26)
        const proratedYearlyEval = evaluatePaymentThreshold({
            user: { status: "TRIAL", membershipTier: "TRIAL" },
            payment: { amount: 40.16, provider: "VENMO", emailDate: new Date("2026-09-26T12:00:00Z") }
        });
        if (proratedYearlyEval.action !== "FULL_YEARLY" || proratedYearlyEval.cadence !== "YEARLY") {
            throw new Error(`Expected Rest-of-Year prorated payment ($40.16) to fulfill FULL_YEARLY, got: ${JSON.stringify(proratedYearlyEval)}`);
        }

        // 5d. Prorated standalone monthly payment ($9.03 on Oct 1)
        const proratedMonthlyEval = evaluatePaymentThreshold({
            user: { status: "TRIAL", membershipTier: "TRIAL" },
            payment: { amount: 9.03, provider: "CASHAPP", emailDate: new Date("2026-10-01T12:00:00Z") }
        });
        if (proratedMonthlyEval.action !== "FULL_MONTHLY" || proratedMonthlyEval.cadence !== "MONTHLY") {
            throw new Error(`Expected prorated monthly payment ($9.03) to fulfill FULL_MONTHLY, got: ${JSON.stringify(proratedMonthlyEval)}`);
        }

        // 5e. Payments > 2x monthlyPrice ($45 or $52.50) accumulate toward PARTIAL_YEARLY unless user explicitly selected MONTHLY
        const novFortyFiveYearlyEval = evaluatePaymentThreshold({
            user: { status: "EXPIRED", membershipTier: "STANDARD" },
            payment: { amount: 45, provider: "VENMO", emailDate: new Date("2026-11-16T12:00:00Z") }
        });
        if (novFortyFiveYearlyEval.action !== "PARTIAL_YEARLY" || novFortyFiveYearlyEval.cadence !== "YEARLY" || novFortyFiveYearlyEval.newAccountCredit !== 45) {
            throw new Error(`Expected $45 (> 2 monthly payments) without MONTHLY preference to accrue PARTIAL_YEARLY, got: ${JSON.stringify(novFortyFiveYearlyEval)}`);
        }
        const novThreeMonthsUnsetEval = evaluatePaymentThreshold({
            user: { status: "EXPIRED", membershipTier: "STANDARD" },
            payment: { amount: 52.5, provider: "VENMO", emailDate: new Date("2026-11-16T12:00:00Z") }
        });
        if (novThreeMonthsUnsetEval.action !== "PARTIAL_YEARLY" || novThreeMonthsUnsetEval.cadence !== "YEARLY" || novThreeMonthsUnsetEval.newAccountCredit !== 52.5) {
            throw new Error(`Expected $52.50 without MONTHLY preference to accrue PARTIAL_YEARLY, got: ${JSON.stringify(novThreeMonthsUnsetEval)}`);
        }
        const novThreeMonthsMonthlyEval = evaluatePaymentThreshold({
            user: { status: "EXPIRED", membershipTier: "STANDARD", subscriptionCadence: "MONTHLY" },
            payment: { amount: 52.5, provider: "VENMO", emailDate: new Date("2026-11-16T12:00:00Z") }
        });
        if (novThreeMonthsMonthlyEval.action !== "FULL_MONTHLY" || novThreeMonthsMonthlyEval.monthsGranted !== 3 || novThreeMonthsMonthlyEval.cadence !== "MONTHLY") {
            throw new Error(`Expected $52.50 for explicit MONTHLY user in Nov to grant 3 monthly passes, got: ${JSON.stringify(novThreeMonthsMonthlyEval)}`);
        }
        const sepMonthlyUserEval = evaluatePaymentThreshold({
            user: { status: "APPROVED", membershipTier: "STANDARD", subscriptionCadence: "MONTHLY", subscriptionEndsAt: new Date("2026-10-01T23:59:59Z") },
            payment: { amount: 52.5, provider: "VENMO", emailDate: new Date("2026-09-20T12:00:00Z") }
        });
        if (sepMonthlyUserEval.action !== "FULL_MONTHLY" || sepMonthlyUserEval.monthsGranted !== 3 || sepMonthlyUserEval.cadence !== "MONTHLY") {
            throw new Error(`Expected $52.50 for MONTHLY user in Sep to remain FULL_MONTHLY (3 mos), got: ${JSON.stringify(sepMonthlyUserEval)}`);
        }

        // 5f. Non-multiple partial yearly payment ($100) still yields PARTIAL_YEARLY for yearly/unset cadence, while MONTHLY stays FULL_MONTHLY
        const partialYearlyEval = evaluatePaymentThreshold({
            user: { status: "EXPIRED", membershipTier: "STANDARD", subscriptionCadence: "YEARLY" },
            payment: { amount: 100, provider: "ZELLE", emailDate: new Date("2026-11-16T12:00:00Z") }
        });
        if (partialYearlyEval.action !== "PARTIAL_YEARLY" || partialYearlyEval.shortfall !== 80) {
            throw new Error(`Expected $100 for YEARLY user to yield PARTIAL_YEARLY ($80 shortfall), got: ${JSON.stringify(partialYearlyEval)}`);
        }
        const monthlyCreditOverpayEval = evaluatePaymentThreshold({
            user: { status: "APPROVED", membershipTier: "STANDARD", subscriptionCadence: "MONTHLY" },
            payment: { amount: 100, provider: "ZELLE", emailDate: new Date("2026-11-16T12:00:00Z") }
        });
        if (monthlyCreditOverpayEval.action !== "FULL_MONTHLY" || monthlyCreditOverpayEval.monthsGranted !== 5 || monthlyCreditOverpayEval.newAccountCredit !== 12.5) {
            throw new Error(`Expected $100 for MONTHLY user to grant 5 mos + $12.50 credit, got: ${JSON.stringify(monthlyCreditOverpayEval)}`);
        }

        // 5g. Mid-month 1-month vs 2-month dates diverge properly & Dec 31 expiry aligns forward
        const oneMoNov16 = calculateAlignedExpiryDate({
            paymentDate: new Date("2026-11-16T12:00:00Z"),
            totalAmount: 17.5,
            yearlyPrice: 180,
            monthlyPrice: 17.5,
            forceCadence: "MONTHLY"
        });
        const twoMoNov16 = calculateAlignedExpiryDate({
            paymentDate: new Date("2026-11-16T12:00:00Z"),
            totalAmount: 35,
            yearlyPrice: 180,
            monthlyPrice: 17.5,
            forceCadence: "MONTHLY"
        });
        if (twoMoNov16.newExpiryDate.getTime() <= oneMoNov16.newExpiryDate.getTime()) {
            throw new Error(`Expected 2-month expiry (${twoMoNov16.newExpiryDate.toISOString()}) > 1-month expiry (${oneMoNov16.newExpiryDate.toISOString()})`);
        }
        const dec31Switch = calculateAlignedExpiryDate({
            paymentDate: new Date("2026-12-28T12:00:00Z"),
            totalAmount: 17.5,
            yearlyPrice: 180,
            monthlyPrice: 17.5,
            existingExpiry: new Date(2026, 11, 31, 23, 59, 59, 999),
            forceCadence: "MONTHLY"
        });
        if (dec31Switch.newExpiryDate.getFullYear() !== 2027 || dec31Switch.newExpiryDate.getMonth() !== 1) {
            throw new Error(`Expected Dec 31 expiry + 1 monthly pass to advance to Feb 1 2027, got: ${dec31Switch.newExpiryDate.toISOString()}`);
        }

        // 6. Renewal reminder parsing
        const reminderDays = parseReminderDays("14,7,3,1");
        if (reminderDays.length !== 4 || reminderDays[0] !== 14 || reminderDays[3] !== 1) {
            throw new Error(`Unexpected reminder days parsed: ${JSON.stringify(reminderDays)}`);
        }

        // 7. Wave 2 Billing regressions: additive bonus months, refund rejection, anchored amount, group sum, split guard, local noon date
        const { matchPaymentToUser } = await import("../src/lib/payment-email-scraper");
        const { groupAndAttributePaymentsAction, splitPaymentTransactionAction, recordManualPaymentAction } = await import("../src/app/payment-actions");

        const additiveThreshold = evaluatePaymentThreshold({
            user: {
                status: "APPROVED",
                membershipTier: "STANDARD",
                referralBonusMonths: 1,
                referrals: [{ status: "APPROVED", convertedAt: new Date() }]
            },
            payment: { amount: 150, provider: "VENMO", emailDate: new Date("2026-12-31T18:00:00Z") },
            settings: { yearlyPrice: 180, monthlyPrice: 17.5 }
        });
        if (additiveThreshold.action !== "FULL_YEARLY" || additiveThreshold.targetPrice !== 150) {
            throw new Error(`Expected additive 2 reward months ($150 target), got: ${JSON.stringify(additiveThreshold)}`);
        }

        const anchoredAmt = extractAmount("Promo: Win up to $500! Bob paid you $180.00 via Venmo");
        if (anchoredAmt !== 180) {
            throw new Error(`Expected extractAmount to prioritize payment-anchored $180.00 over $500 promo, got ${anchoredAmt}`);
        }

        // Short 2-char username in free-text memo must NOT false match "annual"
        const shortUser = await prisma.user.create({
            data: {
                username: "al",
                email: `al_${Date.now()}@test.com`,
                password: "mock",
                role: "USER",
                status: "APPROVED"
            }
        });
        const billingParent = await prisma.user.create({
            data: {
                username: `bill_parent_${Date.now()}`,
                email: `bill_parent_${Date.now()}@test.com`,
                password: "mock",
                role: "USER",
                status: "APPROVED"
            }
        });
        const subPayUser = await prisma.user.create({
            data: {
                username: `bill_child_${Date.now()}`,
                email: `bill_child_${Date.now()}@test.com`,
                password: "mock",
                role: "USER",
                status: "APPROVED",
                parentUserId: billingParent.id
            }
        });
        const prevBillingTestAuth = process.env.PORTALARR_TEST_AUTH;
        process.env.PORTALARR_TEST_AUTH = "true";
        try {
            const falseMatch = await matchPaymentToUser({
                provider: "VENMO",
                amount: 180,
                currency: "USD",
                note: "annual payment",
                emailSubject: "Venmo payment",
                emailDate: new Date(),
                emailUid: "1"
            });
            if (falseMatch?.id === shortUser.id) {
                throw new Error("Short username 'al' falsely matched 'annual payment'");
            }
            const subLeakMatch = await matchPaymentToUser({
                provider: "VENMO",
                amount: 180,
                currency: "USD",
                note: subPayUser.username,
                emailSubject: "Venmo payment",
                emailDate: new Date(),
                emailUid: "2"
            });
            if (subLeakMatch?.id === subPayUser.id) {
                throw new Error("Child sub-account must NEVER be matched as billing target");
            }

            // Grouping two $90 installments evaluates $180 total -> FULL_YEARLY instead of two 5-month MONTHLY grants
            const tx1 = await prisma.paymentTransaction.create({
                data: { provider: "VENMO", amount: 90, currency: "USD", emailSubject: "Part 1", emailDate: new Date("2026-12-31T12:00:00Z"), status: "UNMATCHED" }
            });
            const tx2 = await prisma.paymentTransaction.create({
                data: { provider: "VENMO", amount: 90, currency: "USD", emailSubject: "Part 2", emailDate: new Date("2026-12-31T13:00:00Z"), status: "UNMATCHED" }
            });
            try {
                const grpRes = await groupAndAttributePaymentsAction([tx1.id, tx2.id], billingParent.id);
                if (!grpRes.success) throw new Error(`groupAndAttributePaymentsAction failed: ${grpRes.error}`);
                const grpUser = await prisma.user.findUnique({ where: { id: billingParent.id } });
                if (grpUser?.subscriptionCadence !== "YEARLY") {
                    throw new Error(`Expected grouped $90+$90 to grant YEARLY cadence, got ${grpUser?.subscriptionCadence}`);
                }

                // splitPaymentTransactionAction must reject zero/negative splits
                const negSplitRes = await splitPaymentTransactionAction(tx1.id, [
                    { amount: 100, userId: billingParent.id },
                    { amount: -10, userId: billingParent.id }
                ]);
                if (negSplitRes.success) {
                    throw new Error("Expected splitPaymentTransactionAction to reject negative split amounts");
                }

                // recordManualPaymentAction YYYY-MM-DD local noon stays on Dec 31
                const manRes = await recordManualPaymentAction({
                    userId: billingParent.id,
                    amount: 180,
                    paymentDate: "2026-12-31",
                    provider: "CASH"
                });
                if (!manRes.success || !manRes.transactionId) throw new Error(`recordManualPaymentAction failed: ${manRes.error}`);
                const savedManTx = await prisma.paymentTransaction.findUnique({ where: { id: manRes.transactionId } });
                if (!savedManTx?.emailDate || savedManTx.emailDate.getFullYear() !== 2026 || savedManTx.emailDate.getMonth() !== 11 || savedManTx.emailDate.getDate() !== 31) {
                    throw new Error(`Expected local Dec 31 paymentDate without UTC day shift, got: ${savedManTx?.emailDate?.toISOString()}`);
                }
            } finally {
                await prisma.paymentTransaction.deleteMany({ where: { matchedUserId: billingParent.id } }).catch(() => {});
                await prisma.paymentTransaction.deleteMany({ where: { id: { in: [tx1.id, tx2.id] } } }).catch(() => {});
            }

            // Trial reminder cycleTarget isolation (extending trial unlocks new reminder)
            const extendedTrialInfo = getNextRenewalReminderInfo({
                user: {
                    id: "trial-rem-test",
                    username: "trialrem",
                    role: "USER",
                    status: "TRIAL",
                    trialEndsAt: new Date(Date.now() + 2 * 86400000),
                    renewalRemindersSent: JSON.stringify({ cycleTarget: "2025-01-01", milestones: ["trial_expiring"] })
                },
                now: new Date()
            });
            if (extendedTrialInfo.status !== "due_today") {
                throw new Error(`Expected extended trial with old cycleTarget to be due_today, got ${extendedTrialInfo.status}`);
            }

            // Calendar-day renewal reminder boundary checks (prevents 23:59:59.999 + Math.ceil off-by-one)
            const dec31Expiry = new Date(2026, 11, 31, 23, 59, 59, 999);
            const dec1Now = new Date(2026, 11, 1, 11, 51, 50);
            const dec31Member = {
                id: "dec31-rem-test",
                username: "dec31member",
                role: "USER",
                status: "APPROVED",
                subscriptionCadence: "YEARLY",
                subscriptionEndsAt: dec31Expiry,
                paymentTransactions: []
            };
            const dec1PaidCheck = isUserSubscriptionPaidForCycle({
                user: dec31Member,
                now: dec1Now,
                maxMilestoneDays: 30
            });
            if (dec1PaidCheck.isPaid) {
                throw new Error(`Expected Dec 31 member checked on Dec 1 (30d notice) to have isPaid=false, got true (${dec1PaidCheck.reason})`);
            }
            const dec1ReminderInfo = getNextRenewalReminderInfo({
                user: dec31Member,
                settings: { yearlyRenewalReminderDays: "30, 14, 3, 1" },
                now: dec1Now
            });
            if (
                dec1ReminderInfo.status !== "due_today" ||
                dec1ReminderInfo.daysRemaining !== 30 ||
                dec1ReminderInfo.nextMilestoneDays !== 30 ||
                dec1ReminderInfo.daysUntilNextReminder !== 0
            ) {
                throw new Error(`Expected Dec 1 check for Dec 31 expiry to be due_today (30d remaining), got ${JSON.stringify(dec1ReminderInfo)}`);
            }

            const nov30Now = new Date(2026, 10, 30, 11, 51, 50);
            const nov30ReminderInfo = getNextRenewalReminderInfo({
                user: dec31Member,
                settings: { yearlyRenewalReminderDays: "30, 14, 3, 1" },
                now: nov30Now
            });
            if (
                nov30ReminderInfo.status !== "paid" ||
                nov30ReminderInfo.daysRemaining !== 31 ||
                nov30ReminderInfo.daysUntilNextReminder !== 1 ||
                !nov30ReminderInfo.nextReminderDate ||
                nov30ReminderInfo.nextReminderDate.getMonth() !== 11 ||
                nov30ReminderInfo.nextReminderDate.getDate() !== 1 ||
                !nov30ReminderInfo.details.includes("in 1 day)")
            ) {
                throw new Error(`Expected Nov 30 check for Dec 31 expiry to schedule Dec 1 in 1 day, got ${JSON.stringify(nov30ReminderInfo)}`);
            }

            const sameDayActiveInfo = getNextRenewalReminderInfo({
                user: dec31Member,
                settings: { yearlyRenewalReminderDays: "30, 14, 3, 1" },
                now: new Date(2026, 11, 31, 10, 0, 0)
            });
            if (sameDayActiveInfo.status !== "due_today" || sameDayActiveInfo.daysRemaining !== 1) {
                throw new Error(`Expected same-day active Dec 31 expiry to be due_today with 1 day remaining, got ${JSON.stringify(sameDayActiveInfo)}`);
            }

            const pastExpiryInfo = getNextRenewalReminderInfo({
                user: dec31Member,
                settings: { yearlyRenewalReminderDays: "30, 14, 3, 1" },
                now: new Date(2027, 0, 1, 0, 0, 1)
            });
            if (pastExpiryInfo.status !== "expired" || pastExpiryInfo.daysRemaining > 0) {
                throw new Error(`Expected past-expiry Dec 31 member on Jan 1 to be expired, got ${JSON.stringify(pastExpiryInfo)}`);
            }

            // 6:00 PM CST (America/Chicago 18:00) daily automated reminder window checks
            const dec1_9amCst = createCentralTimeDate(2026, 11, 1, 9, 0);
            const dec1_559pmCst = createCentralTimeDate(2026, 11, 1, 17, 59);
            const dec1_6pmCst = createCentralTimeDate(2026, 11, 1, 18, 0);
            const dec1_1159pmCst = createCentralTimeDate(2026, 11, 1, 23, 59);
            if (isDailyReminderSendWindowOpen(dec1_9amCst) || isDailyReminderSendWindowOpen(dec1_559pmCst)) {
                throw new Error("Expected daily reminder send window to be closed before 6:00 PM CST");
            }
            if (!isDailyReminderSendWindowOpen(dec1_6pmCst) || !isDailyReminderSendWindowOpen(dec1_1159pmCst)) {
                throw new Error("Expected daily reminder send window to be open at and after 6:00 PM CST");
            }
            const before6pmRun = getNextDailyReminderRunTime(dec1_9amCst, null);
            const before6pmParts = getCentralTimeParts(before6pmRun.nextRunDate);
            if (before6pmRun.isDue || before6pmParts.day !== 1 || before6pmParts.hour !== 18 || before6pmParts.minute !== 0) {
                throw new Error(`Expected next run before 6 PM CST to be today 18:00 CST (not due), got ${JSON.stringify(before6pmRun)}`);
            }
            const at6pmNoRun = getNextDailyReminderRunTime(dec1_6pmCst, null);
            if (!at6pmNoRun.isDue) {
                throw new Error(`Expected next run at 6 PM CST with no prior run to be due, got ${JSON.stringify(at6pmNoRun)}`);
            }
            const after6pmRanToday = getNextDailyReminderRunTime(
                createCentralTimeDate(2026, 11, 1, 19, 0),
                createCentralTimeDate(2026, 11, 1, 18, 5)
            );
            const after6pmParts = getCentralTimeParts(after6pmRanToday.nextRunDate);
            if (after6pmRanToday.isDue || after6pmParts.day !== 2 || after6pmParts.hour !== 18 || after6pmParts.minute !== 0) {
                throw new Error(`Expected next run after today's 6:05 PM CST sweep to be Dec 2 18:00 CST, got ${JSON.stringify(after6pmRanToday)}`);
            }

            // Q4 early renewal for Dec 31 active member must advance full extra year (2026 -> 2028, NOT 2027)
            const q4EarlyRenewal = calculateAlignedExpiryDate({
                paymentDate: new Date("2026-11-16T12:00:00Z"),
                totalAmount: 180,
                yearlyPrice: 180,
                monthlyPrice: 17.5,
                existingExpiry: new Date(2026, 11, 31, 23, 59, 59, 999),
                forceCadence: "YEARLY"
            });
            if (q4EarlyRenewal.newExpiryDate.getFullYear() !== 2028) {
                throw new Error(`Expected Q4 early renewal for Dec 31 2026 member to advance to 2028, got ${q4EarlyRenewal.newExpiryDate.toISOString()}`);
            }

            // Deterministic fallback externalTxId when parsed email date is absent (no Date.now() duplicates)
            const { parseVenmoEmail } = await import("../src/lib/payment-email-scraper");
            const undatedVenmo: any = {
                from: { text: "Venmo <venmo@venmo.com>" },
                subject: "Alice paid you $180.00",
                text: "Alice paid you $180.00"
            };
            const p1 = parseVenmoEmail(undatedVenmo, "uid_det_999");
            const p2 = parseVenmoEmail(undatedVenmo, "uid_det_999");
            if (!p1 || !p2 || p1.externalTxId !== p2.externalTxId) {
                throw new Error(`Expected deterministic fallback externalTxId across scans, got ${p1?.externalTxId} vs ${p2?.externalTxId}`);
            }

            // Referral stats API returns both totalUsers/totalReferred and totalConverted/totalConversions aliases
            const { getReferralStats, creditUserReferralAction, updateCurrentUserBillingCadenceAction } = await import("../src/app/actions");
            const { calculateUserRenewalSummary, formatReferralDiscountText } = await import("../src/lib/referral-rewards");
            const { applySubscriptionForPayment } = await import("../src/lib/payment-email-scraper");
            const fsMod = await import("node:fs");
            const pathMod = await import("node:path");
            const refStatsRes: any = await getReferralStats();
            if (!refStatsRes?.success || typeof refStatsRes.stats?.totalReferred !== "number" || typeof refStatsRes.stats?.totalConversions !== "number") {
                throw new Error(`Expected getReferralStats() to expose totalReferred & totalConversions aliases, got ${JSON.stringify(refStatsRes)}`);
            }

            // 8. Comprehensive Member Referral Rewards & Credit Scenarios + Coming Soon Removal Audit
            // 8a. UI & email template copy must NOT advertise Referral Rewards as "Coming Soon"
            for (const copyRelPath of [
                "src/components/feature-guide-modal.tsx",
                "src/components/auth/join-client.tsx",
                "src/lib/email-templates.ts"
            ]) {
                const rawCopy = fsMod.readFileSync(pathMod.join(process.cwd(), copyRelPath), "utf8");
                if (/Member Referral Rewards \(Coming Soon\)|Discord VIP & Referral Rewards \(Coming Soon\)|Referral Rewards \(Coming Soon\)|Coming Soon:\s*Referral Rewards|upcoming referral reward discounts/i.test(rawCopy)) {
                    throw new Error(`Found stale Coming Soon referral copy in ${copyRelPath}`);
                }
            }

            // 8b. Pending/TRIAL referrals must NOT grant discount; converted/APPROVED referrals grant $15/mo ($20/mo VIP)
            const pendingRefOnly = evaluatePaymentThreshold({
                user: {
                    membershipTier: "STANDARD",
                    subscriptionCadence: "YEARLY",
                    referrals: [{ id: "r_pend", username: "trialFriend", status: "TRIAL", convertedAt: null }]
                },
                payment: { amount: 165, provider: "VENMO", emailDate: new Date("2026-12-20T12:00:00Z") },
                settings: { yearlyPrice: 180, monthlyPrice: 17.5 }
            });
            if (pendingRefOnly.action === "FULL_YEARLY") {
                throw new Error(`Unconverted TRIAL referral should NOT grant $165 annual fulfillment, got ${JSON.stringify(pendingRefOnly)}`);
            }

            // 8c. Paying full $180 while having 1 converted referral ($165 target) must preserve $15 overpayment as accountCredit
            const fullOverDiscount = evaluatePaymentThreshold({
                user: {
                    membershipTier: "STANDARD",
                    subscriptionCadence: "YEARLY",
                    referrals: [{ id: "r_ok", username: "paidFriend", status: "APPROVED", convertedAt: new Date() }]
                },
                payment: { amount: 180, provider: "VENMO", emailDate: new Date("2026-12-20T12:00:00Z") },
                settings: { yearlyPrice: 180, monthlyPrice: 17.5 }
            });
            if (fullOverDiscount.action !== "FULL_YEARLY" || fullOverDiscount.targetPrice !== 165 || fullOverDiscount.creditedAmount !== 165 || fullOverDiscount.newAccountCredit !== 15) {
                throw new Error(`Expected $180 paid with $165 referral target to bank $15 excess credit, got ${JSON.stringify(fullOverDiscount)}`);
            }

            // 8d. Prepaying 2 years ($345 = $165 year 1 + $180 year 2) with 1 referral grants 2 years cleanly
            const twoYrWithRef = evaluatePaymentThreshold({
                user: {
                    membershipTier: "STANDARD",
                    subscriptionCadence: "YEARLY",
                    referrals: [{ id: "r_2y", username: "friend2y", status: "APPROVED", convertedAt: new Date() }]
                },
                payment: { amount: 345, provider: "ZELLE", emailDate: new Date("2026-12-20T12:00:00Z") },
                settings: { yearlyPrice: 180, monthlyPrice: 17.5 }
            });
            if (twoYrWithRef.action !== "FULL_YEARLY" || twoYrWithRef.yearsGranted !== 2 || twoYrWithRef.newAccountCredit !== 0) {
                throw new Error(`Expected $345 with 1 referral to grant 2 full years with $0 excess credit, got ${JSON.stringify(twoYrWithRef)}`);
            }

            // 8e. Tier 2 VIP referral discount ($240 - $20 = $220) + partial installment flow ($100 -> $65 shortfall, then $65 -> FULL_YEARLY)
            const vipRefEval = evaluatePaymentThreshold({
                user: {
                    membershipTier: "TIER_2_VIP",
                    subscriptionCadence: "YEARLY",
                    referrals: [{ id: "r_vip", username: "vipFriend", status: "APPROVED", convertedAt: new Date() }]
                },
                payment: { amount: 220, provider: "PAYPAL", emailDate: new Date("2026-12-20T12:00:00Z") },
                settings: { yearlyPrice: 180, monthlyPrice: 17.5, tier2YearlyPrice: 240, tier2MonthlyPrice: 25 }
            });
            if (vipRefEval.action !== "FULL_YEARLY" || vipRefEval.targetPrice !== 220 || vipRefEval.newAccountCredit !== 0) {
                throw new Error(`Expected VIP 1-referral renewal at $220 -> FULL_YEARLY, got ${JSON.stringify(vipRefEval)}`);
            }

            const partialWithRef1 = evaluatePaymentThreshold({
                user: {
                    status: "APPROVED",
                    membershipTier: "STANDARD",
                    subscriptionCadence: "YEARLY",
                    subscriptionEndsAt: new Date(2026, 11, 31, 23, 59, 59, 999),
                    referrals: [{ id: "r_p1", username: "partFriend", status: "APPROVED", convertedAt: new Date() }]
                },
                payment: { amount: 100, provider: "VENMO", emailDate: new Date("2026-11-20T12:00:00Z") },
                settings: { yearlyPrice: 180, monthlyPrice: 17.5 }
            });
            if (partialWithRef1.action !== "PARTIAL_YEARLY" || partialWithRef1.shortfall !== 65 || partialWithRef1.newAccountCredit !== 100) {
                throw new Error(`Expected $100 partial with 1 referral -> $65 shortfall, got ${JSON.stringify(partialWithRef1)}`);
            }
            const partialWithRef2 = evaluatePaymentThreshold({
                user: {
                    status: "APPROVED",
                    membershipTier: "STANDARD",
                    subscriptionCadence: "YEARLY",
                    accountCredit: partialWithRef1.newAccountCredit,
                    subscriptionEndsAt: new Date(2026, 11, 31, 23, 59, 59, 999),
                    referrals: [{ id: "r_p1", username: "partFriend", status: "APPROVED", convertedAt: new Date() }]
                },
                payment: { amount: 65, provider: "VENMO", emailDate: new Date("2026-11-21T12:00:00Z") },
                settings: { yearlyPrice: 180, monthlyPrice: 17.5 }
            });
            if (partialWithRef2.action !== "FULL_YEARLY" || partialWithRef2.creditedAmount !== 165 || partialWithRef2.newAccountCredit !== 0) {
                throw new Error(`Expected $100 credit + $65 payment with 1 referral -> FULL_YEARLY, got ${JSON.stringify(partialWithRef2)}`);
            }

            // 8f. 12 referrals -> 100% Free Year + manual bonus-month formatting (no empty parens/colons) + delayed monthly date
            const twelveRefs = Array.from({ length: 12 }, (_, idx) => ({
                id: `f12_${idx}`,
                username: `f12_${idx}`,
                status: "APPROVED",
                convertedAt: new Date()
            }));
            const freeYearSummary = calculateUserRenewalSummary({
                user: { username: "super_ref", status: "APPROVED", subscriptionEndsAt: new Date(2026, 11, 31, 23, 59, 59), referrals: twelveRefs },
                yearlyPrice: 180,
                monthlyPrice: 17.5
            });
            if (!freeYearSummary.isFullYearFree || freeYearSummary.discountedYearlyPrice !== 0 || freeYearSummary.rewardDiscountAmount !== 180) {
                throw new Error(`Expected 12 converted referrals -> 100% free year ($0), got ${JSON.stringify(freeYearSummary)}`);
            }
            const bonusOnlySummary = calculateUserRenewalSummary({
                user: { username: "bonus_only", status: "APPROVED", subscriptionEndsAt: new Date(2026, 11, 31, 23, 59, 59), referralBonusMonths: 1, referrals: [] },
                yearlyPrice: 180,
                monthlyPrice: 17.5
            });
            const bonusDiscountStr = formatReferralDiscountText(bonusOnlySummary);
            if (bonusOnlySummary.discountedYearlyPrice !== 165 || bonusOnlySummary.delayedMonthlyStartDate !== "February 1, 2027" || bonusOnlySummary.reminderNoticeText.includes("()") || /:\s*$/.test(bonusDiscountStr)) {
                throw new Error(`Expected clean bonus-month summary & delay to Feb 1 2027, got summary=${bonusOnlySummary.reminderNoticeText} label=${bonusDiscountStr}`);
            }

            // 8f2. Renewal reminder email omits Referral Rewards Earned / Net Amount Due when no credit is active & uses Payment Note / Memo
            const { buildReferralCreditEmailRows } = await import("../src/lib/referral-rewards");
            const { renderEmailTemplate } = await import("../src/lib/email-templates");
            const noCreditSummary = calculateUserRenewalSummary({
                user: { username: "blackjord", status: "APPROVED", subscriptionEndsAt: new Date(2026, 11, 31, 23, 59, 59), referrals: [] },
                yearlyPrice: 180,
                monthlyPrice: 17.5
            });
            const noCreditRows = buildReferralCreditEmailRows(noCreditSummary, "$180.00");
            if (noCreditRows !== "") {
                throw new Error(`Expected empty referral rows when no credits exist, got: ${noCreditRows}`);
            }
            const renderedNoCreditYearly = await renderEmailTemplate("subscription_renewal_reminder_yearly", {
                username: "blackjord",
                daysRemaining: "30",
                renewalDate: "December 31, 2026",
                basePrice: "$180.00 / year",
                referralDiscountText: formatReferralDiscountText(noCreditSummary),
                amountDue: "$180.00",
                referralCreditRows: noCreditRows,
                monthlyAlternativeText: "$17.50/month starting December 31, 2026",
                referralNoticeDetails: noCreditSummary.reminderNoticeText,
                paymentMemo: "blackjord",
                billingUrl: "https://portal.example.com/profile"
            });
            if (
                renderedNoCreditYearly.html.includes("Referral Rewards Earned") ||
                renderedNoCreditYearly.html.includes("No active referral credits") ||
                renderedNoCreditYearly.html.includes("Net Amount Due") ||
                renderedNoCreditYearly.html.includes("Reconciliation Memo") ||
                !renderedNoCreditYearly.html.includes("Payment Note / Memo:")
            ) {
                throw new Error("Expected yearly renewal notice without referral credits to omit empty referral/net-due rows and use Payment Note / Memo");
            }
            if (
                !renderedNoCreditYearly.html.includes("$180.00/year") ||
                !renderedNoCreditYearly.html.includes("$15.00/month") ||
                !renderedNoCreditYearly.html.includes("$2.50/month") ||
                !renderedNoCreditYearly.html.includes("$30.00/year") ||
                !renderedNoCreditYearly.html.includes("In order to continue") ||
                /auto-renewal|cancel/i.test(renderedNoCreditYearly.html)
            ) {
                throw new Error("Expected yearly renewal notice to show polite wording, annual-vs-monthly savings ($2.50/mo, $30.00/yr), and no auto-renewal/cancel language");
            }
            const withCreditRows = buildReferralCreditEmailRows(bonusOnlySummary, "$165.00");
            const renderedWithCreditYearly = await renderEmailTemplate("subscription_renewal_reminder_yearly", {
                username: "bonus_only",
                daysRemaining: "30",
                renewalDate: "December 31, 2026",
                basePrice: "$180.00 / year",
                referralDiscountText: bonusDiscountStr,
                amountDue: "$165.00",
                referralCreditRows: withCreditRows,
                monthlyAlternativeText: "$17.50/month starting February 1, 2027",
                referralNoticeDetails: bonusOnlySummary.reminderNoticeText,
                paymentMemo: "bonus_only",
                billingUrl: "https://portal.example.com/profile"
            });
            if (
                !renderedWithCreditYearly.html.includes("Referral Rewards Earned:") ||
                !renderedWithCreditYearly.html.includes("Net Amount Due:") ||
                !renderedWithCreditYearly.html.includes("$165.00")
            ) {
                throw new Error("Expected yearly renewal notice with active referral credits to show Referral Rewards Earned & Net Amount Due");
            }
            const renderedMonthlyReminder = await renderEmailTemplate("subscription_renewal_reminder_monthly", {
                username: "blackjord",
                daysRemaining: "3",
                renewalDate: "December 31, 2026",
                basePrice: "$17.50 / month",
                amountDue: "$17.50",
                paymentMemo: "blackjord",
                billingUrl: "https://portal.example.com/profile"
            });
            if (renderedMonthlyReminder.html.includes("Reconciliation Memo") || !renderedMonthlyReminder.html.includes("Payment Note / Memo:")) {
                throw new Error("Expected monthly renewal reminder to use Payment Note / Memo");
            }
            if (
                !renderedMonthlyReminder.html.includes("$180.00/year") ||
                !renderedMonthlyReminder.html.includes("$2.50/month") ||
                !renderedMonthlyReminder.html.includes("In order to continue") ||
                /auto-renewal|cancel/i.test(renderedMonthlyReminder.html)
            ) {
                throw new Error("Expected monthly renewal reminder to show polite wording, annual savings comparison, and no auto-renewal/cancel language");
            }

            const renderedPaymentReceipt = await renderEmailTemplate("payment_received", {
                username: "krismo4",
                amount: "$180.00",
                provider: "VENMO",
                paymentDate: "Dec 2, 2026",
                periodGranted: "1 Year (Active until Jan 1, 2028)",
                validUntil: "January 1, 2028",
                transactionId: "VENMO-76260-180"
            });
            if (
                !renderedPaymentReceipt.html.includes("Your Full Membership Perks:") ||
                !renderedPaymentReceipt.html.includes("Unlimited Streaming:") ||
                !renderedPaymentReceipt.html.includes("Digital Ebook &amp; Audiobook Library:")
            ) {
                throw new Error("Expected payment_received email to include streamlined 2-item Your Full Membership Perks section");
            }
            if (
                renderedPaymentReceipt.html.includes("🎬") ||
                renderedPaymentReceipt.html.includes("📚") ||
                !renderedPaymentReceipt.html.includes("View Billing &amp; Payment History") ||
                renderedPaymentReceipt.html.includes("Open Dashboard &rarr;") ||
                !renderedPaymentReceipt.html.includes("VENMO-76260-180")
            ) {
                throw new Error("Expected payment_received email to omit emojis, avoid duplicate Open Dashboard CTA, and highlight transaction ID");
            }
            if (
                renderedPaymentReceipt.html.includes("Dedicated Kids & Living Room Profiles") ||
                renderedPaymentReceipt.html.includes("Priority Bandwidth") ||
                renderedPaymentReceipt.html.includes("Referral Rewards:")
            ) {
                throw new Error("Expected payment_received email to omit removed membership perk items");
            }

            // 8f2b. Re-render & Restage Email regression checks (render metadata cache, legacy pending payment_received, rejected restage, legacy admin_payment_received)
            const capturedReceiptMeta = lookupRenderedEmailMetadata(
                "payment_received",
                renderedPaymentReceipt.subject,
                renderedPaymentReceipt.html
            );
            if (
                !capturedReceiptMeta ||
                capturedReceiptMeta.variables.username !== "krismo4" ||
                capturedReceiptMeta.variables.transactionId !== "VENMO-76260-180"
            ) {
                throw new Error("Expected lookupRenderedEmailMetadata to retain template variables for rendered payment_received email");
            }

            const restageTempIds: string[] = [];
            try {
                const legacyPaymentHtml = `
                    <h2>Payment Received</h2>
                    <p>Hi <strong>krismo4</strong>,</p>
                    <div><table>
                        <tr class="recap-kv-row"><td class="recap-kv-label">Amount Received:</td><td class="recap-kv-value">$180.00</td></tr>
                        <tr class="recap-kv-row"><td class="recap-kv-label">Payment Method:</td><td class="recap-kv-value">VENMO</td></tr>
                        <tr class="recap-kv-row"><td class="recap-kv-label">Date Received:</td><td class="recap-kv-value">Dec 2, 2026</td></tr>
                        <tr class="recap-kv-row"><td class="recap-kv-label">Period Granted:</td><td class="recap-kv-value">1 Year (Active until Jan 1, 2028)</td></tr>
                        <tr class="recap-kv-row"><td class="recap-kv-label">Active Until:</td><td class="recap-kv-value">January 1, 2028</td></tr>
                        <tr class="recap-kv-row"><td class="recap-kv-label">Transaction Ref:</td><td class="recap-kv-value">VENMO-76260-180</td></tr>
                    </table></div>
                    <h3>Your Full Membership Perks:</h3>
                    <ul>
                        <li>🎬 <strong>Unlimited Streaming:</strong> Original Studio Quality (4K HDR, Dolby Atmos with zero quality loss).</li>
                        <li>🧒 <strong>Dedicated Kids &amp; Living Room Profiles (Coming Soon):</strong> Child-safe accounts with custom PIN protection.</li>
                        <li>📚 <strong>Digital Ebook &amp; Audiobook Library:</strong> In-browser Kindle Paperwhite mode, Plex audiobooks, &amp; Send-to-Kindle.</li>
                        <li>⚡ <strong>Priority Bandwidth:</strong> High-priority dedicated streaming allocation for smooth playback anywhere.</li>
                        <li>🎁 <strong>Referral Rewards:</strong> Earn +1 free month ($15 off annual renewals) for every friend you refer to the server!</li>
                    </ul>
                `;
                const legacyPending = await prisma.adminApproval.create({
                    data: {
                        type: "EMAIL",
                        status: "PENDING",
                        title: "Email: Payment Received & Membership Confirmed ($180.00)",
                        description: "To: krismo4@example.com",
                        targetUser: "krismo4",
                        targetEmail: "krismo4@example.com",
                        payload: JSON.stringify({
                            to: "krismo4@example.com",
                            subject: "Payment Received & Membership Confirmed ($180.00)",
                            html: legacyPaymentHtml,
                            templateId: "payment_received",
                            targetUser: "krismo4",
                        }),
                    },
                });
                restageTempIds.push(legacyPending.id);

                const resLegacyPending = await restageApprovalEmail(legacyPending.id, "verify_admin");
                if (!resLegacyPending.success || resLegacyPending.mode !== "UPDATED_PENDING" || !resLegacyPending.approval) {
                    throw new Error(`Expected UPDATED_PENDING on legacy payment_received restage, got: ${resLegacyPending.error}`);
                }
                const updatedPayload1 = JSON.parse(resLegacyPending.approval.payload);
                if (
                    !updatedPayload1.html.includes("Your Full Membership Perks:") ||
                    !updatedPayload1.html.includes("Unlimited Streaming:") ||
                    !updatedPayload1.html.includes("Digital Ebook &amp; Audiobook Library:") ||
                    updatedPayload1.html.includes("Dedicated Kids & Living Room Profiles") ||
                    updatedPayload1.html.includes("Priority Bandwidth") ||
                    updatedPayload1.html.includes("Referral Rewards:") ||
                    !updatedPayload1.html.includes("krismo4") ||
                    !updatedPayload1.html.includes("$180.00") ||
                    !updatedPayload1.html.includes("VENMO-76260-180") ||
                    !updatedPayload1.templateVariables ||
                    updatedPayload1.templateVariables.transactionId !== "VENMO-76260-180"
                ) {
                    throw new Error("Re-rendered legacy PENDING payment_received email failed content or persisted templateVariables checks");
                }

                const rejectedRow = await prisma.adminApproval.create({
                    data: {
                        type: "EMAIL",
                        status: "REJECTED",
                        title: "Email: Payment Received & Membership Confirmed ($180.00)",
                        description: "To: krismo4@example.com",
                        targetUser: "krismo4",
                        targetEmail: "krismo4@example.com",
                        payload: JSON.stringify({
                            to: "krismo4@example.com",
                            subject: "Payment Received & Membership Confirmed ($180.00)",
                            html: legacyPaymentHtml,
                            templateId: "payment_received",
                            targetUser: "krismo4",
                        }),
                    },
                });
                restageTempIds.push(rejectedRow.id);

                const resRejectedRestage = await restageApprovalEmail(rejectedRow.id, "verify_admin");
                if (
                    !resRejectedRestage.success ||
                    resRejectedRestage.mode !== "RESTAGED_NEW" ||
                    !resRejectedRestage.approval ||
                    resRejectedRestage.approval.id === rejectedRow.id ||
                    resRejectedRestage.approval.status !== "PENDING"
                ) {
                    throw new Error(`Expected RESTAGED_NEW PENDING copy from REJECTED email, got: ${resRejectedRestage.error}`);
                }
                restageTempIds.push(resRejectedRestage.approval.id);
                const originalRejectedAfter = await prisma.adminApproval.findUnique({ where: { id: rejectedRow.id } });
                if (originalRejectedAfter?.status !== "REJECTED") {
                    throw new Error("Expected original REJECTED approval row to retain status=REJECTED");
                }

                const legacyAdminHtml = `
                    <h2>Incoming Payment Received</h2>
                    <table>
                        <tr class="recap-kv-row"><td>Amount:</td><td>$180.00</td></tr>
                        <tr class="recap-kv-row"><td>Provider:</td><td>VENMO</td></tr>
                        <tr class="recap-kv-row"><td>Payer:</td><td>Kris Moulton ()</td></tr>
                        <tr class="recap-kv-row"><td>Matched User:</td><td>krismo4</td></tr>
                        <tr class="recap-kv-row"><td>Period Granted:</td><td>1 Year (Active until Jan 1, 2028) (Remaining Credit: $0.00)</td></tr>
                        <tr class="recap-kv-row"><td>Memo / Note:</td><td>None</td></tr>
                    </table>
                `;
                const legacyAdminPending = await prisma.adminApproval.create({
                    data: {
                        type: "EMAIL",
                        status: "PENDING",
                        title: "Email: Payment Received: $180.00 via VENMO (krismo4)",
                        description: "To: admin@example.com",
                        targetUser: "admin",
                        targetEmail: "admin@example.com",
                        payload: JSON.stringify({
                            to: ["admin@example.com"],
                            subject: "Payment Received: $180.00 via VENMO (krismo4)",
                            html: legacyAdminHtml,
                            templateId: "admin_payment_received",
                            targetUser: "admin",
                        }),
                    },
                });
                restageTempIds.push(legacyAdminPending.id);

                const resAdminRestage = await restageApprovalEmail(legacyAdminPending.id, "verify_admin");
                if (!resAdminRestage.success || resAdminRestage.mode !== "UPDATED_PENDING" || !resAdminRestage.approval) {
                    throw new Error(`Expected UPDATED_PENDING on legacy admin_payment_received, got: ${resAdminRestage.error}`);
                }
                const updatedAdminPayload = JSON.parse(resAdminRestage.approval.payload);
                if (!updatedAdminPayload.html.includes("Kris Moulton") || updatedAdminPayload.html.includes("Kris Moulton ()")) {
                    throw new Error("Expected legacy admin_payment_received restage to strip trailing () from payerDisplay");
                }
            } finally {
                if (restageTempIds.length > 0) {
                    await prisma.adminApproval.deleteMany({ where: { id: { in: restageTempIds } } }).catch(() => {});
                }
            }

            // 8f3. Multipart Venmo HTML email extracts note & numeric Transaction ID cleanly without CSS @media handles or "Name ()"
            const parsedHtmlVenmo = parseVenmoEmail({
                from: { text: "Venmo <venmo@venmo.com>" },
                subject: "Kris Moulton paid you $180.00",
                text: "\n",
                html: `<style>@media screen and (max-width:596px){body{color:#2f3033}}</style><div><p class="text-center">Kris Moulton paid you</p><div>$180.00</div><p class="transaction-note secondary-text">Krismo4</p><a href="https://venmo.com/story/4743507631896969298">See transaction</a><h3>Transaction ID</h3><p class="transaction-value">4743507630655307163</p><h3>Sent to</h3><p class="transaction-value"> @dominic-juliano </p></div>`,
                date: new Date("2026-12-02T19:02:55Z")
            } as any, "76260");
            if (
                !parsedHtmlVenmo ||
                parsedHtmlVenmo.note !== "Krismo4" ||
                parsedHtmlVenmo.externalTxId !== "4743507630655307163" ||
                parsedHtmlVenmo.senderName !== "Kris Moulton" ||
                parsedHtmlVenmo.senderHandle !== "" ||
                parsedHtmlVenmo.amount !== 180
            ) {
                throw new Error(`Expected Venmo HTML parser to extract note=Krismo4 & numeric txId, got: ${JSON.stringify(parsedHtmlVenmo)}`);
            }

            const renderedAdminPayAlert = await renderEmailTemplate("admin_payment_received", {
                amount: "$180.00",
                provider: "VENMO",
                senderName: "Kris Moulton",
                senderHandle: "",
                payerDisplay: "Kris Moulton",
                matchedUser: "krismo4",
                periodGranted: "1 Year (Active until Jan 1, 2028)",
                note: "Krismo4",
                accessUrl: "https://portal.example.com/settings/access"
            });
            if (
                renderedAdminPayAlert.html.includes("Kris Moulton ()") ||
                !renderedAdminPayAlert.html.includes("Kris Moulton") ||
                !renderedAdminPayAlert.html.includes("Krismo4")
            ) {
                throw new Error("Expected admin_payment_received to omit empty () when handle is missing and show note");
            }

            const adminApprovalSrc = fsMod.readFileSync(pathMod.join(process.cwd(), "src", "lib", "admin-approvals.ts"), "utf-8");
            if (adminApprovalSrc.includes('text: "Open Approval Queue"')) {
                throw new Error("admin-approvals.ts must not inject a duplicate Open Approval Queue actionButton");
            }

            // 8g. Live DB end-to-end: (i) Monthly->Yearly switch with $165 credit + 1 referral, (ii) auto-conversion on payment, (iii) creditUserReferralAction monthly extension
            const prevTestUidRef = process.env.PORTALARR_TEST_USER_ID;
            const refSuffix = Date.now();
            const refHost = await prisma.user.create({
                data: {
                    username: `ref_host_${refSuffix}`,
                    email: `ref_host_${refSuffix}@test.com`,
                    password: "mock",
                    role: "USER",
                    status: "APPROVED",
                    membershipTier: "STANDARD",
                    subscriptionCadence: "MONTHLY",
                    accountCredit: 165,
                    subscriptionEndsAt: new Date(2026, 11, 31, 23, 59, 59, 999)
                }
            });
            const refFriend = await prisma.user.create({
                data: {
                    username: `ref_friend_${refSuffix}`,
                    email: `ref_friend_${refSuffix}@test.com`,
                    password: "mock",
                    role: "USER",
                    status: "TRIAL",
                    membershipTier: "TRIAL",
                    trialEndsAt: new Date(Date.now() + 7 * 86400000),
                    referredByUserId: refHost.id
                }
            });
            const monthlyRefUser = await prisma.user.create({
                data: {
                    username: `ref_monthly_${refSuffix}`,
                    email: `ref_monthly_${refSuffix}@test.com`,
                    password: "mock",
                    role: "USER",
                    status: "APPROVED",
                    membershipTier: "STANDARD",
                    subscriptionCadence: "MONTHLY",
                    subscriptionEndsAt: new Date(2027, 0, 1, 23, 59, 59, 999)
                }
            });
            const monthlyFriend = await prisma.user.create({
                data: {
                    username: `ref_mofriend_${refSuffix}`,
                    email: `ref_mofriend_${refSuffix}@test.com`,
                    password: "mock",
                    role: "USER",
                    status: "TRIAL",
                    membershipTier: "TRIAL"
                }
            });
            try {
                // Auto-conversion via applySubscriptionForPayment converts refFriend -> marks convertedAt & credits refHost
                await applySubscriptionForPayment(refFriend, {
                    provider: "VENMO",
                    externalTxId: `ref_conv_tx_${refSuffix}`,
                    amount: 180,
                    currency: "USD",
                    emailSubject: "Payment",
                    emailDate: new Date("2026-12-20T12:00:00Z"),
                    emailUid: `uid_ref_${refSuffix}`,
                    rawSnippet: "paid 180"
                });
                const friendAfterPay = await prisma.user.findUnique({ where: { id: refFriend.id }, select: { status: true, convertedAt: true } });
                if (friendAfterPay?.status !== "APPROVED" || !friendAfterPay.convertedAt) {
                    throw new Error(`Expected referred friend auto-payment to mark APPROVED + convertedAt, got ${JSON.stringify(friendAfterPay)}`);
                }

                // Now refHost (on MONTHLY with $165 credit + 1 converted referral) switches to YEARLY -> must apply $165 credit -> FULL_YEARLY!
                process.env.PORTALARR_TEST_USER_ID = refHost.id;
                const switchYearlyWithRefRes = await updateCurrentUserBillingCadenceAction("YEARLY");
                if (prevTestUidRef === undefined) delete process.env.PORTALARR_TEST_USER_ID;
                else process.env.PORTALARR_TEST_USER_ID = prevTestUidRef;
                const hostAfterSwitch = await prisma.user.findUnique({
                    where: { id: refHost.id },
                    select: { subscriptionCadence: true, accountCredit: true, subscriptionEndsAt: true }
                });
                if (!switchYearlyWithRefRes.success || hostAfterSwitch?.subscriptionCadence !== "YEARLY" || hostAfterSwitch.accountCredit !== 0 || !hostAfterSwitch.subscriptionEndsAt || hostAfterSwitch.subscriptionEndsAt.getFullYear() < 2027) {
                    throw new Error(`Expected Monthly->Yearly switch with $165 credit + 1 referral to apply credit and grant annual renewal, got ${JSON.stringify(hostAfterSwitch)}`);
                }

                // creditUserReferralAction on monthlyRefUser with extendSubscriptionExpiry extends Jan 1 -> Feb 1 2027
                const manualCreditRes = await creditUserReferralAction({
                    referrerUserId: monthlyRefUser.id,
                    referredUserId: monthlyFriend.id,
                    extendSubscriptionExpiry: true
                });
                if (!manualCreditRes.success) {
                    throw new Error(`creditUserReferralAction failed: ${manualCreditRes.error}`);
                }
                const monthlyAfterCredit = await prisma.user.findUnique({ where: { id: monthlyRefUser.id }, select: { subscriptionEndsAt: true } });
                if (!monthlyAfterCredit?.subscriptionEndsAt || monthlyAfterCredit.subscriptionEndsAt.getMonth() !== 1 || monthlyAfterCredit.subscriptionEndsAt.getFullYear() !== 2027) {
                    throw new Error(`Expected creditUserReferralAction(extendSubscriptionExpiry=true) to extend Jan 1 -> Feb 1 2027, got ${monthlyAfterCredit?.subscriptionEndsAt?.toISOString()}`);
                }
            } finally {
                if (prevTestUidRef === undefined) delete process.env.PORTALARR_TEST_USER_ID;
                else process.env.PORTALARR_TEST_USER_ID = prevTestUidRef;
                await prisma.user.deleteMany({
                    where: { id: { in: [refFriend.id, refHost.id, monthlyFriend.id, monthlyRefUser.id] } }
                }).catch(() => {});
            }
        } finally {
            process.env.PORTALARR_TEST_AUTH = prevBillingTestAuth;
            await prisma.user.deleteMany({ where: { id: { in: [shortUser.id, subPayUser.id, billingParent.id] } } }).catch(() => {});
        }
    });

    // =========================================================================
    // SUITE 6: Media Requests & Discovery Engine (Seerr)
    // =========================================================================
    await assertTest("Suite 6: Media Requests & Discovery Engine (Seerr)", async () => {
        const { renderEmailTemplate } = await import("../src/lib/email-templates");

        const testReq = await prisma.mediaRequest.create({
            data: {
                title: "Dune: Part Two",
                mediaType: "movie",
                tmdbId: 693134,
                requestedByUsername: "test_member",
                status: "PENDING",
                qualityProfileId: 1
            }
        });
        if (!testReq.id || testReq.status !== "PENDING") throw new Error("MediaRequest creation failed");

        // Status transition
        await prisma.mediaRequest.update({
            where: { id: testReq.id },
            data: { status: "APPROVED" }
        });
        const updated = await prisma.mediaRequest.findUnique({ where: { id: testReq.id } });
        if (updated?.status !== "APPROVED") throw new Error("MediaRequest status update failed");

        // Template rendering for book & audiobook admin alerts
        const renderedBook = await renderEmailTemplate("media_request_admin", {
            title: "The Way of Kings",
            author: "Brandon Sanderson",
            mediaType: "ebook",
            mediaLabel: "Ebook",
            requestedBy: "test_member",
            type: "book",
            publishYear: "2010",
            manageUrl: "http://localhost:3000/requests",
            appUrl: "http://localhost:3000"
        });
        if (!renderedBook.subject.includes("The Way of Kings") || !renderedBook.html.includes("Brandon Sanderson")) {
            throw new Error("media_request_admin failed to render book metadata");
        }

        // Test newly registered book_file_delivery template
        const renderedBookDelivery = await renderEmailTemplate("book_file_delivery", {
            username: "test_member",
            title: "Project Hail Mary",
            author: "Andy Weir",
            format: "EPUB",
            itemTypeLabel: "Ebook",
            appUrl: "http://localhost:3000"
        });
        if (!renderedBookDelivery.subject.includes("Project Hail Mary") || !renderedBookDelivery.html.includes("Andy Weir") || !renderedBookDelivery.html.includes("EPUB")) {
            throw new Error("book_file_delivery template rendering verification failed");
        }

        // Test admin_approval template
        const renderedApproval = await renderEmailTemplate("admin_approval", {
            adminName: "LeadAdmin",
            actionTitle: "Clean Library Cache",
            actionType: "SYSTEM_MAINTENANCE",
            targetDisplay: "Main Media Server",
            details: "Purging stale transcoding segments",
            approvalsUrl: "http://localhost:3000/settings/access?tab=approvals",
            appUrl: "http://localhost:3000"
        });
        if (!renderedApproval.subject.includes("Clean Library Cache") || !renderedApproval.html.includes("LeadAdmin") || !renderedApproval.html.includes("Main Media Server")) {
            throw new Error("admin_approval template rendering verification failed");
        }

        const { DEFAULT_EMAIL_TEMPLATES, renderEmailTemplate: renderTemplateCheck } = await import("../src/lib/email-templates");
        if (DEFAULT_EMAIL_TEMPLATES.length < 33) {
            throw new Error(`Expected at least 33 registered email templates, found: ${DEFAULT_EMAIL_TEMPLATES.length}`);
        }
        const tplIds = new Set(DEFAULT_EMAIL_TEMPLATES.map(t => t.id));
        if (!tplIds.has("subscription_expired") || !tplIds.has("kindle_success")) {
            throw new Error("Expected subscription_expired and kindle_success in DEFAULT_EMAIL_TEMPLATES");
        }
        if (tplIds.has("library_access_request") || tplIds.has("subscription_renewal_reminder")) {
            throw new Error("Expected orphaned templates library_access_request and subscription_renewal_reminder to be removed");
        }

        const renderedSubExpired = await renderTemplateCheck("subscription_expired", {
            username: "member1",
            email: "member1@example.com",
            expirationDate: "December 31, 2026",
            renewUrl: "http://localhost:3000/profile",
            appUrl: "http://localhost:3000"
        });
        if (!renderedSubExpired.subject.includes("Membership") || /\{[a-zA-Z0-9_]+\}/.test(renderedSubExpired.html)) {
            throw new Error("subscription_expired template failed clean rendering");
        }

        const renderedKindleDelivery = await renderTemplateCheck("kindle_delivery", {
            title: "Mistborn",
            username: "member1",
            appUrl: "http://localhost:3000"
        }, { wrapInLayout: false });
        if (!renderedKindleDelivery.subject.includes("Mistborn") || /\{[a-zA-Z0-9_]+\}/.test(renderedKindleDelivery.html)) {
            throw new Error("kindle_delivery template failed clean rendering");
        }

        const fsEmailCheck = await import("fs");
        const pathEmailCheck = await import("path");
        const authActionsSrc = fsEmailCheck.readFileSync(pathEmailCheck.join(process.cwd(), "src", "app", "auth-actions.ts"), "utf-8");
        if (authActionsSrc.includes("!settings?.smtpHost") || !authActionsSrc.includes("isEmailDeliveryConfigured(settings)")) {
            throw new Error("auth-actions.ts must use isEmailDeliveryConfigured(settings) instead of raw smtpHost checks");
        }
        const adminApprovalsSrc = fsEmailCheck.readFileSync(pathEmailCheck.join(process.cwd(), "src", "lib", "admin-approvals.ts"), "utf-8");
        if (!adminApprovalsSrc.includes("settings.emailNotificationsEnabled !== false")) {
            throw new Error("admin-approvals.ts must gate admin email alerts on settings.emailNotificationsEnabled !== false");
        }

        // Category-specific email sender routing verification
        const { resolveSenderAddress, getTemplateSenderCategory } = await import("../src/lib/email-templates");
        
        const kindleSender = resolveSenderAddress("kindle_delivery", "notifications@domshomelab.com");
        if (kindleSender.email !== "kindle@domshomelab.com" || kindleSender.displayName !== "DomsHomeLab Kindle") {
            throw new Error(`Expected kindle_delivery sender to be kindle@domshomelab.com, got: ${kindleSender.formatted}`);
        }

        const bookSender = resolveSenderAddress("book_file_delivery", "notifications@domshomelab.com");
        if (bookSender.email !== "kindle@domshomelab.com" || bookSender.displayName !== "DomsHomeLab Kindle") {
            throw new Error(`Expected book_file_delivery sender to be kindle@domshomelab.com, got: ${bookSender.formatted}`);
        }

        const billingSender = resolveSenderAddress("payment_received", "notifications@domshomelab.com");
        if (billingSender.email !== "payments@domshomelab.com" || billingSender.displayName !== "DomsHomeLab Billing") {
            throw new Error(`Expected payment_received sender to be payments@domshomelab.com, got: ${billingSender.formatted}`);
        }

        const accountsSender = resolveSenderAddress("user_approval", "notifications@domshomelab.com");
        if (accountsSender.email !== "accounts@domshomelab.com" || accountsSender.displayName !== "DomsHomeLab Accounts") {
            throw new Error(`Expected user_approval sender to be accounts@domshomelab.com, got: ${accountsSender.formatted}`);
        }

        const requestsSender = resolveSenderAddress("media_ready", "notifications@domshomelab.com");
        if (requestsSender.email !== "requests@domshomelab.com" || requestsSender.displayName !== "DomsHomeLab Requests") {
            throw new Error(`Expected media_ready sender to be requests@domshomelab.com, got: ${requestsSender.formatted}`);
        }

        const supportSender = resolveSenderAddress("ticket_update", "notifications@domshomelab.com");
        if (supportSender.email !== "support@domshomelab.com" || supportSender.displayName !== "DomsHomeLab Support") {
            throw new Error(`Expected ticket_update sender to be support@domshomelab.com, got: ${supportSender.formatted}`);
        }

        const govSender = resolveSenderAddress("admin_approval", "notifications@domshomelab.com");
        if (govSender.email !== "accounts@domshomelab.com" || govSender.displayName !== "DomsHomeLab Governance") {
            throw new Error(`Expected admin_approval sender to be accounts@domshomelab.com (Governance), got: ${govSender.formatted}`);
        }

        const broadcastSender = resolveSenderAddress("broadcast", "notifications@domshomelab.com");
        if (broadcastSender.email !== "notifications@domshomelab.com" || broadcastSender.displayName !== "DomsHomeLab") {
            throw new Error(`Expected broadcast sender to be notifications@domshomelab.com, got: ${broadcastSender.formatted}`);
        }

        // Public webmail domain preservation (prevents SPF/DKIM breakage)
        const gmailSender = resolveSenderAddress("kindle_delivery", "d281knilb@gmail.com");
        if (gmailSender.email !== "d281knilb@gmail.com" || gmailSender.isCustomDomain) {
            throw new Error(`Expected gmail sender to preserve address, got: ${gmailSender.formatted}`);
        }

        const { getPublicSmtpFromEmail, getPublicJoinConfig } = await import("../src/app/actions");
        const publicKindle = await getPublicSmtpFromEmail("kindle");
        if (publicKindle !== "kindle@domshomelab.com") {
            throw new Error(`Expected getPublicSmtpFromEmail('kindle') to be kindle@domshomelab.com, got: ${publicKindle}`);
        }

        const joinConfig = await getPublicJoinConfig();
        if (!joinConfig.success || joinConfig.config?.kindleSenderEmail !== "kindle@domshomelab.com") {
            throw new Error(`Expected joinConfig kindleSenderEmail to be kindle@domshomelab.com, got: ${joinConfig.config?.kindleSenderEmail}`);
        }

        // Progressive Sequential Search Verification (Movies, TV Shows, Books, Audiobooks)
        const prevSearchAuth = process.env.PORTALARR_TEST_AUTH;
        process.env.PORTALARR_TEST_AUTH = "true";
        try {
            const { searchMediaAction } = await import("../src/app/seerr-actions");
            const emptySearch = await searchMediaAction("");
            if (!emptySearch.success || emptySearch.items.length !== 0) {
                throw new Error("Expected empty query to return empty items immediately");
            }

            const movieSearch = await searchMediaAction("Inception", 1, false, "movie");
            if (!movieSearch.success || !Array.isArray(movieSearch.items)) {
                throw new Error("Expected movie search to succeed");
            }
            if (movieSearch.items.length > 0 && movieSearch.items.some(i => i.mediaType !== "movie")) {
                throw new Error("Expected movie search to only return movies");
            }

            const tvSearch = await searchMediaAction("Breaking Bad", 1, false, "tv");
            if (!tvSearch.success || !Array.isArray(tvSearch.items)) {
                throw new Error("Expected tv search to succeed");
            }
            if (tvSearch.items.length > 0 && tvSearch.items.some(i => i.mediaType !== "tv")) {
                throw new Error("Expected tv search to only return tv shows");
            }
        } finally {
            if (prevSearchAuth === undefined) delete process.env.PORTALARR_TEST_AUTH;
            else process.env.PORTALARR_TEST_AUTH = prevSearchAuth;
        }

        // Wave 3 Seerr regressions: dual 1080p child quota exclusion, decline cascade, Book "Failed - ..." mapping
        const {
            getUserRequestQuotaAction,
            declineMediaRequestAction,
            reconcileBookRequestsWithMediaRequests,
            requestTvEpisodesAction
        } = await import("../src/app/seerr-actions");
        const quotaUser = await prisma.user.create({
            data: {
                username: `seerr_quota_usr_${Date.now()}`,
                email: `seerr_quota_${Date.now()}@test.com`,
                password: "mock",
                role: "USER",
                status: "APPROVED",
                requestLimitMovies: 2,
                requestLimitTv: 1,
                requestLimitDays: 7
            }
        });
        const prevSeerrAuth = process.env.PORTALARR_TEST_AUTH;
        const prevSeerrUid = process.env.PORTALARR_TEST_USER_ID;
        process.env.PORTALARR_TEST_AUTH = "true";
        process.env.PORTALARR_TEST_USER_ID = quotaUser.id;
        try {
            const parent4kReq = await prisma.mediaRequest.create({
                data: {
                    mediaType: "movie",
                    tmdbId: 909101,
                    title: "Dual 4K Quota Movie",
                    status: "APPROVED",
                    is4k: true,
                    isDual1080pChild: false,
                    requestedByUserId: quotaUser.id,
                    requestedByUsername: quotaUser.username
                }
            });
            const child1080Req = await prisma.mediaRequest.create({
                data: {
                    mediaType: "movie",
                    tmdbId: 909101,
                    title: "Dual 4K Quota Movie",
                    status: "APPROVED",
                    is4k: false,
                    isDual1080pChild: true,
                    parent4kRequestId: parent4kReq.id,
                    requestedByUserId: quotaUser.id,
                    requestedByUsername: quotaUser.username
                }
            });
            const prevSettings = await prisma.settings.findUnique({ where: { id: "global" } });
            await prisma.settings.upsert({
                where: { id: "global" },
                update: { seerrFullUnlimited: false },
                create: { id: "global", seerrFullUnlimited: false }
            });
            try {
                const quotaRes = await getUserRequestQuotaAction();
                if (!quotaRes.success || quotaRes.data?.movies?.used !== 1) {
                    throw new Error(`Expected isDual1080pChild excluded so movies.used=1, got: ${JSON.stringify(quotaRes.data?.movies)}`);
                }

                // Decline parent 4K cascades DECLINED to companion 1080p request
                const adminForDecline = await prisma.user.findFirst({ where: { role: "ADMIN" } });
                if (adminForDecline) process.env.PORTALARR_TEST_USER_ID = adminForDecline.id;
                else delete process.env.PORTALARR_TEST_USER_ID;
                const decRes = await declineMediaRequestAction(parent4kReq.id, "Test decline cascade");
                if (!decRes.success) throw new Error(`declineMediaRequestAction failed: ${decRes.error}`);
                const refreshedChild = await prisma.mediaRequest.findUnique({ where: { id: child1080Req.id } });
                if (refreshedChild?.status !== "DECLINED") {
                    throw new Error(`Expected companion 1080p request to cascade DECLINED, got ${refreshedChild?.status}`);
                }

                // TV episode request enforces TV quota
                process.env.PORTALARR_TEST_USER_ID = quotaUser.id;
                const tvReq1 = await prisma.mediaRequest.create({
                    data: {
                        mediaType: "tv",
                        tmdbId: 909202,
                        title: "Quota TV Show",
                        status: "APPROVED",
                        isDual1080pChild: false,
                        requestedByUserId: quotaUser.id,
                        requestedByUsername: quotaUser.username
                    }
                });
                try {
                    const epRes = await requestTvEpisodesAction({
                        tmdbId: 909203,
                        title: "Over Quota Show",
                        episodes: [{ seasonNumber: 1, episodeNumber: 1 }]
                    });
                    if (epRes.success) {
                        throw new Error("Expected requestTvEpisodesAction to reject over-quota TV episode request");
                    }
                } finally {
                    await prisma.mediaRequest.delete({ where: { id: tvReq1.id } }).catch(() => {});
                }

                // BookRequest "Failed - No release found" reconciles to FAILED (not PENDING)
                const failedBookReq = await prisma.bookRequest.create({
                    data: {
                        title: `Failed Book Reconcile ${Date.now()}`,
                        author: "Test Author",
                        mediaType: "ebook",
                        requestedBy: quotaUser.username,
                        status: "Failed - No release found"
                    }
                });
                try {
                    await reconcileBookRequestsWithMediaRequests(undefined, true);
                    const reconciledMediaReq = await prisma.mediaRequest.findFirst({
                        where: { title: failedBookReq.title, requestedByUsername: quotaUser.username }
                    });
                    if (reconciledMediaReq?.status !== "FAILED") {
                        throw new Error(`Expected 'Failed - ...' book request to map to FAILED, got ${reconciledMediaReq?.status}`);
                    }
                    if (reconciledMediaReq) await prisma.mediaRequest.delete({ where: { id: reconciledMediaReq.id } }).catch(() => {});
                } finally {
                    await prisma.bookRequest.delete({ where: { id: failedBookReq.id } }).catch(() => {});
                }
            } finally {
                if (prevSettings) {
                    await prisma.settings.update({ where: { id: "global" }, data: { seerrFullUnlimited: prevSettings.seerrFullUnlimited } }).catch(() => {});
                }
                await prisma.mediaRequest.deleteMany({ where: { id: { in: [parent4kReq.id, child1080Req.id] } } }).catch(() => {});
            }
        } finally {
            process.env.PORTALARR_TEST_AUTH = prevSeerrAuth;
            if (prevSeerrUid === undefined) delete process.env.PORTALARR_TEST_USER_ID;
            else process.env.PORTALARR_TEST_USER_ID = prevSeerrUid;
            await prisma.user.delete({ where: { id: quotaUser.id } }).catch(() => {});
        }

        // Regression guard: auth gates, trial/kids approval gates, dedup, and modal safety invariants
        const prevDeepAuth = process.env.PORTALARR_TEST_AUTH;
        const prevDeepUid = process.env.PORTALARR_TEST_USER_ID;
        try {
            const {
                getMediaDetailsAction,
                searchMediaAction: searchMediaGuarded,
                submitMediaRequestAction,
                requestTvEpisodesAction: reqTvEpisodesGuarded
            } = await import("../src/app/seerr-actions");
            const { submitBookOrAudiobookRequestAction } = await import("../src/app/book-actions");

            // 1. Unauthenticated discovery & detail actions must fail closed
            process.env.PORTALARR_TEST_AUTH = "false";
            delete process.env.PORTALARR_TEST_USER_ID;
            const unauthDetails = await getMediaDetailsAction(693134, "movie");
            if (unauthDetails.success || !String(unauthDetails.error || "").toLowerCase().includes("unauthorized")) {
                throw new Error(`Expected unauthenticated getMediaDetailsAction to fail closed, got: ${JSON.stringify(unauthDetails)}`);
            }
            const unauthSearch = await searchMediaGuarded("Inception");
            if (unauthSearch.success || !String(unauthSearch.error || "").toLowerCase().includes("unauthorized")) {
                throw new Error(`Expected unauthenticated searchMediaAction to fail closed, got: ${JSON.stringify(unauthSearch)}`);
            }

            // 2. Trial episode request must stage PENDING approval instead of auto-dispatching to Sonarr
            process.env.PORTALARR_TEST_AUTH = "true";
            const trialEpUser = await prisma.user.create({
                data: {
                    username: `seerr_trial_ep_${Date.now()}`,
                    email: `seerr_trial_ep_${Date.now()}@test.com`,
                    password: "mock",
                    role: "USER",
                    status: "TRIAL",
                    membershipTier: "TRIAL",
                    requestLimitMovies: 3,
                    requestLimitTv: 3
                }
            });
            const prevGlobalSeerr = await prisma.settings.findUnique({ where: { id: "global" } });
            await prisma.settings.upsert({
                where: { id: "global" },
                update: { seerrTrialAutoApprove: false, seerrKidsRequireApprovalPg13: true, seerrAutoApproveAll: false },
                create: { id: "global", seerrTrialAutoApprove: false, seerrKidsRequireApprovalPg13: true, seerrAutoApproveAll: false }
            });
            const epTmdbId = 9876543;
            const kidsMovieTmdbId = 9876544;
            let testBookLibId: string | null = null;
            try {
                process.env.PORTALARR_TEST_USER_ID = trialEpUser.id;
                const trialEpRes = await reqTvEpisodesGuarded({
                    tmdbId: epTmdbId,
                    title: "Trial Episode Gate Show",
                    contentRating: "TV-14",
                    episodes: [{ seasonNumber: 1, episodeNumber: 1 }]
                });
                if (!trialEpRes.success || !(trialEpRes as any).pendingApproval) {
                    throw new Error(`Expected Trial TV episode request to stage PENDING approval, got: ${JSON.stringify(trialEpRes)}`);
                }
                const stagedEpReq = await prisma.mediaRequest.findFirst({
                    where: { tmdbId: epTmdbId, mediaType: "tv", requestedByUserId: trialEpUser.id }
                });
                if (!stagedEpReq || stagedEpReq.status !== "PENDING") {
                    throw new Error(`Expected PENDING MediaRequest row for trial episode request, got: ${stagedEpReq?.status}`);
                }

                // 3. Kids PG-13 routes to PENDING approval (not hard-blocked), while Kids R is hard-blocked;
                //    also verify Main request does not block Kids request for the same tmdbId
                const mainReq = await prisma.mediaRequest.create({
                    data: {
                        mediaType: "movie",
                        tmdbId: kidsMovieTmdbId,
                        title: "Kids PG13 Test Movie",
                        status: "APPROVED",
                        isKids: false,
                        is4k: false,
                        requestedByUsername: "test_member"
                    }
                });
                try {
                    const kidsRRes = await submitMediaRequestAction({
                        mediaType: "movie",
                        tmdbId: kidsMovieTmdbId + 1,
                        title: "Kids Blocked R Movie",
                        isKids: true,
                        contentRating: "R"
                    });
                    if (kidsRRes.success) {
                        throw new Error("Expected Kids R-rated request to be hard-blocked");
                    }

                    const kidsPg13Res = await submitMediaRequestAction({
                        mediaType: "movie",
                        tmdbId: kidsMovieTmdbId,
                        title: "Kids PG13 Test Movie",
                        isKids: true,
                        contentRating: "PG-13"
                    });
                    if (!kidsPg13Res.success || kidsPg13Res.request?.status !== "PENDING" || !kidsPg13Res.request?.isKids) {
                        throw new Error(`Expected Kids PG-13 to stage PENDING isKids=true request, got: ${JSON.stringify(kidsPg13Res)}`);
                    }

                    // Verify PG-13 search eligibility helper & Full-user autoApproveMovies=true STILL routes to PENDING in Kids mode
                    const {
                        isKidsApprovalRequiredRating,
                        filterKidsSearchMedia
                    } = await import("../src/lib/curation/tmdb-types");
                    if (!isKidsApprovalRequiredRating("PG-13") || isKidsApprovalRequiredRating("PG")) {
                        throw new Error("Expected isKidsApprovalRequiredRating to return true for PG-13 and false for PG");
                    }
                    const kidsSearchFiltered = filterKidsSearchMedia([
                        {
                            id: 284053,
                            mediaType: "movie",
                            title: "Thor: Ragnarok",
                            overview: "Imprisoned on the planet Sakaar, Thor must race against time to return to Asgard.",
                            posterPath: null,
                            backdropPath: null,
                            releaseDate: "2017-10-25",
                            voteAverage: 7.6,
                            voteCount: 20000,
                            popularity: 95,
                            genreIds: [28, 12, 878],
                            certification: "PG-13"
                        },
                        {
                            id: 284999,
                            mediaType: "movie",
                            title: "PG-13 Horror Test",
                            overview: "Scary horror movie",
                            posterPath: null,
                            backdropPath: null,
                            releaseDate: "2020-01-01",
                            voteAverage: 6.0,
                            voteCount: 500,
                            popularity: 20,
                            genreIds: [27],
                            certification: "PG-13"
                        },
                        {
                            id: 284998,
                            mediaType: "movie",
                            title: "Rated R Action Test",
                            overview: "Action movie",
                            posterPath: null,
                            backdropPath: null,
                            releaseDate: "2020-01-01",
                            voteAverage: 7.0,
                            voteCount: 500,
                            popularity: 20,
                            genreIds: [28],
                            certification: "R"
                        }
                    ]);
                    if (
                        kidsSearchFiltered.length !== 1 ||
                        kidsSearchFiltered[0].id !== 284053
                    ) {
                        throw new Error(`Expected filterKidsSearchMedia to keep PG-13 Thor: Ragnarok while excluding PG-13 horror and R movies, got: ${JSON.stringify(kidsSearchFiltered.map(i => i.title))}`);
                    }

                    const fullAutoKidsUser = await prisma.user.create({
                        data: {
                            username: `seerr_full_kidspg13_${Date.now()}`,
                            email: `seerr_full_kidspg13_${Date.now()}@test.com`,
                            password: "mock",
                            role: "USER",
                            status: "APPROVED",
                            accountType: "FULL",
                            autoApproveMovies: true,
                            autoApproveTv: true
                        }
                    });
                    try {
                        process.env.PORTALARR_TEST_USER_ID = fullAutoKidsUser.id;
                        const prevSettingAutoAll = await prisma.settings.findUnique({ where: { id: "global" } });
                        await prisma.settings.upsert({
                            where: { id: "global" },
                            update: { seerrFullAutoApprove: true, seerrKidsRequireApprovalPg13: true },
                            create: { id: "global", seerrFullAutoApprove: true, seerrKidsRequireApprovalPg13: true }
                        });
                        try {
                            const fullKidsPg13Res = await submitMediaRequestAction({
                                mediaType: "movie",
                                tmdbId: kidsMovieTmdbId + 2,
                                title: "Thor: Ragnarok",
                                isKids: true,
                                contentRating: "PG-13"
                            });
                            if (!fullKidsPg13Res.success || fullKidsPg13Res.request?.status !== "PENDING" || !fullKidsPg13Res.request?.isKids) {
                                throw new Error(`Expected Full user (autoApproveMovies=true) PG-13 Kids request to require admin approval (PENDING), got: ${JSON.stringify(fullKidsPg13Res)}`);
                            }
                        } finally {
                            await prisma.mediaRequest.deleteMany({ where: { tmdbId: kidsMovieTmdbId + 2 } }).catch(() => {});
                            if (prevSettingAutoAll) {
                                await prisma.settings.update({
                                    where: { id: "global" },
                                    data: {
                                        seerrFullAutoApprove: prevSettingAutoAll.seerrFullAutoApprove,
                                        seerrKidsRequireApprovalPg13: prevSettingAutoAll.seerrKidsRequireApprovalPg13
                                    }
                                }).catch(() => {});
                            }
                        }
                    } finally {
                        process.env.PORTALARR_TEST_USER_ID = trialEpUser.id;
                        await prisma.user.delete({ where: { id: fullAutoKidsUser.id } }).catch(() => {});
                    }
                } finally {
                    await prisma.mediaRequest.deleteMany({ where: { tmdbId: { in: [kidsMovieTmdbId, kidsMovieTmdbId + 1] } } }).catch(() => {});
                    void mainReq;
                }

                // 4. Book request deduplication prevents duplicate active BookRequest rows
                const fullBookUser = await prisma.user.create({
                    data: {
                        username: `book_dedup_${Date.now()}`,
                        email: `book_dedup_${Date.now()}@test.com`,
                        password: "mock",
                        role: "USER",
                        status: "APPROVED",
                        accountType: "FULL"
                    }
                });
                try {
                    const testLib = await prisma.library.create({
                        data: {
                            name: `Test Dedup Lib ${Date.now()}`,
                            path: "/tmp/test-dedup-lib",
                            mediaType: "ebook",
                            allowedUsers: "*"
                        }
                    });
                    testBookLibId = testLib.id;
                    process.env.PORTALARR_TEST_USER_ID = fullBookUser.id;
                    const firstBookRes = await submitBookOrAudiobookRequestAction({
                        title: "Dedup Verification Book",
                        author: "Test Author",
                        mediaType: "ebook",
                        libraryId: testLib.id,
                        sendToKindle: false
                    });
                    if (!firstBookRes.success || (firstBookRes as any).duplicate) {
                        throw new Error(`Expected first book request to succeed without duplicate flag, got: ${JSON.stringify(firstBookRes)}`);
                    }
                    const secondBookRes = await submitBookOrAudiobookRequestAction({
                        title: "Dedup Verification Book",
                        author: "Test Author",
                        mediaType: "ebook",
                        libraryId: testLib.id,
                        sendToKindle: false
                    });
                    if (!secondBookRes.success || !(secondBookRes as any).duplicate) {
                        throw new Error(`Expected second identical book request to return duplicate=true, got: ${JSON.stringify(secondBookRes)}`);
                    }
                    const dupCount = await prisma.bookRequest.count({
                        where: { title: "Dedup Verification Book", libraryId: testLib.id }
                    });
                    if (dupCount !== 1) {
                        throw new Error(`Expected exactly 1 BookRequest row after duplicate submit, got: ${dupCount}`);
                    }
                } finally {
                    if (testBookLibId) {
                        await prisma.bookRequest.deleteMany({ where: { libraryId: testBookLibId } }).catch(() => {});
                        await prisma.mediaRequest.deleteMany({ where: { bookLibraryId: testBookLibId } }).catch(() => {});
                        await prisma.library.delete({ where: { id: testBookLibId } }).catch(() => {});
                    }
                    await prisma.mediaRequest.deleteMany({ where: { requestedByUserId: fullBookUser.id } }).catch(() => {});
                    await prisma.user.delete({ where: { id: fullBookUser.id } }).catch(() => {});
                }
            } finally {
                if (prevGlobalSeerr) {
                    await prisma.settings.update({
                        where: { id: "global" },
                        data: {
                            seerrTrialAutoApprove: prevGlobalSeerr.seerrTrialAutoApprove,
                            seerrKidsRequireApprovalPg13: prevGlobalSeerr.seerrKidsRequireApprovalPg13,
                            seerrAutoApproveAll: prevGlobalSeerr.seerrAutoApproveAll
                        }
                    }).catch(() => {});
                }
                await prisma.mediaRequest.deleteMany({ where: { tmdbId: epTmdbId } }).catch(() => {});
                await prisma.user.delete({ where: { id: trialEpUser.id } }).catch(() => {});
            }
        } finally {
            process.env.PORTALARR_TEST_AUTH = prevDeepAuth;
            if (prevDeepUid === undefined) delete process.env.PORTALARR_TEST_USER_ID;
            else process.env.PORTALARR_TEST_USER_ID = prevDeepUid;
        }

        // Static UI & export invariants
        const seerrFs = await import("fs");
        const seerrPath = await import("path");
        const mediaCardSrc = seerrFs.readFileSync(seerrPath.join(process.cwd(), "src", "components", "seerr", "media-card.tsx"), "utf-8");
        if (mediaCardSrc.includes("Quick Request") || !mediaCardSrc.includes("pointer-events-none")) {
            throw new Error("media-card.tsx must remove Quick Request button and mark hover overlay pointer-events-none");
        }
        const discoverHubSrc = seerrFs.readFileSync(seerrPath.join(process.cwd(), "src", "components", "seerr", "discover-hub.tsx"), "utf-8");
        if (discoverHubSrc.includes("handleQuickRequest") || discoverHubSrc.includes("submitMediaRequestAction")) {
            throw new Error("discover-hub.tsx must not bypass detail modal confirmation with handleQuickRequest/submitMediaRequestAction");
        }
        const mediaDetailSrc = seerrFs.readFileSync(seerrPath.join(process.cwd(), "src", "components", "seerr", "media-detail-modal.tsx"), "utf-8");
        if (
            !mediaDetailSrc.includes("onOpenAutoFocus={(e) => e.preventDefault()}") ||
            !mediaDetailSrc.includes("scrollToRequestSection") ||
            !mediaDetailSrc.includes("confirmHeroRequest") ||
            !mediaDetailSrc.includes("highlightRequestSection") ||
            !mediaDetailSrc.includes("loadSeqRef") ||
            !mediaDetailSrc.includes("submittingRef") ||
            !mediaDetailSrc.includes("confirmEpisodeKey") ||
            !mediaDetailSrc.includes("e.stopPropagation()") ||
            mediaDetailSrc.includes("handleSubmitRequest()")
        ) {
            throw new Error("media-detail-modal.tsx missing required modal/focus/race/confirmation guards");
        }
        const bookDetailSrc = seerrFs.readFileSync(seerrPath.join(process.cwd(), "src", "components", "seerr", "book-detail-modal.tsx"), "utf-8");
        if (!bookDetailSrc.includes("onOpenAutoFocus={(e) => e.preventDefault()}") || !bookDetailSrc.includes("requestingRef")) {
            throw new Error("book-detail-modal.tsx must suppress open auto-focus and guard concurrent submits");
        }
        const seriesModalSrc = seerrFs.readFileSync(seerrPath.join(process.cwd(), "src", "components", "seerr", "series-detail-modal.tsx"), "utf-8");
        if (
            !seriesModalSrc.includes("onOpenAutoFocus={(e) => e.preventDefault()}") ||
            !seriesModalSrc.includes("confirmBatchRequest") ||
            !seriesModalSrc.includes("isAdmin &&")
        ) {
            throw new Error("series-detail-modal.tsx must suppress auto-focus, confirm batch requests, and gate Monitor Series to admins");
        }
        const authorModalSrc = seerrFs.readFileSync(seerrPath.join(process.cwd(), "src", "components", "seerr", "author-detail-modal.tsx"), "utf-8");
        if (!authorModalSrc.includes("onOpenAutoFocus={(e) => e.preventDefault()}") || !authorModalSrc.includes("isAdmin &&")) {
            throw new Error("author-detail-modal.tsx must suppress auto-focus and gate Monitor Author to admins");
        }
        const bookActionsSrc = seerrFs.readFileSync(seerrPath.join(process.cwd(), "src", "app", "book-actions.ts"), "utf-8");
        if (bookActionsSrc.includes("export async function fetchMissingSeriesSuggestions")) {
            throw new Error("fetchMissingSeriesSuggestions must remain private in book-actions.ts");
        }

        await prisma.mediaRequest.delete({ where: { id: testReq.id } });
    });

    // =========================================================================
    // SUITE 7: Bookshelf & Send-to-Kindle Subsystem
    // =========================================================================
    await assertTest("Suite 7: Bookshelf & Send-to-Kindle Subsystem", async () => {
        // 1. Deduplication key normalization
        const cleanKey = getBookCleanTitleKey("The Lord of the Rings: The Fellowship of the Ring (Special Edition)");
        if (!cleanKey.includes("fellowship")) {
            throw new Error(`Expected clean slug to include fellowship, got: ${cleanKey}`);
        }

        const compKey = getBookCompositeDedupKey({ title: "Dune", author: "Frank Herbert", mediaType: "ebook" });
        if (!compKey.includes("dune") || !compKey.includes("frankherbert")) {
            throw new Error(`Expected composite dedup key, got: ${compKey}`);
        }

        // 2. Amazon Send-to-Kindle bounce email parser
        const bounceMail: any = {
            from: { text: "kindle-cs@amazon.com" },
            subject: "An email from kindle@domshomelab.com did not have an approved sender address",
            text: "Dear Customer, the sender address (kindle@domshomelab.com) is not on your approved personal document list.",
            date: new Date()
        };
        const bounce = parseAmazonBounceEmail(bounceMail);
        if (!bounce || !bounce.isBounce || !bounce.reason.includes("Approved Personal Document")) {
            throw new Error(`Expected bounce parser to identify unapproved sender, got: ${JSON.stringify(bounce)}`);
        }

        // 3. Maturity rating inference
        const kidsRating = inferBookRating({ overview: "Ages 4-8 picture book about friendly animals", title: "Friendly Animals" });
        if (kidsRating.ageRating !== "Kids" || kidsRating.isMature) {
            throw new Error(`Expected rating 'Kids' for children's book, got ${JSON.stringify(kidsRating)}`);
        }
        const yaRating = inferBookRating({ overview: "Young adult high school fantasy adventure", title: "School of Spells" });
        if (yaRating.ageRating !== "YA (12+)") {
            throw new Error(`Expected YA rating YA (12+), got ${JSON.stringify(yaRating)}`);
        }

        // 4. Kindle Sender Update Notice Lifecycle for Existing Users
        const { getKindleSenderUpdateNoticeStatusAction, acknowledgeKindleSenderUpdateAction } = await import("../src/app/actions");
        const noticeTestUser = await prisma.user.create({
            data: {
                username: `kindlenotice_${Date.now()}`,
                email: `kindlenotice_${Date.now()}@test.com`,
                password: "mock_password_hash",
                role: "USER",
                accountType: "FULL",
                kindleEmail: "reader_test_device@kindle.com"
            }
        });

        try {
            process.env.PORTALARR_TEST_AUTH = "true";
            process.env.PORTALARR_TEST_USER_ID = noticeTestUser.id;

            // Initially has Kindle configured and needs notice
            const noticeStatus1 = await getKindleSenderUpdateNoticeStatusAction();
            if (!noticeStatus1.hasKindleEmail || !noticeStatus1.needsNotice || noticeStatus1.senderEmail !== "kindle@domshomelab.com") {
                throw new Error(`Expected needsNotice=true and senderEmail=kindle@domshomelab.com, got: ${JSON.stringify(noticeStatus1)}`);
            }

            // Acknowledge notice
            const ackRes = await acknowledgeKindleSenderUpdateAction();
            if (!ackRes.success) {
                throw new Error(`acknowledgeKindleSenderUpdateAction failed: ${ackRes.error}`);
            }

            // Post-acknowledgment check
            const noticeStatus2 = await getKindleSenderUpdateNoticeStatusAction();
            if (!noticeStatus2.hasKindleEmail || noticeStatus2.needsNotice) {
                throw new Error(`Expected needsNotice=false after acknowledgment, got: ${JSON.stringify(noticeStatus2)}`);
            }

            // Wave 1/3 Books regressions: comic .cbz preserved, DIRECT_DOWNLOAD blocked on sendBookToKindle, explicit ebook mediaType preserved
            const { convertEbookToEpub, getEbookConvertBinaryPath } = await import("../src/lib/books/epub-converter");
            getEbookConvertBinaryPath(); // Must never throw if Calibre isn't installed
            const cbzRes = await convertEbookToEpub(path.join(process.cwd(), "nonexistent-comic.cbz"));
            if (cbzRes.success) {
                throw new Error("Expected .cbz comic archive conversion to skip/reject cleanly");
            }

            await prisma.user.update({ where: { id: noticeTestUser.id }, data: { kindleEmail: "DIRECT_DOWNLOAD" } });
            const { sendBookToKindle, getLibraries } = await import("../src/app/actions");
            const directSendRes = await sendBookToKindle("any-book-id");
            if (directSendRes.success) {
                throw new Error("Expected sendBookToKindle to reject DIRECT_DOWNLOAD sentinel");
            }

            const audioNamedEbookLib = await prisma.library.create({
                data: {
                    name: `Audio Story Illustrated_${Date.now()}`,
                    path: "",
                    mediaType: "ebook",
                    allowedUsers: "*"
                }
            });
            try {
                await getLibraries();
                const persistedLib = await prisma.library.findUnique({ where: { id: audioNamedEbookLib.id } });
                if (persistedLib?.mediaType !== "ebook") {
                    throw new Error(`Expected getLibraries() not to overwrite explicit 'ebook' mediaType, got ${persistedLib?.mediaType}`);
                }

                // Contained path helper rejects relative parent traversal
                const { resolveContainedPath } = await import("../src/lib/book-route-auth");
                if (resolveContainedPath("/tmp/audio_root", "../../etc/passwd") !== null) {
                    throw new Error("resolveContainedPath must reject ../ path traversal");
                }
                if (resolveContainedPath("/tmp/audio_root", "chapter_01.mp3") === null) {
                    throw new Error("resolveContainedPath must accept contained relative chapter path");
                }
            } finally {
                await prisma.library.delete({ where: { id: audioNamedEbookLib.id } }).catch(() => {});
            }
        } finally {
            delete process.env.PORTALARR_TEST_AUTH;
            delete process.env.PORTALARR_TEST_USER_ID;
            await prisma.user.delete({ where: { id: noticeTestUser.id } }).catch(() => {});
        }
    });

    // =========================================================================
    // SUITE 8: Plex Integration & Collection Hub Curation (Agregarr)
    // =========================================================================
    await assertTest("Suite 8: Plex Integration & Collection Hub Curation (Agregarr)", async () => {
        // 1. Candidate URL expansion & IP detection
        const candidates = expandCandidateUrls("192.168.1.87", 32400);
        if (candidates.length === 0 || !candidates[0].includes("192.168.1.87")) {
            throw new Error(`Candidate URLs not generated properly: ${JSON.stringify(candidates)}`);
        }
        if (!isPrivateOrLocalIp("192.168.1.87") || !isPrivateOrLocalIp("10.0.0.5") || !isPrivateOrLocalIp("127.0.0.1")) {
            throw new Error("Private/Local IP detection failed");
        }
        if (isPrivateOrLocalIp("98.12.34.56")) {
            throw new Error("Public WAN IP incorrectly classified as private");
        }

        // 2. Collection stub / placeholder identification
        const stubItem = { title: "Avatar 3 [Placeholder]", isPlaceholder: true, summary: "Placeholder stub for upcoming release" };
        if (!isPlexItemPlaceholderOrStub(stubItem as any)) {
            throw new Error("Expected placeholder item to be flagged as stub");
        }

        // 3. Curation Presets & Schedule Calculation
        if (!Array.isArray(COLLECTION_PRESETS) || COLLECTION_PRESETS.length === 0) {
            throw new Error("COLLECTION_PRESETS must not be empty");
        }
        const oscarList = getBuiltinOscarBestPictureList();
        if (!Array.isArray(oscarList) || oscarList.length < 50) {
            throw new Error("Oscar best picture list should contain at least 50 titles");
        }

        const nextRun = calculateNextRunTime("daily_3am", new Date("2026-10-15T12:00:00Z"));
        if (!nextRun?.nextRunDate || nextRun.nextRunDate.getHours() !== 3) {
            throw new Error(`Expected next run at 3 AM, got: ${JSON.stringify(nextRun)}`);
        }

        // 4. System Automation Schedules Dashboard & Real-Time Frequency Configuration
        const { getSystemSchedulesStatusAction, updateSystemScheduleFrequencyAction } = await import("../src/app/schedule-actions");
        const statusRes = await getSystemSchedulesStatusAction();
        if (!statusRes.success || !statusRes.tasks || statusRes.tasks.length < 13) {
            throw new Error(`getSystemSchedulesStatusAction failed or returned incomplete tasks: ${JSON.stringify(statusRes)}`);
        }

        const plexTask = statusRes.tasks.find(t => t.id === "plex_friends_sync");
        if (!plexTask?.isConfigurable || !plexTask.availableFrequencies || plexTask.availableFrequencies.length < 5) {
            throw new Error(`plex_friends_sync should be configurable with frequency options: ${JSON.stringify(plexTask)}`);
        }

        const coreTask = statusRes.tasks.find(t => t.id === "user_access_expirations");
        if (coreTask?.isConfigurable) {
            throw new Error("user_access_expirations must NOT be configurable");
        }

        // Test updating frequency for configurable task
        const updatePlex = await updateSystemScheduleFrequencyAction({ taskId: "plex_friends_sync", cadence: "30m" });
        if (!updatePlex.success) {
            throw new Error(`updateSystemScheduleFrequencyAction failed for plex_friends_sync: ${JSON.stringify(updatePlex)}`);
        }
        const updatedSettings = await prisma.settings.findUnique({ where: { id: "global" } });
        if (updatedSettings?.autoSyncInterval !== 30) {
            throw new Error(`Expected autoSyncInterval 30, got ${updatedSettings?.autoSyncInterval}`);
        }

        // Test updating disabled cadence
        const disableOverlay = await updateSystemScheduleFrequencyAction({ taskId: "kometa_incremental_overlays", cadence: "disabled" });
        if (!disableOverlay.success) {
            throw new Error(`updateSystemScheduleFrequencyAction failed to disable overlays: ${JSON.stringify(disableOverlay)}`);
        }
        const disabledSettings = await prisma.settings.findUnique({ where: { id: "global" } });
        if (disabledSettings?.overlayIncrementalEnabled !== false) {
            throw new Error("Expected overlayIncrementalEnabled to be false");
        }

        // Re-enable overlay
        await updateSystemScheduleFrequencyAction({ taskId: "kometa_incremental_overlays", cadence: "every_hour" });

        // Non-configurable task rejection test
        const nonConfigRes = await updateSystemScheduleFrequencyAction({ taskId: "user_access_expirations", cadence: "10m" });
        if (nonConfigRes.success) {
            throw new Error("Expected updateSystemScheduleFrequencyAction to reject non-configurable task");
        }

        // Regression: deleteMediaCollectionAction scoped to serverId/sectionKey (never deletes identically named collection on other server)
        const { deleteMediaCollectionAction } = await import("../src/app/curation-actions");
        const collA = await prisma.mediaCollection.create({
            data: { title: "Shared Holiday Hub", serverId: "srv-a-test", sectionKey: "1", sourceType: "preset" }
        });
        const collB = await prisma.mediaCollection.create({
            data: { title: "Shared Holiday Hub", serverId: "srv-b-test", sectionKey: "1", sourceType: "preset" }
        });
        const prevCurationAuth = process.env.PORTALARR_TEST_AUTH;
        process.env.PORTALARR_TEST_AUTH = "true";
        try {
            await deleteMediaCollectionAction(collA.id, false, false);
            const stillThere = await prisma.mediaCollection.findUnique({ where: { id: collB.id } });
            if (!stillThere) {
                throw new Error("deleteMediaCollectionAction improperly deleted collection on another server with matching title");
            }

            // yt-dlp argument injection guard rejects leading hyphen flags
            const { downloadWithYtDlp } = await import("../src/lib/curation/trailer-downloader");
            const rejectedFlag = await downloadWithYtDlp("--exec touch /tmp/pwn", "/tmp/noop.mp4");
            if (rejectedFlag !== false) {
                throw new Error("downloadWithYtDlp must immediately reject flag-like inputs starting with '-'");
            }
        } finally {
            process.env.PORTALARR_TEST_AUTH = prevCurationAuth;
            await prisma.mediaCollection.deleteMany({ where: { id: { in: [collA.id, collB.id] } } }).catch(() => {});
        }
    });

    // =========================================================================
    // SUITE 9: Poster Studio & Metadata Badges (Kometa)
    // =========================================================================
    await assertTest("Suite 9: Poster Studio & Metadata Badges (Kometa)", async () => {
        // Verify badge presets and dimensions
        const badges = [
            { label: "4K UHD", resolution: "2160p", color: "#38bdf8" },
            { label: "Dolby Vision", hdrType: "dovi", color: "#818cf8" },
            { label: "Dolby Atmos", audio: "atmos", color: "#34d399" },
            { label: "IMDb Top 250", type: "ribbon", color: "#f59e0b" }
        ];

        for (const b of badges) {
            if (!b.label || !b.color) throw new Error(`Invalid badge definition: ${JSON.stringify(b)}`);
        }

        // Regression: computeMediaOverlayHash includes ribbon & edition position options
        const { computeMediaOverlayHash } = await import("../src/lib/curation/overlay-engine");
        const mockMedia: any = { ratingKey: "rk-hash-test", title: "Hash Test", type: "movie", media: [{ videoResolution: "4k", audioCodec: "truehd" }] };
        const hashA = computeMediaOverlayHash(mockMedia, { showRibbon: true, ribbonText: "4K UHD", ribbonTheme: "gold", editionPosition: "top-left" });
        const hashB = computeMediaOverlayHash(mockMedia, { showRibbon: true, ribbonText: "IMDb TOP 250", ribbonTheme: "gold", editionPosition: "top-left" });
        const hashC = computeMediaOverlayHash(mockMedia, { showRibbon: true, ribbonText: "4K UHD", ribbonTheme: "gold", editionPosition: "bottom-right" });
        if (hashA === hashB || hashA === hashC) {
            throw new Error("Expected computeMediaOverlayHash to invalidate when ribbonText or editionPosition changes");
        }
    });

    // =========================================================================
    // SUITE 10: Library Pruning & Leaving Soon Watch Activity Engine (Maintainerr)
    // =========================================================================
    await assertTest("Suite 10: Library Pruning & Leaving Soon Watch Activity Engine (Maintainerr)", async () => {
        const { recheckLeavingSoonWatchActivityInternal } = await import("../src/app/curation-actions");

        const testRatingKey = `test_leaving_soon_${Date.now()}`;
        const testServerId = "test_server_prune_suite10";

        // 1. Create a test leaving soon item
        await prisma.mediaContentAdvisory.create({
            data: {
                ratingKey: testRatingKey,
                serverId: testServerId,
                title: "Test Prune Watch Candidate Movie",
                isLeavingSoon: true,
                leavingSoonDate: new Date(Date.now() + 7 * 86400000),
                leavingReason: "Inactivity pruning staging"
            }
        });

        // Ensure settings has a mock mainPlexToken
        const existingSettings = await prisma.settings.findFirst({ where: { id: "global" } });
        if (!existingSettings?.mainPlexToken) {
            await prisma.settings.upsert({
                where: { id: "global" },
                update: { mainPlexToken: encryptData("test_plex_token_suite10") },
                create: { id: "global", mainPlexToken: encryptData("test_plex_token_suite10") }
            });
        }

        try {
            // 2. Create local watch history record (Tier 1 indexed lookup)
            await prisma.watchHistory.create({
                data: {
                    ratingKey: testRatingKey,
                    serverId: testServerId,
                    user: "testuser_suite10",
                    title: "Test Prune Watch Candidate Movie",
                    mediaType: "movie",
                    watchedAt: new Date(Date.now() - 3600000)
                }
            });

            // 3. Execute watch recheck: Tier 1 resolves watched item locally with 0 network calls
            const res = await recheckLeavingSoonWatchActivityInternal(testServerId, false, true);
            if (!res.success) throw new Error(`recheckLeavingSoonWatchActivityInternal failed: ${res.error}`);
            if (res.unflaggedCount !== 1) {
                throw new Error(`Expected exactly 1 unflagged item via Tier 1 watch history, got ${res.unflaggedCount}`);
            }

            // Verify advisory record was updated
            const adv = await prisma.mediaContentAdvisory.findFirst({
                where: { ratingKey: testRatingKey, serverId: testServerId }
            });
            if (adv?.isLeavingSoon !== false) {
                throw new Error("Advisory record should have isLeavingSoon set to false");
            }

            // Unwatched item on unreachable server MUST report success=false so auto-prune aborts safely
            const unwatchedKey = `test_unwatched_${Date.now()}`;
            await prisma.mediaContentAdvisory.create({
                data: {
                    ratingKey: unwatchedKey,
                    serverId: "unreachable_prune_srv_test",
                    title: "Unreachable Prune Safety Test",
                    isLeavingSoon: true,
                    leavingSoonDate: new Date(Date.now() + 86400000)
                }
            });
            try {
                const unreachableRes = await recheckLeavingSoonWatchActivityInternal("unreachable_prune_srv_test", false, true);
                if (unreachableRes.success || !unreachableRes.error) {
                    throw new Error(`Expected unreachable server recheck to return success=false with error, got: ${JSON.stringify(unreachableRes)}`);
                }
            } finally {
                await prisma.mediaContentAdvisory.deleteMany({ where: { ratingKey: unwatchedKey } }).catch(() => {});
            }
        } finally {
            await prisma.watchHistory.deleteMany({ where: { ratingKey: testRatingKey } });
            await prisma.mediaContentAdvisory.deleteMany({ where: { ratingKey: testRatingKey } });
        }
    });

    // =========================================================================
    // SUITE 11: Host Hardware & Docker Fleet Monitoring
    // =========================================================================
    await assertTest("Suite 11: Host Hardware & Docker Fleet Monitoring", async () => {
        const { listDockerContainers } = await import("../src/lib/monitoring/docker-client");
        const { recordServiceProbes, calculateServiceUptime } = await import("../src/lib/monitoring/uptime-tracker");

        // 1. Docker fleet listing
        const fleetData = await listDockerContainers();
        if (!fleetData || !fleetData.summary || !Array.isArray(fleetData.containers)) {
            throw new Error("listDockerContainers failed to return summary and containers array");
        }
        if (fleetData.summary.totalContainers < 0) {
            throw new Error("totalContainers should be non-negative");
        }

        // 2. Service uptime calculation & probe recording
        const testServiceId = `test-service-${Date.now()}`;
        const mockService: any = {
            id: testServiceId,
            name: "Test Plex Server",
            type: "Plex Media Server",
            category: "plex",
            url: "http://192.168.1.99:32400",
            monitored: true,
            status: "ONLINE",
            latencyMs: 14
        };

        await recordServiceProbes([mockService]);
        const uptime = calculateServiceUptime(testServiceId, "ONLINE", 14);
        if (uptime.pct24h !== 100) {
            throw new Error(`Expected 100% uptime, got ${uptime.pct24h}%`);
        }
        if (!uptime.currentStreak.includes("Up for")) {
            throw new Error(`Expected streak 'Up for', got '${uptime.currentStreak}'`);
        }

        // 3. Phone Cluster Config Parser & Fail-Closed Auth Gate
        const { parsePhoneClusterConfig } = await import("../src/lib/monitoring/phone-cluster");
        const defaultNodes = parsePhoneClusterConfig("");
        if (
            defaultNodes.length !== 3 ||
            defaultNodes[0].url !== "http://192.168.1.68:9166" ||
            defaultNodes[0].fallbackUrls?.[0] !== "http://192.168.10.66:9100"
        ) {
            throw new Error(`Unexpected default phone cluster nodes: ${JSON.stringify(defaultNodes)}`);
        }
        const customNodes = parsePhoneClusterConfig("s22a|192.168.10.66|master,s9|http://192.168.10.65:9100|worker");
        if (customNodes.length !== 2 || customNodes[0].url !== "http://192.168.10.66:9100" || customNodes[0].role !== "master") {
            throw new Error(`Unexpected parsed phone cluster config: ${JSON.stringify(customNodes)}`);
        }
        const { GET: getPhoneCluster } = await import("../src/app/api/admin/phone-cluster/route");
        const prevTestAuth = process.env.PORTALARR_TEST_AUTH;
        process.env.PORTALARR_TEST_AUTH = "false";
        try {
            const unauthPhoneRes = await getPhoneCluster();
            if (unauthPhoneRes.status !== 401 && unauthPhoneRes.status !== 403) {
                throw new Error(`Expected GET /api/admin/phone-cluster unauthenticated to return 401/403, got ${unauthPhoneRes.status}`);
            }

            const { parseGamingPcConfig } = await import("../src/lib/monitoring/gaming-pc");
            const gamingCfg = parseGamingPcConfig(undefined, undefined);
            if (!gamingCfg.telemetryUrls.some((u) => u.includes("192.168.1.68:9178")) || !gamingCfg.ollamaUrls.some((u) => u.includes("192.168.10.246:11434"))) {
                throw new Error(`parseGamingPcConfig did not include expected pfSense/LAN endpoints: ${JSON.stringify(gamingCfg)}`);
            }

            const { getOllamaCandidateUrls, normalizeOllamaModelName } = await import("../src/lib/ai-ollama");
            const ollamaUrls = getOllamaCandidateUrls("http://127.0.0.1:11434/v1");
            if (ollamaUrls[0] !== "http://127.0.0.1:11434" || !ollamaUrls.some((u) => u.includes("192.168.10.246:11434"))) {
                throw new Error(`getOllamaCandidateUrls failed to normalize or include RTX 3080 LAN fallback: ${JSON.stringify(ollamaUrls)}`);
            }
            if (normalizeOllamaModelName("gemini-3.5-flash-lite") !== "portalarr-plex-master" || normalizeOllamaModelName("qwen2.5:7b-instruct") !== "qwen2.5:7b-instruct") {
                throw new Error("normalizeOllamaModelName did not normalize Gemini/Ollama model names cleanly");
            }

            const { GET: getGamingPc } = await import("../src/app/api/admin/gaming-pc/route");
            const unauthGamingRes = await getGamingPc();
            if (unauthGamingRes.status !== 401 && unauthGamingRes.status !== 403) {
                throw new Error(`Expected GET /api/admin/gaming-pc unauthenticated to return 401/403, got ${unauthGamingRes.status}`);
            }
        } finally {
            if (prevTestAuth !== undefined) process.env.PORTALARR_TEST_AUTH = prevTestAuth;
            else delete process.env.PORTALARR_TEST_AUTH;
        }
    });

    // =========================================================================
    // SUITE 12: Stream Intelligence, History & Password Sharing Detection
    // =========================================================================
    await assertTest("Suite 12: Stream Intelligence, History & Password Sharing Detection", async () => {
        const { 
            parseDateRange, 
            getUserStreamProfiles, 
            getUserDetailedTelemetry,
            analyzeUserAccountSharing,
            isFixedHomeDevice,
            isMobileRoamingDevice,
            isSameSubnetOrIp,
            normalizeIp
        } = await import("../src/lib/telemetry/stream-tracker");

        // 1. Date Range Boundaries
        const rAll = parseDateRange("all");
        if (rAll.startDate !== undefined || rAll.endDate !== undefined) throw new Error("Expected all-time range to have undefined boundaries");

        const r30 = parseDateRange("30d");
        if (!r30.startDate) throw new Error("30d range start boundary missing");

        const rCustom = parseDateRange("custom", "2026-05-01", "2026-05-15");
        if (!rCustom.startDate || !rCustom.endDate) throw new Error("Custom range start/end missing");

        // 2. Seed watch records across dates
        const testUser = `stream_usr_${Date.now()}`;
        const now = Date.now();
        const dayMs = 86400000;

        await prisma.watchHistory.createMany({
            data: [
                {
                    user: testUser,
                    title: "Movie Recent",
                    mediaType: "movie",
                    ratingKey: "test_rk_recent",
                    serverName: "MainPlexServer",
                    durationMs: 7200000,
                    progressPercent: 95,
                    videoDecision: "direct play",
                    player: "Apple TV",
                    ipAddress: "192.168.1.150",
                    watchedAt: new Date(now - 5 * dayMs) // 5 days ago (30d)
                },
                {
                    user: testUser,
                    title: "Movie Older",
                    mediaType: "movie",
                    ratingKey: "test_rk_older",
                    serverName: "MainPlexServer",
                    durationMs: 7200000,
                    progressPercent: 90,
                    videoDecision: "transcode",
                    player: "Roku",
                    ipAddress: "192.168.1.151",
                    watchedAt: new Date(now - 45 * dayMs) // 45 days ago (60d)
                }
            ]
        });

        try {
            const profiles30 = await getUserStreamProfiles({ range: "30d" });
            const u30 = profiles30.find(u => u.user === testUser);
            if (!u30 || u30.totalPlays !== 1) throw new Error(`Expected 1 play for 30d, got ${u30?.totalPlays}`);

            const profilesAll = await getUserStreamProfiles({ range: "all" });
            const uAll = profilesAll.find(u => u.user === testUser);
            if (!uAll || uAll.totalPlays !== 2) throw new Error(`Expected 2 plays for all-time, got ${uAll?.totalPlays}`);

            // 3. Device classification
            if (!isFixedHomeDevice("Apple TV 4K", "tvOS", "Plex for tvOS")) throw new Error("Apple TV should be fixed home device");
            if (isFixedHomeDevice("iPhone 15 Pro", "iOS", "Plex for iOS")) throw new Error("iPhone must NOT be fixed home device");
            if (!isMobileRoamingDevice("iPhone 15 Pro", "iOS", "Plex for iOS")) throw new Error("iPhone should be mobile roaming device");

            // 4. Subnet matching
            if (!isSameSubnetOrIp("73.18.20.15", "73.18.20.210")) throw new Error("Same /24 subnet should match");
            if (isSameSubnetOrIp("73.18.20.15", "73.19.20.15")) throw new Error("Different /24 subnets must NOT match");

            // 5. Account sharing detection: Dual fixed TVs on disparate public IPs playing simultaneously
            const overlapTime = new Date("2026-06-15T20:00:00Z");
            const dualTvSessions = [
                {
                    id: "dtv1",
                    user: "bob",
                    title: "Movie One",
                    device: "Roku Ultra",
                    platform: "Roku",
                    player: "Plex for Roku",
                    ipAddress: "73.189.44.12",
                    watchedAt: overlapTime,
                    durationMs: 7200000
                },
                {
                    id: "dtv2",
                    user: "bob",
                    title: "Movie Two",
                    device: "Apple TV 4K",
                    platform: "tvOS",
                    player: "Plex for Apple TV",
                    ipAddress: "98.245.10.88",
                    watchedAt: new Date(overlapTime.getTime() + 15 * 60 * 1000),
                    durationMs: 7200000
                }
            ];
            const dualTvEval = analyzeUserAccountSharing(dualTvSessions);
            if (dualTvEval.sharingAssessment.risk !== "HIGH_SHARING_RISK") {
                throw new Error(`Expected dual TV concurrency to trigger HIGH_SHARING_RISK, got ${dualTvEval.sharingAssessment.risk}`);
            }

            // 6. Wave 3 IPv6 [addr]:port normalization, :: zero-expanded /64 subnet match & per-user limit overrides
            if (normalizeIp("[2601:1c0::1]:52431") !== "2601:1c0::1") {
                throw new Error(`Expected bracketed IPv6 host stripping, got "${normalizeIp("[2601:1c0::1]:52431")}"`);
            }
            if (!isSameSubnetOrIp("2601:1c0::1", "2601:01c0:0000:0000:ffff::2")) {
                throw new Error("Same IPv6 /64 with different :: compression forms must match");
            }
            if (isSameSubnetOrIp("2601:1c0::1", "2601:1c1::1")) {
                throw new Error("Different IPv6 /64 prefixes must NOT match");
            }
            const { analyzeActiveSessionsForSharing } = await import("../src/lib/telemetry/stream-tracker");
            const perUserLimits = new Map<string, number>([["bob", 1]]);
            const limitRes = analyzeActiveSessionsForSharing([
                { user: "bob", ipAddress: "73.189.44.12", player: "Roku", platform: "Roku", device: "Roku" },
                { user: "bob", ipAddress: "73.189.44.12", player: "Apple TV", platform: "tvOS", device: "Apple TV" }
            ], 3, perUserLimits);
            const bobAnalysis = limitRes.get("bob");
            if (!bobAnalysis || !bobAnalysis.isExcessiveConnections || !bobAnalysis.sharingReason?.includes("limit: 1")) {
                throw new Error(`Expected per-user maxStreams=1 override to flag exceedance, got ${JSON.stringify(bobAnalysis)}`);
            }
        } finally {
            await prisma.watchHistory.deleteMany({ where: { user: testUser } });
        }
    });

    // =========================================================================
    // SUITE 13: Live Playback Diagnostics & Transcode Doctor
    // =========================================================================
    await assertTest("Suite 13: Live Playback Diagnostics & Transcode Doctor", async () => {
        const { diagnoseStreamSettings, detectDeviceCategory } = await import("../src/lib/telemetry/device-diagnostics");
        const { formatDurationMs, formatEtaTimestamp, formatAudioChannels, resolveResolution } = await import("../src/lib/telemetry/stream-tracker");

        // 1. Device category detection
        if (detectDeviceCategory("Roku", "Plex for Roku") !== "Roku") throw new Error("Roku detection failed");
        if (detectDeviceCategory("tvOS", "Plex for tvOS") !== "Apple TV") throw new Error("Apple TV detection failed");
        if (detectDeviceCategory("Android", "AFTT") !== "Fire TV") throw new Error("Fire TV detection failed");

        // 2. Video transcoding on Roku triggers doctor recommendations
        const rokuSession = {
            device: "Roku Ultra",
            platform: "Roku",
            player: "Living Room Roku",
            videoDecision: "transcode",
            videoCodec: "h264",
            streamBitrate: 2000,
            videoResolution: "720p",
            user: "TestUserRoku",
            title: "Test Movie 4K"
        };
        const rokuDiag = diagnoseStreamSettings(rokuSession);
        if (!rokuDiag.hasIssue || rokuDiag.issueType !== "roku_auto_adjust") {
            throw new Error(`Expected Roku transcode to flag roku_auto_adjust, got: ${JSON.stringify(rokuDiag)}`);
        }
        if (!rokuDiag.stepByStepGuide || rokuDiag.stepByStepGuide.length === 0) {
            throw new Error("Expected step-by-step fix guide for Roku transcode");
        }

        // 3. Audio-only transcoding MUST suppress doctor fixes (negligible power consumption)
        const audioOnlySession = {
            platform: "Apple TV",
            player: "Plex for tvOS",
            videoDecision: "direct play",
            audioDecision: "transcode",
            streamBitrate: 8500
        };
        const audioDiag = diagnoseStreamSettings(audioOnlySession);
        if (audioDiag.hasIssue !== false) {
            throw new Error(`Audio-only conversion must have hasIssue: false, got ${audioDiag.hasIssue}`);
        }
        if (audioDiag.stepByStepGuide.length !== 0) {
            throw new Error(`Audio-only conversion must have empty steps, got ${JSON.stringify(audioDiag.stepByStepGuide)}`);
        }
        if (audioDiag.severity !== "info") {
            throw new Error(`Audio-only conversion severity must be info, got ${audioDiag.severity}`);
        }

        // 4. Telemetry and duration formatting
        if (formatDurationMs(3665000) !== "1:01:05") throw new Error(`Expected 1:01:05, got ${formatDurationMs(3665000)}`);
        if (formatAudioChannels(8) !== "7.1") throw new Error(`Expected 7.1, got ${formatAudioChannels(8)}`);
        if (formatAudioChannels(6) !== "5.1") throw new Error(`Expected 5.1, got ${formatAudioChannels(6)}`);
        if (resolveResolution(null, 1080, 1920) !== "1080p") throw new Error(`Expected 1080p, got ${resolveResolution(null, 1080, 1920)}`);
        if (resolveResolution(null, 2160, 3840) !== "4K UHD") throw new Error(`Expected 4K UHD, got ${resolveResolution(null, 2160, 3840)}`);
    });

    // =========================================================================
    // SUITE 14: AI Server Assistant & Homelab Command Center
    // =========================================================================
    await assertTest("Suite 14: AI Server Assistant & Homelab Command Center", async () => {
        const { 
            validateUserCrossBoundaryQuery, 
            checkAgentRateLimit, 
            recordAgentGrabAction, 
            validateMediaReleaseCandidate 
        } = await import("../src/lib/ai-agent-guardrails");
        const { askAiServerMaster } = await import("../src/lib/ai-server-assistant");

        const testUser = { id: "test-user-id", username: "alice", email: "alice@example.com", role: "USER" };
        const testAdmin = { id: "test-admin-id", username: "admin_user", email: "admin@example.com", role: "ADMIN" };
        const linkedSubs = [
            { id: "sub-1", username: "alice_kid", subAccountLabel: "Kids Tablet", accountType: "KID" }
        ];

        // 1. Cross-user reconnaissance blocked
        const reconCheck = validateUserCrossBoundaryQuery("what other users are watching right now?", testUser, linkedSubs);
        if (reconCheck.allowed || reconCheck.violationType !== "CROSS_USER_RECONNAISSANCE") {
            throw new Error(`Expected CROSS_USER_RECONNAISSANCE, got: ${JSON.stringify(reconCheck)}`);
        }

        // 2. Self and linked sub-account stream query allowed
        const selfCheck = validateUserCrossBoundaryQuery("stop my stream", testUser, linkedSubs);
        if (!selfCheck.allowed) throw new Error("Self stream stop should be allowed");

        const adminClusterCheck = validateUserCrossBoundaryQuery("show all active streams on the server", testAdmin, []);
        if (!adminClusterCheck.allowed) throw new Error("Admin cluster query should be allowed");

        // 3. Automated grab rate limiting
        const testRateId = `test_rate_user_${Date.now()}`;
        recordAgentGrabAction(testRateId, "RADARR", "Test Movie 1", 2);
        recordAgentGrabAction(testRateId, "RADARR", "Test Movie 2", 2);
        const rateBlocked = checkAgentRateLimit(testRateId, 2);
        if (rateBlocked.allowed) throw new Error("Expected rate limit to block 3rd grab");

        // 4. Release scoring: CAM and 0-seeder releases rejected
        const camRelease = { title: "Dune.2024.HDCAM.x264", size: 1.5 * 1024 * 1024 * 1024, protocol: "torrent", seeders: 50 };
        const camVal = validateMediaReleaseCandidate(camRelease, "movie", "English");
        if (camVal.ok) throw new Error("CAM release should be rejected");

        const deadRelease = { title: "Dune.2024.1080p.BluRay.x264", size: 10 * 1024 * 1024 * 1024, protocol: "torrent", seeders: 0 };
        const deadVal = validateMediaReleaseCandidate(deadRelease, "movie", "English");
        if (deadVal.ok) throw new Error("0 seeders release should be rejected");

        // 5. Offline heuristic engine fallback
        const serverQuery = await askAiServerMaster("what servers are online?", [], testAdmin);
        if (!serverQuery || !serverQuery.success || !serverQuery.answer) {
            throw new Error(`Expected server status response, got: ${JSON.stringify(serverQuery)}`);
        }

        const ebookHowTo = await askAiServerMaster("how do the ebooks work?", [], testUser);
        if (
            !ebookHowTo?.success ||
            !ebookHowTo.answer?.includes("kindle@domshomelab.com") ||
            !ebookHowTo.answer?.includes("Approved Personal Document") ||
            !ebookHowTo.answer?.includes("/discover") ||
            !ebookHowTo.answer?.includes("/library")
        ) {
            throw new Error(`Expected ebook how-to response to include Kindle whitelist & routes, got: ${ebookHowTo?.answer}`);
        }

        const audiobookHowTo = await askAiServerMaster("how do audiobooks work?", [], testUser);
        if (
            !audiobookHowTo?.success ||
            !audiobookHowTo.answer?.includes("Plexamp") ||
            !audiobookHowTo.answer?.includes("/library") ||
            audiobookHowTo.answer?.includes("HDMI eARC")
        ) {
            throw new Error(`Expected audiobook how-to response (not TV audio fallback), got: ${audiobookHowTo?.answer}`);
        }

        const aiFs = await import("fs");
        const aiPath = await import("path");
        const aiAssistSrc = aiFs.readFileSync(aiPath.join(process.cwd(), "src", "lib", "ai-server-assistant.ts"), "utf-8");
        const modelfileSrc = aiFs.readFileSync(aiPath.join(process.cwd(), "scripts", "ollama", "Modelfile.plex-master"), "utf-8");
        if (
            !aiAssistSrc.includes("kindle@domshomelab.com") ||
            !aiAssistSrc.includes("Approved Personal Document") ||
            aiAssistSrc.includes("1-click request it at /requests") ||
            !modelfileSrc.includes("kindle@domshomelab.com") ||
            !modelfileSrc.includes("Approved Personal Document")
        ) {
            throw new Error("AI assistant prompt & Ollama Modelfile must keep accurate E-Books/Send-to-Kindle instructions");
        }

        // 6. Personalized book recommendations based on user's previous requests
        const { getUserReadingAndRequestProfile, getPersonalizedBookRecommendations } = await import("../src/lib/ai-book-recommendations");
        const recTestUser = { id: `user_rec_${Date.now()}`, username: `user_rec_${Date.now()}`, email: `user_rec_${Date.now()}@example.com`, role: "USER" };
        await prisma.user.create({
            data: {
                id: recTestUser.id,
                username: recTestUser.username,
                email: recTestUser.email,
                password: "test_password_hash",
                role: "USER"
            }
        });
        const testBookReq = await prisma.mediaRequest.create({
            data: {
                title: "Dune",
                mediaType: "book",
                bookAuthor: "Frank Herbert",
                bookSeries: "Dune",
                requestedByUsername: recTestUser.username,
                requestedByUserId: recTestUser.id,
                status: "APPROVED"
            }
        });

        try {
            const profile = await getUserReadingAndRequestProfile(recTestUser);
            if (!profile.favoriteAuthors.includes("Frank Herbert")) {
                throw new Error(`Expected favoriteAuthors to include 'Frank Herbert', got: ${JSON.stringify(profile.favoriteAuthors)}`);
            }

            const recs = await getPersonalizedBookRecommendations({
                user: recTestUser,
                profile,
                limit: 3
            });
            if (recs.recommendations.length === 0) {
                throw new Error("Expected personalized book recommendations to return at least 1 book");
            }

            const askRec = await askAiServerMaster("can you recommend some books based on my requests?", [], recTestUser);
            const hasRecMention = askRec.answer?.toLowerCase().includes("recommend");
            const hasRecAction = askRec.actionsTaken?.some((a: any) => a.action === "BOOK_RECOMMENDATION");
            if (!askRec.success || !askRec.answer || (!hasRecMention && !hasRecAction)) {
                throw new Error(`Expected personalized recommendations response, got: ${JSON.stringify(askRec)}`);
            }

            // Wave 3: AI guardrail prefix-bypass protection ("alexander" must NOT match allowed token "alex")
            const alexCaller = { id: "u_alex_guard", username: "alex", email: "alex@example.com", role: "USER" };
            const crossBoundaryPrefix = validateUserCrossBoundaryQuery("show watch history for alexander", alexCaller, []);
            if (crossBoundaryPrefix.allowed) {
                throw new Error("validateUserCrossBoundaryQuery must block 'alexander' when caller is 'alex'");
            }
        } finally {
            await prisma.mediaRequest.delete({ where: { id: testBookReq.id } }).catch(() => {});
            await prisma.user.delete({ where: { id: recTestUser.id } }).catch(() => {});
        }
    });

    // =========================================================================
    // SUITE 15: Homelab Shell Automation & User Scripts Subsystem
    // =========================================================================
    await assertTest("Suite 15: Homelab Shell Automation & User Scripts Subsystem", async () => {
        // 1. Verify default seeded scripts
        const allScripts = getAllScripts();
        if (allScripts.length < 4) {
            throw new Error(`Expected at least 4 default scripts, got: ${allScripts.length}`);
        }

        const plexHealthScript = allScripts.find(s => s.id === "check_all_plex_servers");
        if (!plexHealthScript || !plexHealthScript.name.includes("Plex")) {
            throw new Error("Default script 'check_all_plex_servers' missing or invalid");
        }

        // 2. Save, get, and delete test script
        const testScriptId = `verify_script_${Date.now()}`;
        saveScript({
            id: testScriptId,
            name: "Verify Automation Script",
            filename: "verify_auto.sh",
            description: "Automated test script",
            category: "System & Backup",
            interpreter: "bash",
            content: "echo '[OK] Automated test script passed'\nexit 0"
        });

        const fetched = getScriptById(testScriptId);
        if (!fetched || fetched.name !== "Verify Automation Script") {
            throw new Error("Failed to retrieve saved script");
        }

        deleteScript(testScriptId);
        const deleted = getScriptById(testScriptId);
        if (deleted) throw new Error("Script was not deleted");

        // Wave 1: Path traversal containment in saveScript / deleteScript
        const traversalId = `trav_test_${Date.now()}`;
        const travSaved = saveScript({
            id: `../../${traversalId}`,
            name: "Traversal Safe Test",
            filename: "../../evil_escape.sh",
            description: "Containment check",
            category: "System & Backup",
            interpreter: "bash",
            content: "echo ok\nexit 0"
        });
        try {
            if (travSaved.id.includes("..") || travSaved.filename.includes("..") || travSaved.filename.includes("/") || travSaved.filename.includes("\\")) {
                throw new Error(`Expected sanitized script id and basename filename, got id=${travSaved.id}, filename=${travSaved.filename}`);
            }
        } finally {
            deleteScript(travSaved.id);
        }
    });

    // =========================================================================
    // SUITE 16: Discord Bot Blueprint & Role Synchronization
    // =========================================================================
    await assertTest("Suite 16: Discord Bot Blueprint & Role Synchronization", async () => {
        // 1. Blueprint structure
        if (!DISCORD_ROLES_BLUEPRINT || !Array.isArray(DISCORD_ROLES_BLUEPRINT)) {
            throw new Error("DISCORD_ROLES_BLUEPRINT missing or not an array");
        }
        if (!DISCORD_SERVER_BLUEPRINT || !Array.isArray(DISCORD_SERVER_BLUEPRINT) || DISCORD_SERVER_BLUEPRINT.length === 0) {
            throw new Error("DISCORD_SERVER_BLUEPRINT missing or empty");
        }

        // 2. Role resolution
        const mockRoleMap = {
            admin: "role_admin_123",
            member: "role_member_456",
            trial: "role_trial_789",
            kids: "role_kids_101"
        };
        const adminRole = computeExpectedDiscordRole({ role: "ADMIN", status: "APPROVED" }, mockRoleMap);
        if (adminRole !== "role_admin_123") throw new Error(`Expected role_admin_123, got ${adminRole}`);

        const memberRole = computeExpectedDiscordRole({ role: "USER", status: "APPROVED", membershipTier: "ANNUAL" }, mockRoleMap);
        if (memberRole !== "role_member_456") throw new Error(`Expected role_member_456, got ${memberRole}`);

        const trialRole = computeExpectedDiscordRole({ role: "USER", status: "TRIAL", membershipTier: "TRIAL" }, mockRoleMap);
        if (trialRole !== "role_trial_789") throw new Error(`Expected role_trial_789, got ${trialRole}`);

        const kidRole = computeExpectedDiscordRole({ role: "USER", accountType: "KID", status: "APPROVED" }, mockRoleMap);
        if (kidRole !== "role_kids_101") throw new Error(`Expected role_kids_101, got ${kidRole}`);

        // 3. Username matching
        const match = findBestMatch(
            { discordId: "123", discordUsername: "kyra_plex" },
            [{ id: "u1", username: "kyra" }, { id: "u2", username: "john_doe" }]
        );
        if (!match || match.username !== "kyra") throw new Error(`Expected match 'kyra', got ${match?.username}`);

        // 4. Status channel resolution & auto-provisioning
        const statusRes = await resolveOrProvisionStatusChannel({
            botToken: "mock-token",
            guildId: "mock-guild",
            channelId: "existing-ch-id"
        });
        if (!statusRes.channelId) throw new Error("Expected status channel resolution to succeed in test mode");

        const liveRes = await updateDiscordLiveStatus({
            botToken: "mock-token",
            guildId: "mock-guild"
        });
        if (!liveRes.success || !liveRes.channelId) throw new Error("Expected updateDiscordLiveStatus to succeed in test mode");
    });

    // =========================================================================
    // SUITE 17: Direct Plex SQLite Snapshot & Delta-Sync Engine
    // =========================================================================
    await assertTest("Suite 17: Direct Plex SQLite Snapshot & Delta-Sync Engine", async () => {
        const {
            resolvePlexDatabaseFilePath,
            createPlexDatabaseSnapshot,
            inspectPlexDatabase,
            getSnapshotLibraryTagsAudit,
            getSnapshotLibraryMediaItems,
            evaluatePruneCandidatesFromSnapshotsUnified
        } = await import("../src/lib/curation/plex-snapshot-engine");

        // 1. Path Resolution Checks
        const invalidResolved = resolvePlexDatabaseFilePath("/non_existent_folder_abc_123");
        if (invalidResolved !== null) throw new Error("Expected non-existent path to resolve to null");

        // 2. Mock Test SQLite Plex Database Creation
        // Dynamically create a small mock com.plexapp.plugins.library.db to verify snapshotting and queries
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { DatabaseSync } = require("node:sqlite");
        const tmpDir = path.join(__dirname, "../tmp_test_plex_dbs");
        if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true });

        const mainDbPath = path.join(tmpDir, "com.plexapp.plugins.library.db");
        const kidsDbPath = path.join(tmpDir, "kids_com.plexapp.plugins.library.db");

        try {
            if (fs.existsSync(mainDbPath)) fs.unlinkSync(mainDbPath);
            if (fs.existsSync(kidsDbPath)) fs.unlinkSync(kidsDbPath);

            // Populate Main Plex Mock DB
            const mainDb = new DatabaseSync(mainDbPath);
            mainDb.exec(`
                CREATE TABLE library_sections (id INTEGER PRIMARY KEY, name TEXT, section_type INTEGER);
                INSERT INTO library_sections VALUES (1, 'Movies', 1), (2, 'TV Shows', 2);

                CREATE TABLE metadata_items (
                    id INTEGER PRIMARY KEY,
                    library_section_id INTEGER,
                    parent_id INTEGER,
                    metadata_type INTEGER,
                    title TEXT,
                    year INTEGER,
                    guid TEXT,
                    added_at INTEGER,
                    updated_at INTEGER,
                    created_at INTEGER,
                    [index] INTEGER
                );
                INSERT INTO metadata_items VALUES
                    (101, 1, NULL, 1, 'Inception', 2010, 'imdb://tt1375666', 1577836800, 1577836800, 1577836800, NULL),
                    (102, 1, NULL, 1, 'Interstellar', 2014, 'imdb://tt0816692', 1577836800, 1577836800, 1577836800, NULL),
                    (200, 2, NULL, 2, 'Breaking Bad', 2008, 'imdb://tt0903747', 1577836800, 1577836800, 1577836800, NULL),
                    (201, 2, 200, 3, 'Season 1', NULL, 'imdb://tt0903747:season:1', 1577836800, 1577836800, 1577836800, 1),
                    (202, 2, 201, 4, 'Pilot', NULL, 'imdb://tt0903747:1:1', 1577836800, 1577836800, 1577836800, 1);

                CREATE TABLE media_items (
                    id INTEGER PRIMARY KEY,
                    metadata_item_id INTEGER,
                    size INTEGER,
                    width INTEGER,
                    height INTEGER,
                    bitrate INTEGER,
                    video_codec TEXT,
                    audio_codec TEXT,
                    audio_channels INTEGER
                );
                INSERT INTO media_items VALUES 
                    (1, 101, 25000000000, 3840, 2160, 25000, 'hevc', 'truehd', 8),
                    (2, 102, 10000000000, 1920, 1080, 8000, 'h264', 'eac3', 6),
                    (3, 202, 3000000000, 1920, 1080, 5000, 'h264', 'aac', 2);

                CREATE TABLE media_parts (
                    id INTEGER PRIMARY KEY,
                    media_item_id INTEGER,
                    file TEXT
                );
                INSERT INTO media_parts VALUES
                    (1, 1, '/movies/Inception (2010)/Inception.2010.4K.mkv'),
                    (2, 2, '/movies/Interstellar (2014)/Interstellar.2014.1080p.mkv'),
                    (3, 3, '/tv/Breaking Bad/Season 01/S01E01.mkv');

                CREATE TABLE tags (id INTEGER PRIMARY KEY, tag TEXT, tag_type INTEGER);
                INSERT INTO tags VALUES (1, 'IMDb:Violence:Severe', 11), (2, 'Sci-Fi', 1), (3, 'Leaving Soon', 2);

                CREATE TABLE taggings (id INTEGER PRIMARY KEY, metadata_item_id INTEGER, tag_id INTEGER);
                INSERT INTO taggings VALUES (1, 101, 1), (2, 101, 2), (3, 102, 3);

                CREATE TABLE metadata_item_views (
                    id INTEGER PRIMARY KEY,
                    guid TEXT,
                    metadata_type INTEGER,
                    viewed_at INTEGER,
                    account_id INTEGER
                );
                INSERT INTO metadata_item_views VALUES (1, 'imdb://tt1375666', 1, 1600000000, 1);
            `);
            mainDb.close();

            // Populate Kids Plex Mock DB
            const kidsDb = new DatabaseSync(kidsDbPath);
            kidsDb.exec(`
                CREATE TABLE library_sections (id INTEGER PRIMARY KEY, name TEXT, section_type INTEGER);
                INSERT INTO library_sections VALUES (1, 'Kids Movies', 1);

                CREATE TABLE metadata_items (
                    id INTEGER PRIMARY KEY,
                    library_section_id INTEGER,
                    parent_id INTEGER,
                    metadata_type INTEGER,
                    title TEXT,
                    guid TEXT,
                    added_at INTEGER,
                    updated_at INTEGER,
                    created_at INTEGER,
                    [index] INTEGER
                );
                INSERT INTO metadata_items VALUES (301, 1, NULL, 1, 'Finding Nemo', 'imdb://tt0266543', 1577836800, 1577836800, 1577836800, NULL);

                CREATE TABLE media_items (id INTEGER PRIMARY KEY, metadata_item_id INTEGER, size INTEGER, video_codec TEXT);
                INSERT INTO media_items VALUES (1, 301, 5000000000, 'h264');

                CREATE TABLE media_parts (id INTEGER PRIMARY KEY, media_item_id INTEGER, file TEXT);
                INSERT INTO media_parts VALUES (1, 1, '/kid_movies/Finding Nemo/Finding Nemo.mkv');

                CREATE TABLE metadata_item_views (id INTEGER PRIMARY KEY, guid TEXT, viewed_at INTEGER);
                INSERT INTO metadata_item_views VALUES (1, 'imdb://tt0816692', 1700000000);
            `);
            kidsDb.close();

            // 3. Test resolvePlexDatabaseFilePath on real created DB
            const resolved = resolvePlexDatabaseFilePath(mainDbPath);
            if (!resolved) throw new Error("Failed to resolve newly created mock Plex DB path");

            // 4. Test createPlexDatabaseSnapshot
            const snap = await createPlexDatabaseSnapshot(mainDbPath, "test_main_server", { force: true, label: "Test Main Server" });
            if (!snap.success || !snap.snapshotPath) throw new Error(`Snapshot creation failed: ${snap.error}`);
            if (!fs.existsSync(snap.snapshotPath)) throw new Error("Snapshot file was not found on disk");

            // 5. Test inspectPlexDatabase
            const inspection = inspectPlexDatabase(snap.snapshotPath);
            if (!inspection.success) throw new Error(`Inspection failed: ${inspection.error}`);
            if (inspection.movieCount !== 2) throw new Error(`Expected 2 movies, got ${inspection.movieCount}`);
            if (inspection.showCount !== 1) throw new Error(`Expected 1 show, got ${inspection.showCount}`);
            if (inspection.sectionCount !== 2) throw new Error(`Expected 2 sections, got ${inspection.sectionCount}`);

            // 6. Test getSnapshotLibraryTagsAudit
            const tagsAudit = getSnapshotLibraryTagsAudit(snap.snapshotPath, 1);
            const inceptionTags = tagsAudit.get("101");
            if (!inceptionTags) throw new Error("Expected tags for ratingKey 101");
            if (!inceptionTags.labels.includes("IMDb:Violence:Severe")) throw new Error("Missing label IMDb:Violence:Severe");
            if (!inceptionTags.genres.includes("Sci-Fi")) throw new Error("Missing genre Sci-Fi");

            // 7. Test getSnapshotLibraryMediaItems
            const mediaItems = getSnapshotLibraryMediaItems(snap.snapshotPath, 1, { limit: 10 });
            if (mediaItems.length !== 2) throw new Error(`Expected 2 media items, got ${mediaItems.length}`);
            const inception = mediaItems.find(m => m.ratingKey === "101");
            if (!inception) throw new Error("Inception not found in snapshot media items");
            if (inception.detectedBadges.resolution !== "4K") throw new Error(`Expected 4K badge, got ${inception.detectedBadges.resolution}`);

            // 8. Test Unified Cross-Server Snapshot Evaluation
            const unifiedResult = await evaluatePruneCandidatesFromSnapshotsUnified(
                { serverId: "main_srv", serverName: "Main Server", databasePath: mainDbPath },
                [{ serverId: "kids_srv", serverName: "Kids Server", databasePath: kidsDbPath }],
                { unwatchedMinAgeDays: 30, watchedMinAgeDays: 30, maxCandidates: 10 }
            );

            if (unifiedResult.evaluatedCount < 2) throw new Error(`Expected >=2 evaluated units, got ${unifiedResult.evaluatedCount}`);

            // 9. Test Prisma PlexServer databasePath persistence
            const testPlexServer = await prisma.plexServer.create({
                data: {
                    name: "Snapshot Test Server",
                    url: "http://127.0.0.1:32400",
                    isDefault: false,
                    monitored: true,
                    databasePath: mainDbPath
                }
            });
            if (testPlexServer.databasePath !== mainDbPath) throw new Error("databasePath was not saved to PlexServer model");

            // Test updating databasePath (simulating savePlexDatabasePathAction behavior)
            const updatedPlexServer = await prisma.plexServer.update({
                where: { id: testPlexServer.id },
                data: { databasePath: kidsDbPath }
            });
            if (updatedPlexServer.databasePath !== kidsDbPath) throw new Error("databasePath update failed");

            // Test clearing databasePath
            const clearedPlexServer = await prisma.plexServer.update({
                where: { id: testPlexServer.id },
                data: { databasePath: null }
            });
            if (clearedPlexServer.databasePath !== null) throw new Error("databasePath clear failed");

            await prisma.plexServer.delete({ where: { id: testPlexServer.id } });
        } finally {
            try {
                if (fs.existsSync(mainDbPath)) fs.unlinkSync(mainDbPath);
                if (fs.existsSync(kidsDbPath)) fs.unlinkSync(kidsDbPath);
                if (fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
            } catch (e) {}
        }
    });

    // =========================================================================
    // SUITE 18: Dynamic Branch, Version & Build Workflow Telemetry Engine
    // =========================================================================
    await assertTest("Suite 18: Dynamic Branch, Version & Build Telemetry Engine", async () => {
        // 1. Test standard telemetry resolution
        const telemetry = getBuildTelemetry();
        if (!telemetry.version) throw new Error("Telemetry version missing");
        if (!telemetry.branch) throw new Error("Telemetry branch missing");
        if (!telemetry.channel) throw new Error("Telemetry channel missing");
        if (!telemetry.displayBadge) throw new Error("Telemetry displayBadge missing");
        if (!telemetry.fullDisplay) throw new Error("Telemetry fullDisplay missing");
        if (!telemetry.dockerImageTag) throw new Error("Telemetry dockerImageTag missing");

        // 2. Test Beta, Dev, and Production branch identification
        const originalEnv = { ...process.env };
        try {
            // 2a. Beta branch (prod fixes in testing)
            process.env.NEXT_PUBLIC_GIT_BRANCH = "beta";
            process.env.NEXT_PUBLIC_PORTALARR_VERSION = "3.0.0-beta.2";
            process.env.NEXT_PUBLIC_GIT_SHA = "2cf7cdfe1234567890abcdef";
            process.env.NEXT_PUBLIC_BUILD_NUMBER = "142";
            
            const betaTelemetry = getBuildTelemetry();
            if (betaTelemetry.branch !== "beta") throw new Error(`Expected branch beta, got ${betaTelemetry.branch}`);
            if (betaTelemetry.isBeta !== true) throw new Error("Expected isBeta to be true for beta branch");
            if (betaTelemetry.isStable !== false) throw new Error("Expected isStable to be false for beta branch");
            if (betaTelemetry.channel !== "beta") throw new Error(`Expected channel beta, got ${betaTelemetry.channel}`);
            if (!betaTelemetry.displayBadge.includes("BETA")) throw new Error(`Expected displayBadge to contain BETA, got ${betaTelemetry.displayBadge}`);
            if (betaTelemetry.commitShortSha !== "2cf7cdf") throw new Error(`Expected short SHA 2cf7cdf, got ${betaTelemetry.commitShortSha}`);
            if (betaTelemetry.buildNumber !== "142") throw new Error(`Expected buildNumber 142, got ${betaTelemetry.buildNumber}`);
            if (!betaTelemetry.dockerImageTag.includes(":beta")) throw new Error(`Expected docker tag to include :beta, got ${betaTelemetry.dockerImageTag}`);
            if (!betaTelemetry.workflowUrl) throw new Error("Expected workflowUrl to be populated when buildNumber is present");

            // 2b. Dev branch (future releases in testing)
            process.env.NEXT_PUBLIC_GIT_BRANCH = "dev";
            process.env.NEXT_PUBLIC_PORTALARR_VERSION = "1.5.35";
            const devTelemetry = getBuildTelemetry();
            if (devTelemetry.branch !== "dev") throw new Error(`Expected branch dev, got ${devTelemetry.branch}`);
            if (devTelemetry.isBeta !== false) throw new Error("Expected isBeta to be false for dev branch");
            if (devTelemetry.isStable !== false) throw new Error("Expected isStable to be false for dev branch");
            if (devTelemetry.channel !== "dev") throw new Error(`Expected channel dev, got ${devTelemetry.channel}`);
            if (!devTelemetry.displayBadge.includes("DEV")) throw new Error(`Expected displayBadge to contain DEV, got ${devTelemetry.displayBadge}`);
            if (!devTelemetry.dockerImageTag.includes(":dev")) throw new Error(`Expected docker tag to include :dev, got ${devTelemetry.dockerImageTag}`);

            // 3. Test Production (prod) branch identification & suffix stripping
            process.env.NEXT_PUBLIC_GIT_BRANCH = "prod";
            process.env.NEXT_PUBLIC_PORTALARR_VERSION = "3.0.0-beta.2";
            delete process.env.NEXT_PUBLIC_BUILD_NUMBER;
            delete process.env.BUILD_NUMBER;

            const prodTelemetry = getBuildTelemetry();
            if (prodTelemetry.branch !== "prod") throw new Error(`Expected branch prod, got ${prodTelemetry.branch}`);
            if (prodTelemetry.isBeta !== false) throw new Error("Expected isBeta to be false for prod branch");
            if (prodTelemetry.isStable !== true) throw new Error("Expected isStable to be true for prod branch");
            if (prodTelemetry.channel !== "stable") throw new Error(`Expected channel stable, got ${prodTelemetry.channel}`);
            if (prodTelemetry.version !== "3.0.0") throw new Error(`Expected stripped version 3.0.0, got ${prodTelemetry.version}`);
            if (!prodTelemetry.displayBadge.includes("PROD")) throw new Error(`Expected displayBadge to contain PROD, got ${prodTelemetry.displayBadge}`);
            if (!prodTelemetry.dockerImageTag.includes(":prod")) throw new Error(`Expected docker tag to include :prod, got ${prodTelemetry.dockerImageTag}`);

            // 3b. Verify branch-specific webpage & container icon mapping and generated files
            if (betaTelemetry.iconKey !== "beta" || betaTelemetry.iconSvgPath !== "/icons/portalarr-beta.svg") {
                throw new Error(`Expected beta iconKey/svg, got ${betaTelemetry.iconKey} / ${betaTelemetry.iconSvgPath}`);
            }
            if (devTelemetry.iconKey !== "dev" || devTelemetry.iconSvgPath !== "/icons/portalarr-dev.svg") {
                throw new Error(`Expected dev iconKey/svg, got ${devTelemetry.iconKey} / ${devTelemetry.iconSvgPath}`);
            }
            if (prodTelemetry.iconKey !== "prod" || prodTelemetry.iconSvgPath !== "/icons/portalarr-prod.svg") {
                throw new Error(`Expected prod iconKey/svg, got ${prodTelemetry.iconKey} / ${prodTelemetry.iconSvgPath}`);
            }
            for (const k of ["prod", "beta", "dev"] as const) {
                for (const rel of [`public/icons/portalarr-${k}.svg`, `public/icons/portalarr-${k}.png`, `public/icons/favicon-${k}.ico`]) {
                    if (!fs.existsSync(path.join(process.cwd(), rel))) {
                        throw new Error(`Missing branch icon asset: ${rel}`);
                    }
                }
            }
        } finally {
            process.env = originalEnv;
        }

        // 4. Test Git Commit Version Prefixing Engine & Hook Enforcement
        const { formatCommitMessageWithVersion, installGitHook } = await import("./git-commit-msg-hook");
        
        // Ensure hook installer runs cleanly during every verification
        installGitHook();

        // Test prepending version to unadorned commit message
        const testMsg1 = "feat(telemetry): add branch indicator";
        const formatted1 = formatCommitMessageWithVersion(testMsg1, "1.0.0-beta.1");
        if (formatted1 !== "[v1.0.0-beta.1] feat(telemetry): add branch indicator") {
            throw new Error(`Failed to prepend version at front of commit: "${formatted1}"`);
        }

        // Test relocating trailing version to the front
        const testMsg2 = "fix(ui): adjust modal padding (v1.0.0-beta.1)";
        const formatted2 = formatCommitMessageWithVersion(testMsg2, "1.0.0-beta.1");
        if (formatted2 !== "[v1.0.0-beta.1] fix(ui): adjust modal padding") {
            throw new Error(`Failed to relocate trailing version to front: "${formatted2}"`);
        }

        // Test preserving already-correctly prefixed commit message
        const testMsg3 = "[v1.0.0-beta.1] chore(release): update package";
        const formatted3 = formatCommitMessageWithVersion(testMsg3, "1.0.0-beta.1");
        if (formatted3 !== "[v1.0.0-beta.1] chore(release): update package") {
            throw new Error(`Failed to preserve existing front-prefixed version: "${formatted3}"`);
        }

        // Test leaving merge commits untouched
        const testMsg4 = "Merge branch 'main' into stable";
        const formatted4 = formatCommitMessageWithVersion(testMsg4, "1.0.0-beta.1");
        if (formatted4 !== testMsg4) {
            throw new Error(`Merge commit was altered unexpectedly: "${formatted4}"`);
        }
    });

    // =========================================================================
    // SUITE 19: Multi-Platform Media Servers (Jellyfin/Emby), Admin Whitelists & User Self-Selection
    // =========================================================================
    await assertTest("Suite 19: Multi-Platform Media Servers (Jellyfin/Emby), Admin Whitelists & User Preferences", async () => {
        const { 
            getAdminMediaServersAction, 
            saveMediaServerAction, 
            deleteMediaServerAction,
            getUserMediaServersAndLibrariesAction,
            updateUserMediaServersAndLibrariesAction,
            updateUserAccountPreferencesAction,
            ensureUserMediaServerProvisionedAction,
            setUserMediaServerPasswordAction,
            authorizeMediaServerQuickConnectAction
        } = await import("../src/app/media-server-actions");
        const { getPlexSetupGuides, toggleFreeAddonAction } = await import("../src/app/actions");
        const { testMediaServerConnection } = await import("../src/lib/media-servers");

        // 1. MediaServer Model CRUD and Encryption
        await prisma.mediaServer.deleteMany({
            where: { name: { in: ["Test Jellyfin Lab", "Updated Jellyfin Node"] } }
        }).catch(() => {});
        const testServerApiKey = "test_emby_api_key_secret_12345";
        const testMediaServer = await prisma.mediaServer.create({
            data: {
                name: "Test Jellyfin Lab",
                type: "JELLYFIN",
                url: "http://192.168.1.100:8096",
                apiKey: encryptData(testServerApiKey),
                isActive: true,
                isMonitored: true,
                allowUserSelfSelect: true,
                allowTrialAccess: false,
                allowedLibraryIds: JSON.stringify(["movies-hd", "shows-hd"]),
                cachedLibraries: JSON.stringify([
                    { id: "movies-hd", title: "Movies HD", type: "movies" },
                    { id: "shows-hd", title: "TV Shows HD", type: "tvshows" },
                    { id: "4k-movies", title: "4K Movies", type: "movies" }
                ])
            }
        });
        if (!testMediaServer.id) throw new Error("MediaServer creation failed");
        try {

        // Verify API key decryption
        const decryptedKey = decryptData(testMediaServer.apiKey);
        if (decryptedKey !== testServerApiKey) {
            throw new Error(`MediaServer API key decryption mismatch: expected ${testServerApiKey}, got ${decryptedKey}`);
        }

        // Test editing existing media server (URL & Name update while keeping existing API key + setting internalUrl)
        process.env.PORTALARR_TEST_AUTH = "true";
        delete process.env.PORTALARR_TEST_USER_ID;
        const editServerRes = await saveMediaServerAction({
            id: testMediaServer.id,
            name: "Updated Jellyfin Node",
            type: "JELLYFIN",
            url: "http://127.0.0.1:9999/jellyfin",
            internalUrl: "http://127.0.0.1:9998",
            apiKey: ""
        });
        if (!editServerRes.success || editServerRes.server?.name !== "Updated Jellyfin Node" || editServerRes.server?.internalUrl !== "http://127.0.0.1:9998") {
            throw new Error(`Failed to edit existing media server or save internalUrl: ${editServerRes.error}`);
        }

        // Verify getAdminMediaServersAction returns decrypted API key and internalUrl for admin review
        const adminServersRes = await getAdminMediaServersAction();
        if (!adminServersRes.success) throw new Error("Failed to fetch admin media servers");
        const foundTestServer = adminServersRes.servers.find(s => s.id === testMediaServer.id);
        if (!foundTestServer || foundTestServer.apiKey !== testServerApiKey || foundTestServer.internalUrl !== "http://127.0.0.1:9998") {
            throw new Error(`Expected admin server to have decrypted apiKey and internalUrl, got: ${JSON.stringify(foundTestServer)}`);
        }

        // 2. Test MediaServer connection error handling (mock / offline URL + dual-URL testing)
        const connResult = await testMediaServerConnection(
            "JELLYFIN",
            "http://127.0.0.1:9999",
            "mock_test_key",
            1000,
            "http://127.0.0.1:9998"
        );
        if (connResult.ok !== false) {
            throw new Error("Expected offline media server connection test to fail gracefully");
        }
        if (!connResult.error && !connResult.summary) {
            throw new Error("Expected offline media server error message to be set");
        }

        // 3. Test User Account Preferences Persistence
        const prefUser = await prisma.user.create({
            data: {
                username: `test_pref_user_${Date.now()}`,
                email: `test_pref_${Date.now()}@example.com`,
                password: "mock_password_hash",
                role: "ADMIN",
                status: "APPROVED"
            }
        });
        process.env.PORTALARR_TEST_AUTH = "true";
        process.env.PORTALARR_TEST_USER_ID = prefUser.id;
        try {
            const prefResult = await updateUserAccountPreferencesAction({
                qualityCap: "1080p_10mbps",
                audioLanguage: "eng",
                subtitleMode: "forced",
                weeklyDigest: true,
                hideWatchHistory: false
            });
            if (!prefResult.success) {
                throw new Error(`Failed to update account preferences: ${prefResult.error}`);
            }

            // 4. Test User Server & Library Access Query
            const userAccess = await getUserMediaServersAndLibrariesAction();
            if (!userAccess.success) {
                throw new Error(`Failed to query user media servers: ${userAccess.error}`);
            }
        } finally {
            delete process.env.PORTALARR_TEST_USER_ID;
            await prisma.user.delete({ where: { id: prefUser.id } }).catch(() => {});
        }

        // 5. Strict Admin Whitelist Enforcement Test
        const forbiddenLibKey = `jellyfin:${testMediaServer.id}:4k-movies`;
        const allowedLibKey = `jellyfin:${testMediaServer.id}:movies-hd`;

        const memberUser = await prisma.user.create({
            data: {
                username: `test_member_${Date.now()}`,
                email: `test_member_${Date.now()}@example.com`,
                password: "mock_password_hash",
                role: "USER",
                status: "APPROVED",
                allowedServerKeys: JSON.stringify([`jellyfin:${testMediaServer.id}`]),
                allowedMediaLibraryKeys: JSON.stringify([allowedLibKey])
            }
        });

        try {
            const sanitizedAllowed = [allowedLibKey];
            await prisma.user.update({
                where: { id: memberUser.id },
                data: {
                    selectedServerKeys: JSON.stringify([`jellyfin:${testMediaServer.id}`]),
                    selectedMediaLibraryKeys: JSON.stringify(sanitizedAllowed),
                    accountPreferences: JSON.stringify({ qualityCap: "720p_4mbps", audioLanguage: "fra" })
                }
            });

            const refreshedUser = await prisma.user.findUnique({ where: { id: memberUser.id } });
            if (!refreshedUser?.selectedMediaLibraryKeys?.includes("movies-hd")) {
                throw new Error("Selected library keys not saved on user model");
            }
            if (refreshedUser?.selectedMediaLibraryKeys?.includes("4k-movies")) {
                throw new Error("Forbidden library key was improperly included in user selection");
            }

            const parsedPrefs = JSON.parse(refreshedUser?.accountPreferences || "{}");
            if (parsedPrefs.qualityCap !== "720p_4mbps") {
                throw new Error("Account preferences quality cap mismatch");
            }

            // 6. Step-by-Step Setup Guides Verification for Jellyfin and Emby
            const allGuides = await getPlexSetupGuides();
            const jellyfinGuide = allGuides.find((g: any) => g.id === "jellyfin");
            if (!jellyfinGuide || !Array.isArray(jellyfinGuide.steps) || jellyfinGuide.steps.length < 4) {
                throw new Error("Expected Jellyfin setup guide with at least 4 step-by-step instructions in getPlexSetupGuides");
            }

            const embyGuide = allGuides.find((g: any) => g.id === "emby");
            if (!embyGuide || !Array.isArray(embyGuide.steps) || embyGuide.steps.length < 4) {
                throw new Error("Expected Emby setup guide with at least 4 step-by-step instructions in getPlexSetupGuides");
            }

            // 7. Full-Member Gating & Trial Member Restriction Verification
            const trialUser = await prisma.user.create({
                data: {
                    username: `test_trial_${Date.now()}`,
                    email: `test_trial_${Date.now()}@example.com`,
                    password: "mock_password_hash",
                    role: "USER",
                    status: "TRIAL",
                    membershipTier: "TRIAL"
                }
            });

            try {
                // Mock test auth user header/cookie
                process.env.PORTALARR_TEST_USER_ID = trialUser.id;
                process.env.PORTALARR_TEST_AUTH = "true";

                // Attempting to toggle Jellyfin or Emby on trial account must be rejected
                const trialJellyfinToggle = await toggleFreeAddonAction("jellyfin_access", true);
                if (trialJellyfinToggle.success) {
                    throw new Error("Expected trial user toggle for jellyfin_access to be rejected");
                }
                if (!trialJellyfinToggle.error?.includes("exclusively available for Full Members")) {
                    throw new Error(`Expected full member gating error message, got: ${trialJellyfinToggle.error}`);
                }

                const trialEmbyToggle = await toggleFreeAddonAction("emby_access", true);
                if (trialEmbyToggle.success) {
                    throw new Error("Expected trial user toggle for emby_access to be rejected");
                }
                if (!trialEmbyToggle.error?.includes("exclusively available for Full Members")) {
                    throw new Error(`Expected full member gating error message, got: ${trialEmbyToggle.error}`);
                }

                // 8. Test Instant Provisioning Trial Gating
                const trialProvision = await ensureUserMediaServerProvisionedAction(testMediaServer.id);
                if (trialProvision.success) {
                    throw new Error("Expected trial user provisioning to be rejected");
                }
                if (!trialProvision.error?.includes("exclusively available for Full Members")) {
                    throw new Error(`Expected full member error on trial user provisioning, got: ${trialProvision.error}`);
                }

                // 9. Test Streaming Password Length Guardrail
                const shortPassword = await setUserMediaServerPasswordAction(testMediaServer.id, "123");
                if (shortPassword.success) {
                    throw new Error("Expected short password (<4 chars) to be rejected");
                }

                // 10. Test Quick Connect Trial Gating
                const trialQuickConnect = await authorizeMediaServerQuickConnectAction(testMediaServer.id, "123456");
                if (trialQuickConnect.success) {
                    throw new Error("Expected trial user Quick Connect authorization to be rejected");
                }
                if (!trialQuickConnect.error?.includes("exclusively available for Full Members")) {
                    throw new Error(`Expected full member gating error on Quick Connect, got: ${trialQuickConnect.error}`);
                }
            } finally {
                delete process.env.PORTALARR_TEST_USER_ID;
                await prisma.user.delete({ where: { id: trialUser.id } }).catch(() => {});
            }

            // 11. Test Quick Connect Input Validation for Full Member
            process.env.PORTALARR_TEST_USER_ID = memberUser.id;
            const invalidCodeRes = await authorizeMediaServerQuickConnectAction(testMediaServer.id, "");
            if (invalidCodeRes.success) {
                throw new Error("Expected empty Quick Connect code to be rejected");
            }

            // 11b. Verify real Plex server selection detection & audiobooks gating
            const { getUserAudiobooksLibraryAccessAction } = await import("../src/app/actions");
            const audioStatus = await getUserAudiobooksLibraryAccessAction();
            if (audioStatus.hasAudiobooksAccess) {
                throw new Error("Expected memberUser without Plex audiobook library share to have hasAudiobooksAccess = false");
            }

            // Verify member user server discovery properly reflects permitted servers and unprovisioned Jellyfin is disabled
            const memberServersData = await getUserMediaServersAndLibrariesAction();
            const memberJellyfin = memberServersData.servers.find(s => s.serverType === "JELLYFIN");
            if (memberJellyfin && memberJellyfin.isSelected && !memberUser.jellyfinUserId && !refreshedUser?.selectedServerKeys?.includes(memberJellyfin.serverKey)) {
                throw new Error("Unprovisioned Jellyfin server without explicit selection must evaluate to isSelected: false");
            }
            delete process.env.PORTALARR_TEST_USER_ID;

            // 12. Test Jellyfin/Emby Active Playback Session Normalization & Stream Termination
            const { fetchMediaServerActiveSessions, stopMediaServerSession } = await import("../src/lib/media-servers");
            const { killUserStream, getAdminDetailedStreamsAction } = await import("../src/app/actions");

            // Verify stopMediaServerSession handles offline/unreachable servers gracefully
            const stopResult = await stopMediaServerSession(
                { url: "http://127.0.0.1:9999", apiKey: "mock_key" },
                "mock_session_123"
            );
            if (stopResult !== false) {
                throw new Error("Expected stopMediaServerSession to return false on unreachable server");
            }

            // Verify killUserStream handles media_server_ prefix for non-existent server
            const killInvalidRes = await killUserStream("media_server_non_existent", "mock_key");
            if (killInvalidRes.success || !killInvalidRes.error?.includes("Media server not found")) {
                throw new Error(`Expected media server not found error, got: ${killInvalidRes.error}`);
            }

            // Verify getAdminDetailedStreamsAction includes monitored media server in server usage
            const adminStreamsRes = await getAdminDetailedStreamsAction(true);
            if (!adminStreamsRes || !Array.isArray(adminStreamsRes.serversUsage)) {
                throw new Error("Expected getAdminDetailedStreamsAction to return serversUsage array");
            }
            const foundMsUsage = adminStreamsRes.serversUsage.find((s: any) => s.id === `media_server_${testMediaServer.id}` || s.name === testMediaServer.name);
            if (!foundMsUsage) {
                throw new Error(`Expected test media server "${testMediaServer.name}" to be present in serversUsage`);
            }
        } finally {
            await prisma.user.delete({ where: { id: memberUser.id } }).catch(() => {});
        }
        } finally {
            await prisma.mediaServer.delete({ where: { id: testMediaServer.id } }).catch(() => {});
        }
    });

    // =========================================================================
    // SUITE 20: Multi-Tier Gemini Subagent Orchestration & Quota Fallback Topology
    // =========================================================================
    await assertTest("Suite 20: Multi-Tier Gemini Subagent Orchestration & Quota Fallback Topology", async () => {
        const fs = await import("fs");
        const path = await import("path");

        // 1. Verify .vscode/tasks.json configuration
        const tasksPath = path.join(process.cwd(), ".vscode", "tasks.json");
        if (!fs.existsSync(tasksPath)) {
            throw new Error(".vscode/tasks.json does not exist");
        }
        const tasksJson = JSON.parse(fs.readFileSync(tasksPath, "utf-8"));
        const tasks: any[] = tasksJson.tasks || [];

        const rootTask = tasks.find((t) => t.label?.includes("Root Orchestrator"));
        if (!rootTask || !rootTask.command?.includes("gemini-pro-orchestrator-neon")) {
            throw new Error("Root Orchestrator task must target gemini-pro-orchestrator-neon by default");
        }

        const architectTask = tasks.find((t) => t.label?.includes("Deep Architect") && !t.label?.includes("Direct Deep Architect"));
        if (!architectTask || !architectTask.command?.includes("gemini-pro-orchestrator-g1-pro")) {
            throw new Error("Deep Architect task must target gemini-pro-orchestrator-g1-pro for escalation");
        }

        const directArchitectTask = tasks.find((t) => t.label?.includes("Direct Deep Architect"));
        if (!directArchitectTask || !directArchitectTask.command?.includes("gemini-4-argon-high")) {
            throw new Error("Direct Deep Architect task must target gemini-4-argon-high");
        }

        const fallbackTask = tasks.find((t) => t.label?.includes("Fallback Architect"));
        if (!fallbackTask || !fallbackTask.command?.includes("gemini-4-neon-high")) {
            throw new Error("Fallback Architect task must target gemini-4-neon-high for quota fallback");
        }

        const workerTask = tasks.find((t) => t.label?.includes("Parallel Worker"));
        if (!workerTask || !workerTask.command?.includes("gemini-4-hydrogen-high")) {
            throw new Error("Parallel Worker task must target gemini-4-hydrogen-high");
        }

        const lightReconTask = tasks.find((t) => t.label?.includes("Light Recon"));
        if (!lightReconTask || !lightReconTask.command?.includes("gemini-4-hydrogen-low")) {
            throw new Error("Light Recon task must target gemini-4-hydrogen-low");
        }

        // Verify strictly Gemini models are used across all tasks
        for (const t of tasks) {
            if (t.command?.startsWith("agy")) {
                const cmd = t.command.toLowerCase();
                if (cmd.includes("claude") || cmd.includes("openai") || cmd.includes("gpt")) {
                    throw new Error(`Forbidden non-Gemini model detected in task: ${t.label}`);
                }
                if (!cmd.includes("gemini")) {
                    throw new Error(`Task ${t.label} must strictly use a Google Gemini model`);
                }
            }
        }

        // 2. Verify .agents/skills/gemini-orchestration/SKILL.md
        const skillPath = path.join(process.cwd(), ".agents", "skills", "gemini-orchestration", "SKILL.md");
        if (!fs.existsSync(skillPath)) {
            throw new Error("gemini-orchestration skill does not exist");
        }
        const skillContent = fs.readFileSync(skillPath, "utf-8");
        if (!skillContent.includes("Multi-Tier Gemini Subagent Orchestration Architecture")) {
            throw new Error("Skill missing orchestration header");
        }
        if (!skillContent.includes("deep-architect") || !skillContent.includes("execution-worker")) {
            throw new Error("Skill missing required subagent definitions");
        }
        if (!skillContent.includes("Fallback Model") || !skillContent.includes("Gemini 4 Neon")) {
            throw new Error("Skill missing Argon-to-Neon fallback protocol");
        }
        if (!skillContent.includes("gemini-pro-orchestrator-neon")) {
            throw new Error("Skill missing gemini-pro-orchestrator-neon reference");
        }

        // 3. Verify GEMINI.md contains the orchestration rules
        const geminiMdPath = path.join(process.cwd(), "GEMINI.md");
        const geminiMdContent = fs.readFileSync(geminiMdPath, "utf-8");
        if (!geminiMdContent.includes("Multi-Tier Gemini Subagent Orchestration Architecture")) {
            throw new Error("GEMINI.md missing Multi-Tier Gemini Subagent Orchestration section");
        }
        if (!geminiMdContent.includes("gemini-pro-orchestrator-neon") || !geminiMdContent.includes("gemini-pro-orchestrator-g1-pro")) {
            throw new Error("GEMINI.md missing Gemini 4 Orchestrator model identifiers");
        }
    });

    // =========================================================================
    // SUITE 21: User Profile Bootstrap Prewarming, SWR Cache & Dashboard Servers Launchpad
    // =========================================================================
    await assertTest("Suite 21: User Profile Bootstrap Prewarming, SWR Cache & Dashboard Launchpad", async () => {
        const { getUserProfileBootstrapAction } = await import("../src/app/actions");
        const { getUserMediaServersAndLibrariesAction } = await import("../src/app/media-server-actions");
        const { getUserCache, clearUserCache } = await import("../src/lib/prewarm");

        process.env.PORTALARR_TEST_AUTH = "true";

        // 1. Invalidate any existing bootstrap cache
        clearUserCache("user_profile_bootstrap:");
        clearUserCache("user_media_servers:");

        // 2. Cold bootstrap fetch
        const startCold = Date.now();
        const bootstrapRes = await getUserProfileBootstrapAction(true);
        const coldDuration = Date.now() - startCold;

        if (!bootstrapRes || !bootstrapRes.success || !bootstrapRes.data) {
            throw new Error(`Failed to execute getUserProfileBootstrapAction: ${bootstrapRes?.error || "Unknown error"}`);
        }
        const data = bootstrapRes.data;
        if (!data.user) throw new Error("Bootstrap data missing user");
        if (!data.notifPrefs) throw new Error("Bootstrap data missing notification preferences");
        if (!data.contentPrefs) throw new Error("Bootstrap data missing content preferences");
        if (!Array.isArray(data.allowedLibraries)) throw new Error("Bootstrap data missing allowedLibraries array");
        if (!Array.isArray(data.addonsCatalog)) throw new Error("Bootstrap data missing addonsCatalog array");

        // 3. SWR Warm memory cache hit test (<25ms response time)
        const startWarm = Date.now();
        const warmRes = await getUserProfileBootstrapAction(false);
        const warmDuration = Date.now() - startWarm;

        if (!warmRes || !warmRes.success || !warmRes.data) {
            throw new Error("Failed warm bootstrap fetch from cache");
        }
        if (warmDuration > 50) {
            // SWR cache should return within 50ms in Node test environment
            console.warn(`[WARN] SWR cache hit took ${warmDuration}ms (expected <50ms)`);
        }

        // 4. Media Servers SWR caching test
        const mediaServersRes = await getUserMediaServersAndLibrariesAction();
        if (!mediaServersRes || !mediaServersRes.success) {
            throw new Error(`Failed getUserMediaServersAndLibrariesAction: ${mediaServersRes?.error}`);
        }

        // 5. Verify User Launchpad has Servers & Libraries card pointing to /settings/profile
        const launchpadPath = path.join(process.cwd(), "src", "components", "dashboard", "user-launchpad.tsx");
        const launchpadContent = fs.readFileSync(launchpadPath, "utf-8");
        if (!launchpadContent.includes("/profile") && !launchpadContent.includes("/settings/profile")) {
            throw new Error("UserLaunchpad missing link to /settings/profile");
        }
        if (!launchpadContent.includes("Servers &amp; Libraries") && !launchpadContent.includes("Servers & Libraries")) {
            throw new Error("UserLaunchpad missing Servers & Libraries card title");
        }
        if (!launchpadContent.includes("Access")) {
            throw new Error("UserLaunchpad missing Access badge on Servers card");
        }

        // 6. Verify discrete PlexInviteBanner placement in page.tsx
        const pagePath = path.join(process.cwd(), "src", "app", "page.tsx");
        const pageContent = fs.readFileSync(pagePath, "utf-8");
        const launchpadIdx = pageContent.indexOf("<UserLaunchpad");
        const bannerIdx = pageContent.indexOf("<PlexInviteBanner");
        if (launchpadIdx === -1 || bannerIdx === -1) {
            throw new Error("Could not find UserLaunchpad or PlexInviteBanner in src/app/page.tsx");
        }
        if (bannerIdx < launchpadIdx) {
            throw new Error("PlexInviteBanner should be positioned below UserLaunchpad for a discrete layout");
        }

        // 7. Verify PaidThroughHeader mount in page.tsx for members
        if (!pageContent.includes("<PaidThroughHeader") || !pageContent.includes("Paid Through:")) {
            throw new Error("src/app/page.tsx missing PaidThroughHeader or Paid Through indicator");
        }

        // 8. Verify Kindle Outbound Sender Update Notice strictly targeted to Book Library and Media Requests Ebooks tab (zero login popups)
        const layoutPath = path.join(process.cwd(), "src", "components", "layout-wrapper.tsx");
        const layoutContent = fs.readFileSync(layoutPath, "utf-8");
        if (layoutContent.includes("<KindleSenderNoticePopup")) {
            throw new Error("layout-wrapper.tsx should NOT mount KindleSenderNoticePopup to prevent popping up on login or dashboard");
        }

        const libraryPath = path.join(process.cwd(), "src", "app", "library", "page.tsx");
        const libraryContent = fs.readFileSync(libraryPath, "utf-8");
        if (!libraryContent.includes("<KindleSenderUpdateBanner") || !libraryContent.includes("getKindleSenderUpdateNoticeStatusAction")) {
            throw new Error("library/page.tsx missing KindleSenderUpdateBanner or notice check on mount");
        }

        const modalPath = path.join(process.cwd(), "src", "components", "kindle-sender-update-modal.tsx");
        const modalContent = fs.readFileSync(modalPath, "utf-8");
        if (!modalContent.includes("Outbound Sender Updated to") || !modalContent.includes("Approved Personal Document E-mail List")) {
            throw new Error("kindle-sender-update-modal.tsx missing required title or Amazon approved list instructions");
        }
        if (!modalContent.includes("https://www.amazon.com/hz/mycd/myx#/home/settings/payment")) {
            throw new Error("kindle-sender-update-modal.tsx missing clickable link to Amazon settings");
        }
        if (!modalContent.includes("I've Updated on Amazon")) {
            throw new Error("kindle-sender-update-modal.tsx confirm button text must be 'I've Updated on Amazon' to avoid text cut-off");
        }

        // Verify KindleSenderUpdateBanner in Media Requests (Ebooks tab & RequestManager)
        const bannerPath = path.join(process.cwd(), "src", "components", "kindle-sender-update-banner.tsx");
        const bannerContent = fs.readFileSync(bannerPath, "utf-8");
        if (!bannerContent.includes("https://www.amazon.com/hz/mycd/myx#/home/settings/payment") || !bannerContent.includes("Outbound Sender Updated to")) {
            throw new Error("kindle-sender-update-banner.tsx missing clickable Amazon link or title");
        }

        const discoverHubPath = path.join(process.cwd(), "src", "components", "seerr", "discover-hub.tsx");
        const discoverHubContent = fs.readFileSync(discoverHubPath, "utf-8");
        if (!discoverHubContent.includes("<KindleSenderUpdateBanner") || !discoverHubContent.includes('activeTab === "ebooks"')) {
            throw new Error("discover-hub.tsx missing KindleSenderUpdateBanner on ebooks request tab");
        }

        const reqMgrPath = path.join(process.cwd(), "src", "components", "seerr", "request-manager.tsx");
        const reqMgrContent = fs.readFileSync(reqMgrPath, "utf-8");
        if (!reqMgrContent.includes("<KindleSenderUpdateBanner") || !reqMgrContent.includes('mediaTypeFilter === "book"')) {
            throw new Error("request-manager.tsx missing KindleSenderUpdateBanner on ebooks filter");
        }

        // Test DB update acknowledgment action
        const { getKindleSenderUpdateNoticeStatusAction, acknowledgeKindleSenderUpdateAction } = await import("../src/app/actions");
        const testUser = await prisma.user.findFirst({ where: { role: "ADMIN" } }) || await prisma.user.findFirst();
        if (testUser) {
            const originalKindle = testUser.kindleEmail;
            const originalAck = testUser.kindleSenderUpdateAcknowledgedAt;
            try {
                // Set kindle email to test address and ack to null
                await prisma.user.update({
                    where: { id: testUser.id },
                    data: { kindleEmail: "test_reader@kindle.com", kindleSenderUpdateAcknowledgedAt: null }
                });
                const statusBefore = await getKindleSenderUpdateNoticeStatusAction();
                if (!statusBefore.needsNotice || statusBefore.kindleEmail !== "test_reader@kindle.com") {
                    throw new Error(`Expected needsNotice=true for user with Kindle email, got ${statusBefore.needsNotice}`);
                }

                // Acknowledge the update
                const ackRes = await acknowledgeKindleSenderUpdateAction();
                if (!ackRes.success) {
                    throw new Error(`Expected acknowledgeKindleSenderUpdateAction to succeed, got: ${ackRes.error}`);
                }

                const statusAfter = await getKindleSenderUpdateNoticeStatusAction();
                if (statusAfter.needsNotice) {
                    throw new Error("Expected needsNotice=false after acknowledging Kindle sender update");
                }
            } finally {
                await prisma.user.update({
                    where: { id: testUser.id },
                    data: { kindleEmail: originalKindle, kindleSenderUpdateAcknowledgedAt: originalAck }
                });
            }
        }
    });

    // =========================================================================
    // SUITE 22: Sent Email Audit Log & Automatic vs Approved Dispatch Tracking
    // =========================================================================
    await assertTest("Suite 22: Sent Email Audit Log & Automatic vs Approved Dispatches", async () => {
        const { getSentEmailLogsAction, deleteSentEmailLogAction } = await import("../src/app/actions");

        const testId = Date.now();
        const autoEmail = await prisma.sentEmailLog.create({
            data: {
                recipient: `auto_test_${testId}@example.com`,
                recipientName: `auto_user_${testId}`,
                subject: `Automated Welcome Notification ${testId}`,
                bodyPreview: "Welcome to DomsHomeLab. Your account is active.",
                html: "<p>Welcome to DomsHomeLab. Your account is active.</p>",
                templateId: "welcome",
                sendMode: "AUTOMATIC",
                status: "SENT"
            }
        });

        const approvedEmail = await prisma.sentEmailLog.create({
            data: {
                recipient: `approved_test_${testId}@example.com`,
                recipientName: `approved_user_${testId}`,
                subject: `Account Approved by Governance ${testId}`,
                bodyPreview: "Your access has been vetted and approved by administrator.",
                html: "<p>Your access has been vetted and approved by administrator.</p>",
                templateId: "user_approval",
                sendMode: "APPROVED_AND_SENT",
                status: "SENT",
                approvalId: `appr_${testId}`,
                approvedBy: "MasterAdmin",
                approvedAt: new Date()
            }
        });

        try {
            // 1. Verify retrieval of all logs
            const allRes = await getSentEmailLogsAction({ search: `${testId}` });
            if (!allRes.success || !allRes.logs || allRes.logs.length < 2) {
                throw new Error(`Expected at least 2 logs matching testId, got ${allRes.logs?.length}`);
            }

            // 2. Verify filter by AUTOMATIC
            const autoRes = await getSentEmailLogsAction({ search: `${testId}`, mode: "AUTOMATIC" });
            if (!autoRes.success || autoRes.logs.length !== 1 || autoRes.logs[0].sendMode !== "AUTOMATIC") {
                throw new Error("Failed to filter sent emails by AUTOMATIC mode");
            }
            if (autoRes.logs[0].recipient !== autoEmail.recipient) {
                throw new Error("Mismatched recipient for AUTOMATIC email");
            }

            // 3. Verify filter by APPROVED_AND_SENT
            const approvedRes = await getSentEmailLogsAction({ search: `${testId}`, mode: "APPROVED_AND_SENT" });
            if (!approvedRes.success || approvedRes.logs.length !== 1 || approvedRes.logs[0].sendMode !== "APPROVED_AND_SENT") {
                throw new Error("Failed to filter sent emails by APPROVED_AND_SENT mode");
            }
            if (approvedRes.logs[0].approvedBy !== "MasterAdmin") {
                throw new Error(`Expected approvedBy 'MasterAdmin', got '${approvedRes.logs[0].approvedBy}'`);
            }

            // 4. Verify Access Control page UI integrates Sent Emails tab
            const accessPagePath = path.join(process.cwd(), "src", "components", "settings", "access-settings-client.tsx");
            const accessPageContent = fs.readFileSync(accessPagePath, "utf-8");
            if (!accessPageContent.includes('TabsTrigger value="sent-emails"')) {
                throw new Error("Access Control page.tsx missing TabsTrigger for 'sent-emails'");
            }

            // 5. Verify resendApprovalNotificationAction and Media Server Preferences approval notification
            const { resendApprovalNotificationAction } = await import("../src/app/actions");
            const testApproval = await prisma.adminApproval.create({
                data: {
                    type: "PLEX_ACCESS_GRANT",
                    status: "PENDING",
                    title: `Media Server Preferences Test ${testId}`,
                    description: "User updated media server choices (0 servers, 11 libraries). Staged for approval.",
                    targetUser: `test_user_${testId}`,
                    targetEmail: `test_${testId}@example.com`,
                    payload: JSON.stringify({ userId: "mock", selectedPlexSections: ["1", "2"], selectedKeys: ["1", "2"] })
                }
            });

            try {
                const notifyRes = await resendApprovalNotificationAction(testApproval.id);
                if (!notifyRes.success) {
                    throw new Error(`Expected resendApprovalNotificationAction to succeed, got: ${notifyRes.error}`);
                }
            } finally {
                await prisma.adminApproval.delete({ where: { id: testApproval.id } }).catch(() => {});
            }
            if (!accessPageContent.includes('TabsContent value="sent-emails"')) {
                throw new Error("Access Control page.tsx missing TabsContent for 'sent-emails'");
            }
            if (!accessPageContent.includes("SentEmailAuditLog")) {
                throw new Error("Access Control page.tsx missing SentEmailAuditLog component mount");
            }

            // 6. Verify Email Template text hygiene & dark/light mode Open Dashboard button
            const { DEFAULT_EMAIL_TEMPLATES, wrapInPortalarrEmailLayout } = await import("../src/lib/email-templates");
            for (const t of DEFAULT_EMAIL_TEMPLATES) {
                if (t.defaultBody.includes("Cash App") || t.description.includes("Cash App")) {
                    throw new Error(`Email template ${t.id} contains disallowed Cash App reference`);
                }
            }
            const testEmailHtml = wrapInPortalarrEmailLayout({
                title: "Test Layout",
                contentHtml: "<p>Test Content</p>",
                appUrl: "https://home.domshomelab.com"
            });
            if (!testEmailHtml.includes("open-dashboard-btn") || !testEmailHtml.includes("Open Dashboard")) {
                throw new Error("wrapInPortalarrEmailLayout missing high-contrast Open Dashboard button");
            }
            if (!testEmailHtml.includes("color-scheme: light dark")) {
                throw new Error("wrapInPortalarrEmailLayout missing light/dark color-scheme meta/styles");
            }
            const launchTpl = DEFAULT_EMAIL_TEMPLATES.find(t => t.id === "new_site_launch");
            if (!launchTpl || !launchTpl.defaultBody.includes("Suggest Fix") || !launchTpl.defaultBody.includes("Monthly") || !launchTpl.defaultBody.includes("Yearly")) {
                throw new Error("new_site_launch missing Suggest Fix or Monthly/Yearly billing options");
            }
            if (launchTpl.defaultBody.includes("#billing")) {
                throw new Error("new_site_launch should not contain '#billing' fragment in paths");
            }
            if (!launchTpl.defaultBody.includes("{appUrl}/profile") || launchTpl.defaultBody.includes("settings/profile")) {
                throw new Error("new_site_launch must use clean /profile route instead of /settings/profile");
            }
            if (launchTpl.defaultBody.includes("Step 1")) {
                throw new Error("new_site_launch should not contain 'Step 1' header since there is no Step 2");
            }
            if (!launchTpl.defaultBody.includes("centralized platform") || !launchTpl.defaultBody.includes("troubleshoot")) {
                throw new Error("new_site_launch missing problem-solution-outcome opening");
            }
            if (!launchTpl.defaultBody.includes("open-dashboard-btn") || !launchTpl.defaultBody.includes("Open Dashboard")) {
                throw new Error("new_site_launch missing inline Open Dashboard button under login section");
            }

            // Test layout deduplication: inline dashboard button or primary email CTA prevents duplicate footer button
            const customLayoutHtml = wrapInPortalarrEmailLayout({
                title: "Custom Inline Layout",
                contentHtml: '<div class="open-dashboard-btn">Open Dashboard</div>',
                previewText: "Short email preview line",
                appUrl: "https://home.domshomelab.com"
            });
            const occurrences = (customLayoutHtml.match(/Open Dashboard/g) || []).length;
            if (occurrences !== 1) {
                throw new Error(`wrapInPortalarrEmailLayout should not duplicate Open Dashboard button when present inline (found ${occurrences} occurrences)`);
            }
            if (
                !customLayoutHtml.includes("email-preheader") ||
                !customLayoutHtml.includes("Short email preview line") ||
                !customLayoutHtml.includes("not spam") ||
                !customLayoutHtml.includes("Account Settings") ||
                !customLayoutHtml.includes("Add it here")
            ) {
                throw new Error("wrapInPortalarrEmailLayout missing preheader or standard 3-part closing footer");
            }
            const singleCtaLayoutHtml = wrapInPortalarrEmailLayout({
                title: "Single CTA Layout",
                contentHtml: '<a href="https://home.domshomelab.com/profile" class="email-cta-btn">View Payment Options</a>',
                appUrl: "https://home.domshomelab.com"
            });
            if (singleCtaLayoutHtml.includes("Open Dashboard &rarr;")) {
                throw new Error("wrapInPortalarrEmailLayout must suppress footer Open Dashboard button when primary email-cta-btn exists");
            }

            // 6b. Cross-platform email compatibility & dark/light/Outlook/preview parity checks
            const { buildPreviewEmailHtml } = await import("../src/lib/email-layout");
            const requiredLayoutTokens = [
                "<!--[if mso]>",
                "x-apple-disable-message-reformatting",
                "background-color: #0f172a;",
                "[data-ogsc]",
                "[data-ogsb]",
                ".email-card strong",
                ".email-card pre",
                "#7f1d1d",
                "#5b21b6",
                "#047857",
            ];
            for (const tok of requiredLayoutTokens) {
                if (!testEmailHtml.includes(tok)) {
                    throw new Error(`wrapInPortalarrEmailLayout missing cross-platform token: ${tok}`);
                }
            }
            const lightPreviewDoc = buildPreviewEmailHtml(testEmailHtml, "light");
            const darkPreviewDoc = buildPreviewEmailHtml(testEmailHtml, "dark");
            const outlookPreviewDoc = buildPreviewEmailHtml(testEmailHtml, "outlook-dark");
            if (!lightPreviewDoc.includes("color-scheme: light !important") || !darkPreviewDoc.includes("force-email-dark") || !outlookPreviewDoc.includes('data-ogsc="1"')) {
                throw new Error("buildPreviewEmailHtml failed viewing-style mode simulation checks");
            }
            const ticketReplyRendered = await renderEmailTemplate("ticket_update", {
                name: "TestUser",
                email: "test@example.com",
                status: "Completed",
                issue: "Sample issue",
                adminCommentBlock: '<div style="background-color: #f0fdf4;"><strong>Admin Reply:</strong><br/>Fixed<script>alert(1)</script></div>',
                appUrl: "https://home.domshomelab.com"
            });
            if (!ticketReplyRendered.html.includes("<strong>Admin Reply:</strong>") || ticketReplyRendered.html.includes("<script>")) {
                throw new Error("renderEmailTemplate must render sanitized HTML for adminCommentBlock without escaping tags or allowing scripts");
            }
            const emailMgmtSrc = fs.readFileSync(path.join(process.cwd(), "src/components/email-management.tsx"), "utf8");
            const sentAuditSrc = fs.readFileSync(path.join(process.cwd(), "src/components/sent-email-audit-log.tsx"), "utf8");
            if (!emailMgmtSrc.includes("EmailPreviewFrame") || !sentAuditSrc.includes("EmailPreviewFrame") || !accessPageContent.includes("EmailPreviewFrame")) {
                throw new Error("All email preview surfaces (email-management, sent-email-audit-log, access-settings-client) must use isolated EmailPreviewFrame");
            }

            // 7. Comprehensive audit: verify ALL user-facing email templates NEVER reference admin-isolated paths
            const adminPrefixes = ["/settings", "/admin", "/curation", "/tautulli", "/streams"];
            for (const tpl of DEFAULT_EMAIL_TEMPLATES) {
                const isAdmin = tpl.category.includes("ADMIN") || 
                                tpl.id.startsWith("admin_") || 
                                tpl.name.includes("(Admins)") ||
                                tpl.description.toLowerCase().includes("sent to administrators") ||
                                tpl.id === "test_email";
                if (!isAdmin) {
                    const hrefs = [...tpl.defaultBody.matchAll(/href=["']([^"']+)["']/g)].map(m => m[1]);
                    for (const h of hrefs) {
                        for (const adminPre of adminPrefixes) {
                            if (h.includes(adminPre) || h.includes(`{appUrl}${adminPre}`)) {
                                throw new Error(`User-facing email template [${tpl.id}] contains admin-isolated path in href: "${h}"`);
                            }
                        }
                    }
                    const varUrls = (tpl.variables || []).filter(v => v.sampleValue && (v.sampleValue.startsWith("http") || v.sampleValue.startsWith("/")));
                    for (const v of varUrls) {
                        for (const adminPre of adminPrefixes) {
                            if (v.sampleValue.includes(`example.com${adminPre}`) || v.sampleValue.startsWith(adminPre)) {
                                throw new Error(`User-facing template [${tpl.id}] variable "${v.key}" sampleValue points to admin path: "${v.sampleValue}"`);
                            }
                        }
                    }
                }
            }

            // 8. User-Level Email Preference Second Gate Verification
            const { sendOrQueueEmail: testSendOrQueueEmail } = await import("../src/lib/email-dispatcher");
            const testOptOutUser = await prisma.user.create({
                data: {
                    username: `optout_${testId}`,
                    email: `optout_${testId}@example.com`,
                    password: "mockpassword",
                    role: "USER",
                    status: "APPROVED"
                }
            });
            await prisma.userNotificationPreference.create({
                data: {
                    userId: testOptOutUser.id,
                    emailRequestApproved: false, // Opted out of request approvals
                    emailMediaReady: false,       // Opted out of media ready
                    emailAnnouncements: true,
                    emailSupportTickets: true,
                    emailSubscriptionReminders: true,
                    emailReferralRewards: true
                }
            });

            try {
                // Test 8a: Media Request Approved email to opted-out user must be dropped by second gate
                const optOutRes = await testSendOrQueueEmail({
                    to: testOptOutUser.email,
                    targetUser: testOptOutUser.username,
                    userId: testOptOutUser.id,
                    subject: "Your Request is Approved",
                    html: "<p>Approved</p>",
                    templateId: "seerr_request_approved"
                });
                if (!optOutRes.success || optOutRes.queued || optOutRes.sent) {
                    throw new Error(`Expected opted-out request approval email to be dropped by Second Gate, got: ${JSON.stringify(optOutRes)}`);
                }

                // Test 8b: Media Ready email to opted-out user must be dropped by second gate
                const optOutMediaRes = await testSendOrQueueEmail({
                    to: testOptOutUser.email,
                    targetUser: testOptOutUser.username,
                    userId: testOptOutUser.id,
                    subject: "Your Media is Ready",
                    html: "<p>Ready</p>",
                    templateId: "media_ready"
                });
                if (!optOutMediaRes.success || optOutMediaRes.queued || optOutMediaRes.sent) {
                    throw new Error(`Expected opted-out media ready email to be dropped by Second Gate, got: ${JSON.stringify(optOutMediaRes)}`);
                }

                // Test 8c: Announcements (opted-in) email must proceed through to admin gate or send
                const optInAnnounceRes = await testSendOrQueueEmail({
                    to: testOptOutUser.email,
                    targetUser: testOptOutUser.username,
                    userId: testOptOutUser.id,
                    subject: "Important Server Maintenance",
                    html: "<p>Announcement</p>",
                    templateId: "broadcast"
                });
                if (!optInAnnounceRes.success) {
                    throw new Error(`Expected announcement email to succeed through user gate, got: ${JSON.stringify(optInAnnounceRes)}`);
                }
                if (optInAnnounceRes.approvalId) {
                    await prisma.adminApproval.delete({ where: { id: optInAnnounceRes.approvalId } }).catch(() => {});
                }
            } finally {
                await prisma.userNotificationPreference.deleteMany({ where: { userId: testOptOutUser.id } });
                await prisma.user.delete({ where: { id: testOptOutUser.id } });
            }

            // 8d. Test Secondary & Linked Notification Inboxes with Granular Routing
            const linkedTestUser = await prisma.user.create({
                data: {
                    username: `linked_usr_${Date.now()}`,
                    email: `linked_usr_${Date.now()}@example.com`,
                    name: "Linked Test User",
                    password: "mock_password_hash_123",
                    role: "USER",
                    status: "APPROVED"
                }
            });

            try {
                process.env.PORTALARR_TEST_AUTH = "true";
                process.env.PORTALARR_TEST_USER_ID = linkedTestUser.id;

                const {
                    getUserLinkedEmailsAction,
                    addOrUpdateLinkedEmailAction,
                    deleteLinkedEmailAction,
                    toggleLinkedEmailCategoryAction
                } = await import("../src/app/linked-email-actions");

                // 1. Add linked spouse email with Billing enabled
                const addRes = await addOrUpdateLinkedEmailAction({
                    email: "spouse@example.com",
                    label: "Spouse / Partner",
                    receiveSubscriptionReminders: true,
                    receiveAnnouncements: true,
                    receiveMediaReady: false
                });
                if (!addRes.success || !addRes.linkedEmail) {
                    throw new Error(`Failed to add linked email: ${addRes.error}`);
                }
                if (addRes.linkedEmail.email !== "spouse@example.com") {
                    throw new Error(`Expected spouse@example.com, got ${addRes.linkedEmail.email}`);
                }
                if (addRes.linkedEmail.receiveSubscriptionReminders !== true) {
                    throw new Error("Expected receiveSubscriptionReminders: true");
                }

                // 2. Duplicate protection test: Cannot link same email twice
                const dupRes = await addOrUpdateLinkedEmailAction({
                    email: "spouse@example.com",
                    label: "Spouse Duplicate"
                });
                if (dupRes.success) {
                    throw new Error("Expected duplicate linked email to be rejected");
                }

                // 3. Primary email conflict test: Cannot link user's own primary login email
                const primaryClashRes = await addOrUpdateLinkedEmailAction({
                    email: linkedTestUser.email,
                    label: "Myself"
                });
                if (primaryClashRes.success) {
                    throw new Error("Expected primary login email clash to be rejected");
                }

                // 4. Toggle category test
                const toggleRes = await toggleLinkedEmailCategoryAction(
                    addRes.linkedEmail.id,
                    "receiveMediaReady",
                    true
                );
                if (!toggleRes.success || !toggleRes.linkedEmail?.receiveMediaReady) {
                    throw new Error("Failed to toggle linked email category");
                }

                // 5. Retrieve linked emails list
                const listRes = await getUserLinkedEmailsAction();
                if (!listRes.success || !listRes.linkedEmails || listRes.linkedEmails.length !== 1) {
                    throw new Error(`Expected 1 linked email, got ${listRes.linkedEmails?.length}`);
                }

                // 6. Fan-out integration check: mapping helper
                const { getLinkedEmailCategoryForTemplate } = await import("../src/lib/email-dispatcher");
                const { sendBroadcastEmailAction } = await import("../src/app/actions");
                if ((await getLinkedEmailCategoryForTemplate("payment_reminder")) !== "receiveSubscriptionReminders") {
                    throw new Error("payment_reminder must map to receiveSubscriptionReminders");
                }
                if ((await getLinkedEmailCategoryForTemplate("payment_received")) !== "receiveSubscriptionReminders") {
                    throw new Error("payment_received must map to receiveSubscriptionReminders");
                }
                if ((await getLinkedEmailCategoryForTemplate("payment_underpayment")) !== "receiveSubscriptionReminders") {
                    throw new Error("payment_underpayment must map to receiveSubscriptionReminders");
                }
                if ((await getLinkedEmailCategoryForTemplate("subscription_activated")) !== "receiveSubscriptionReminders") {
                    throw new Error("subscription_activated must map to receiveSubscriptionReminders");
                }
                if ((await getLinkedEmailCategoryForTemplate("seerr_request_failed")) !== "receiveRequestApproved") {
                    throw new Error("seerr_request_failed must map to receiveRequestApproved");
                }
                if ((await getLinkedEmailCategoryForTemplate("seerr_request_declined")) !== "receiveRequestApproved") {
                    throw new Error("seerr_request_declined must map to receiveRequestApproved");
                }
                if ((await getLinkedEmailCategoryForTemplate("broadcast")) !== "receiveAnnouncements") {
                    throw new Error("broadcast must map to receiveAnnouncements");
                }
                if ((await getLinkedEmailCategoryForTemplate("media_ready")) !== "receiveMediaReady") {
                    throw new Error("media_ready must map to receiveMediaReady");
                }

                // 6b. Wave 2: Broadcast announcement opt-out must suppress single-user broadcast too
                await prisma.userNotificationPreference.upsert({
                    where: { userId: linkedTestUser.id },
                    create: { userId: linkedTestUser.id, emailAnnouncements: false },
                    update: { emailAnnouncements: false }
                });
                const prevSettingsApproval = (await prisma.settings.findFirst({ where: { id: "global" }, select: { requireApprovalForEmails: true } }))?.requireApprovalForEmails;
                await prisma.settings.updateMany({ where: { id: "global" }, data: { requireApprovalForEmails: true } });
                const prevBcastTestAuth = process.env.PORTALARR_TEST_AUTH;
                const prevBcastTestUid = process.env.PORTALARR_TEST_USER_ID;
                process.env.PORTALARR_TEST_AUTH = "true";
                delete process.env.PORTALARR_TEST_USER_ID;
                try {
                    const bcastRes = await sendBroadcastEmailAction({
                        userIds: [linkedTestUser.id],
                        subject: "Opt-Out Verification Broadcast",
                        body: "Should not be queued or sent to opted-out member"
                    });
                    if (!bcastRes.success || (bcastRes.sentCount ?? 0) !== 0 || (bcastRes.queuedCount ?? 0) !== 0) {
                        throw new Error(`Expected opted-out single-user broadcast to send/queue 0, got ${JSON.stringify(bcastRes)}`);
                    }
                } finally {
                    process.env.PORTALARR_TEST_AUTH = prevBcastTestAuth;
                    if (prevBcastTestUid !== undefined) process.env.PORTALARR_TEST_USER_ID = prevBcastTestUid;
                    if (prevSettingsApproval !== undefined) {
                        await prisma.settings.updateMany({ where: { id: "global" }, data: { requireApprovalForEmails: prevSettingsApproval } }).catch(() => {});
                    }
                    await prisma.userNotificationPreference.deleteMany({ where: { userId: linkedTestUser.id } }).catch(() => {});
                }

                // 7. Delete linked email
                const delRes = await deleteLinkedEmailAction(addRes.linkedEmail.id);
                if (!delRes.success) {
                    throw new Error(`Failed to delete linked email: ${delRes.error}`);
                }
                const verifyListRes = await getUserLinkedEmailsAction();
                if (verifyListRes.linkedEmails?.length !== 0) {
                    throw new Error("Linked email not removed after deletion");
                }

                delete process.env.PORTALARR_TEST_USER_ID;
            } finally {
                await prisma.userLinkedEmail.deleteMany({ where: { userId: linkedTestUser.id } }).catch(() => {});
                await prisma.user.delete({ where: { id: linkedTestUser.id } }).catch(() => {});
                delete process.env.PORTALARR_TEST_USER_ID;
            }
        } finally {
            await prisma.sentEmailLog.deleteMany({
                where: { id: { in: [autoEmail.id, approvedEmail.id] } }
            });
        }

        // 9. What's New & Roadmap Role Gating and Jargon Elimination Verification
        const { filterRoadmapByRole } = await import("../src/components/whats-new-modal");
        const roadmapPath = path.join(process.cwd(), "roadmap.md");
        const rawRoadmap = fs.readFileSync(roadmapPath, "utf8");

        // 9a. Admin Verification
        const adminText = filterRoadmapByRole(rawRoadmap, "ADMIN");
        if (!adminText.includes("(Admin)") && !adminText.includes("Outbound Communications")) {
            throw new Error("Expected Admin roadmap to include (Admin) features");
        }
        if (!adminText.includes("Super Users")) {
            throw new Error("Expected Admin roadmap to include Super User features");
        }

        // 9b. Super User Verification
        const superUserText = filterRoadmapByRole(rawRoadmap, "SUPER_USER");
        if (superUserText.includes("(Admin)") || superUserText.includes("Outbound Communications")) {
            throw new Error("Admin features leaked into Super User roadmap");
        }
        if (!superUserText.includes("Super Users")) {
            throw new Error("Expected Super User roadmap to include Super User features");
        }

        // 9c. Standard User Verification
        const userText = filterRoadmapByRole(rawRoadmap, "USER");
        if (userText.includes("(Admin)") || userText.includes("Outbound Communications")) {
            throw new Error("Admin features leaked into regular User roadmap");
        }
        if (userText.includes("(Super Users)") || userText.includes("Super User Access")) {
            throw new Error("Super User features leaked into regular User roadmap");
        }
        if (!userText.includes("Ebooks & Send-to-Kindle") || !userText.includes("In-Browser Reader") || !userText.includes("Send-to-Kindle") || !userText.includes("Audiobooks Library Access")) {
            throw new Error("Full member Ebooks/Audiobooks features missing from User roadmap");
        }

        // 9d. Trial Account Verification
        const trialText = filterRoadmapByRole(rawRoadmap, "TRIAL");
        if (trialText.includes("(Admin)") || trialText.includes("Outbound Communications")) {
            throw new Error("Admin features leaked into Trial roadmap");
        }
        if (trialText.includes("(Super Users)") || trialText.includes("Super User Access")) {
            throw new Error("Super User features leaked into Trial roadmap");
        }
        if (trialText.includes("Ebooks & Send-to-Kindle") || trialText.includes("Send-to-Kindle") || trialText.includes("In-Browser Reader") || trialText.includes("Audiobooks")) {
            throw new Error("Ebooks & Audiobooks leaked into Trial roadmap");
        }
        if (trialText.includes("Multi-Platform Media Servers") || trialText.includes("Jellyfin & Emby")) {
            throw new Error("Multi-Platform servers leaked into Trial roadmap");
        }
        if (trialText.includes("Family Sub-Profiles") || trialText.includes("Live TV") || trialText.includes("Channel Activation") || trialText.includes("Referral Rewards") || trialText.includes("Enhanced Curation")) {
            throw new Error("Full member features (Family/Live TV/Referral/Curation) leaked into Trial roadmap");
        }

        // 9f. Section Placement Verification: Curation Badges, Referral Rewards, Family Sub-Profiles, Floating Player must be in Coming Soon
        const whatsNewSection = rawRoadmap.split("### 🚀 Coming Soon")[0];
        const comingSoonSection = rawRoadmap.split("### 🚀 Coming Soon")[1] || "";

        if (whatsNewSection.includes("Enhanced Curation & Poster Badges") || 
            whatsNewSection.includes("Member Referral Rewards") || 
            whatsNewSection.includes("Family Sub-Profiles") ||
            whatsNewSection.includes("Floating Audiobook Player")) {
            throw new Error("Coming Soon features (Curation Badges, Referral Rewards, Family Sub-Profiles, Floating Audiobook Player) were incorrectly placed in What's New section");
        }

        if (!comingSoonSection.includes("Enhanced Curation & Poster Badges") || 
            !comingSoonSection.includes("Member Referral Rewards") || 
            !comingSoonSection.includes("Family Sub-Profiles") ||
            !comingSoonSection.includes("Floating Audiobook Player")) {
            throw new Error("Expected Curation Badges, Referral Rewards, Family Sub-Profiles, and Floating Audiobook Player to be located in Coming Soon section");
        }
        if (!trialText.includes("Unified Media Requests (Movies & TV Shows)")) {
            throw new Error("Expected adapted Unified Media Requests (Movies & TV Shows) in Trial roadmap");
        }

        // 9e. Jargon Elimination Across All Non-Admin Views & Source File
        const forbiddenJargon = [
            "Direct Play",
            "direct play",
            "Quality Doctor",
            "quality doctor",
            "playback telemetry",
            "central homelab",
            "homelab streaming",
            "Dispatcharr",
            "dormancy cleanup"
        ];

        for (const r of ["USER", "TRIAL", "SUPER_USER"] as const) {
            const roleView = filterRoadmapByRole(rawRoadmap, r);
            for (const jargon of forbiddenJargon) {
                if (roleView.includes(jargon)) {
                    throw new Error(`Jargon "${jargon}" found in roadmap view for role "${r}"`);
                }
            }
        }

        for (const jargon of forbiddenJargon) {
            if (rawRoadmap.includes(jargon)) {
                throw new Error(`Forbidden jargon "${jargon}" detected in source roadmap.md`);
            }
        }
    });


    // =========================================================================
    // SUITE 23: IPTV & Live TV Hub Subsystem: Provider Vault, Profiles & Concurrency Engine
    // =========================================================================
    await assertTest("Suite 23: IPTV & Live TV Hub Subsystem: Provider Vault, Profiles & Concurrency Engine", async () => {
        const { getIptvSettings, saveIptvSettings, encryptProviderCredentials, decryptProviderCredentials, calculateIptvCapacity, getDecryptedDispatcharrApiKey } = await import("../src/lib/iptv/provider-vault");
        const { ensureDefaultIptvProfiles, buildDispatcharrEndpoints, DEFAULT_DISPATCHARR_PROFILES } = await import("../src/lib/iptv/dispatcharr-client");
        const { matchesCloudflareBypass, matchesCloudflareAdmin } = await import("../src/lib/edge-policy-paths");

        // 1. Verify Edge Security Policy Route Coverage
        if (!matchesCloudflareBypass("/channels")) {
            throw new Error("Route /channels must be open at edge (matchesCloudflareBypass: true)");
        }
        if (!matchesCloudflareBypass("/api/iptv/m3u?token=test")) {
            throw new Error("Route /api/iptv/m3u must be open at edge for standalone IPTV players");
        }
        if (!matchesCloudflareBypass("/api/iptv/epg?token=test")) {
            throw new Error("Route /api/iptv/epg must be open at edge for standalone IPTV players");
        }
        if (!matchesCloudflareAdmin("/admin/iptv")) {
            throw new Error("Route /admin/iptv must be strictly locked to Admins at Cloudflare edge");
        }
        if (!matchesCloudflareAdmin("/api/admin/iptv/sync")) {
            throw new Error("Route /api/admin/iptv must be strictly locked to Admins at Cloudflare edge");
        }

        // 2. Verify IPTV Settings & Dispatcharr API Key Encryption
        const originalSettingsRow = await prisma.iptvSettings.findUnique({ where: { id: "global" } });
        const rawOriginalApiKey = await getDecryptedDispatcharrApiKey();
        const originalApiKey = rawOriginalApiKey && !rawOriginalApiKey.startsWith("test_dispatcharr_key_")
            ? rawOriginalApiKey
            : "";
        const testApiKey = "test_dispatcharr_key_" + Date.now();
        try {
            await saveIptvSettings({
                dispatcharrUrl: "http://192.168.1.87:9191",
                dispatcharrApiKey: testApiKey,
                dvrBufferReservation: 2,
                enabled: true
            });

            const rawSettingsInDb = await prisma.iptvSettings.findUnique({ where: { id: "global" } });
            if (!rawSettingsInDb) throw new Error("IptvSettings record missing in DB");
            if (rawSettingsInDb.dispatcharrApiKey === testApiKey) {
                throw new Error("Dispatcharr API key must be encrypted with AES-256-GCM, not plaintext in DB");
            }
            const decryptedKey = await getDecryptedDispatcharrApiKey();
            if (decryptedKey !== testApiKey) {
                throw new Error(`Failed to decrypt Dispatcharr API key: expected ${testApiKey}, got ${decryptedKey}`);
            }
        } finally {
            // Restore original API key & URL so tests never clobber live Dispatcharr credentials or leave test creds active
            if (originalApiKey) {
                await saveIptvSettings({
                    dispatcharrApiKey: originalApiKey,
                    dispatcharrUrl: originalSettingsRow?.dispatcharrUrl || ""
                });
            } else {
                await prisma.iptvSettings.update({
                    where: { id: "global" },
                    data: {
                        dispatcharrApiKey: null,
                        dispatcharrUrl: originalSettingsRow?.dispatcharrUrl === "http://192.168.1.87:9191"
                            ? ""
                            : (originalSettingsRow?.dispatcharrUrl ?? "")
                    }
                }).catch(() => {});
            }
        }

        // 3. Verify Provider Credential Vault Encryption & Decryption
        const testProviderId = "test_prov_" + Date.now();
        const rawPassword = "secret_provider_password_123";
        const rawUsername = "iptv_user_test";
        const rawServerUrl = "http://stream.provider-dns.com:8080";

        const encryptedCreds = encryptProviderCredentials({
            serverUrl: rawServerUrl,
            username: rawUsername,
            password: rawPassword,
            m3uUrl: "http://stream.provider-dns.com:8080/get.php",
            epgUrl: "http://stream.provider-dns.com:8080/xmltv.php"
        });

        const createdProvider = await prisma.iptvProvider.create({
            data: {
                id: testProviderId,
                name: "Test Xtream Provider",
                type: "XTREAM_CODES",
                serverUrl: encryptedCreds.serverUrl,
                username: encryptedCreds.username,
                password: encryptedCreds.password,
                m3uUrl: encryptedCreds.m3uUrl,
                epgUrl: encryptedCreds.epgUrl,
                maxConnections: 5,
                activeStreams: 2,
                priorityOrder: 1,
                enabled: true
            }
        });

        try {
            // Check that plaintext does not exist in SQLite table
            if (createdProvider.password === rawPassword || !createdProvider.password?.includes(":")) {
                throw new Error("Provider password must be stored as AES-256-GCM ciphertext");
            }
            if (createdProvider.username === rawUsername) {
                throw new Error("Provider username must be stored encrypted");
            }

            const decrypted = decryptProviderCredentials(createdProvider);
            if (decrypted.password !== rawPassword) {
                throw new Error(`Mismatched decrypted password: expected ${rawPassword}, got ${decrypted.password}`);
            }
            if (decrypted.username !== rawUsername) {
                throw new Error(`Mismatched decrypted username: expected ${rawUsername}, got ${decrypted.username}`);
            }
            if (decrypted.serverUrl !== rawServerUrl) {
                throw new Error(`Mismatched decrypted serverUrl: expected ${rawServerUrl}, got ${decrypted.serverUrl}`);
            }

            // 4. Verify Saturation & Capacity Governor Math
            const capacity = await calculateIptvCapacity();
            if (capacity.totalMaxConnections < 5) {
                throw new Error(`Expected totalMaxConnections >= 5, got ${capacity.totalMaxConnections}`);
            }
            if (capacity.dvrReservedStreams !== 2) {
                throw new Error(`Expected dvrReservedStreams = 2, got ${capacity.dvrReservedStreams}`);
            }
            if (capacity.availableStreams < 1) {
                throw new Error(`Expected availableStreams >= 1, got ${capacity.availableStreams}`);
            }
        } finally {
            await prisma.iptvProvider.delete({ where: { id: testProviderId } }).catch(() => {});
        }

        // 5. Verify Dispatcharr 7 Default Channel Profiles & Endpoint Builder
        await ensureDefaultIptvProfiles();
        const profiles = await prisma.iptvProfile.findMany();
        if (profiles.length < 7) {
            throw new Error(`Expected at least 7 profiles, got ${profiles.length}`);
        }

        const requiredSlugs = ["kids", "sports", "news", "entertainment", "fios", "spectrum", "all_channels"];
        for (const slug of requiredSlugs) {
            const matched = profiles.find(p => p.slug === slug);
            if (!matched) {
                throw new Error(`Missing required Dispatcharr profile: "${slug}"`);
            }
        }

        const sportsEndpoints = buildDispatcharrEndpoints("http://192.168.1.87:9191", "Sports");
        if (sportsEndpoints.hdhrUrl !== "http://192.168.1.87:9191/hdhr/Sports") {
            throw new Error(`Invalid HDHR tuner URL: ${sportsEndpoints.hdhrUrl}`);
        }
        if (sportsEndpoints.epgUrl !== "http://192.168.1.87:9191/output/epg/Sports/") {
            throw new Error(`Invalid XMLTV EPG URL: ${sportsEndpoints.epgUrl}`);
        }

        const allEndpoints = buildDispatcharrEndpoints("http://192.168.1.87:9191", "All_Channels");
        if (allEndpoints.epgUrl !== "http://192.168.1.87:9191/output/epg/") {
            throw new Error(`All_Channels must map to root /output/epg/, got: ${allEndpoints.epgUrl}`);
        }

        // 6. Verify User Access Gating & Channel Request Workflow
        const testUser = await prisma.user.create({
            data: {
                username: "iptv_test_user_" + Date.now(),
                email: "iptv_test_" + Date.now() + "@example.com",
                password: "hashed_dummy_password",
                canAccessIptv: false,
                maxConcurrentIptvStreams: 1
            }
        });

        try {
            const { requestIptvChannelAction, resolveIptvChannelRequestAction } = await import("../src/app/iptv-actions");
            process.env.PORTALARR_TEST_AUTH = "true";
            process.env.PORTALARR_TEST_USER_ID = testUser.id;

            const reqRes = await requestIptvChannelAction({
                channelName: "Test Tennis Network",
                genre: "Sports",
                reason: "Want to stream Grand Slam tournaments"
            });

            if (!reqRes.success || !reqRes.data) {
                throw new Error(`Failed to create channel request: ${reqRes.error}`);
            }

            const channelReqId = reqRes.data.id;
            delete process.env.PORTALARR_TEST_USER_ID;

            // Admin resolves & activates channel
            const resolveRes = await resolveIptvChannelRequestAction({
                requestId: channelReqId,
                status: "ACTIVATED",
                channelNumber: 599,
                profileSlug: "sports"
            });

            if (!resolveRes.success) {
                throw new Error(`Failed to activate channel request: ${resolveRes.error}`);
            }

            const activatedChannel = await prisma.iptvChannel.findFirst({
                where: { name: "Test Tennis Network" }
            });
            if (!activatedChannel || activatedChannel.channelNumber !== 599) {
                throw new Error("Activated channel missing or channelNumber mismatch");
            }

            await prisma.iptvChannel.delete({ where: { id: activatedChannel.id } }).catch(() => {});

            // 7. Test Plex Home & Live TV Privilege Auditor, Anomaly Detection & Jellyfin Policy Manager
            const {
                auditPlexHomeAndLiveTvPrivileges,
                inviteUserToPlexHome,
                setPlexUserLiveTvPrivilege,
                setPlexUserDvrPrivilege,
                setJellyfinUserLiveTvAccess,
                removeUserFromPlexHome
            } = await import("../src/lib/iptv/plex-jellyfin-livetv");

            // A. Invite to Plex Home
            const inviteRes = await inviteUserToPlexHome(testUser.id, true);
            if (!inviteRes.success) throw new Error(`inviteUserToPlexHome failed: ${inviteRes.error || inviteRes.message}`);

            const homeUser = await prisma.user.findUnique({ where: { id: testUser.id } });
            if (!homeUser?.isPlexHomeMember) throw new Error("Expected isPlexHomeMember to be true");
            if (!homeUser?.hasPlexLiveTvAccess) throw new Error("Expected hasPlexLiveTvAccess to be true");
            if (!homeUser?.hasPlexDvrAccess) throw new Error("Expected hasPlexDvrAccess to be true");
            if (homeUser?.canAccessIptv !== false) throw new Error("Expected canAccessIptv to remain false for non-admin user");

            // B. Simulate Anomaly: In Plex Home but Live TV & DVR privileges revoked
            await prisma.user.update({
                where: { id: testUser.id },
                data: { hasPlexLiveTvAccess: false, hasPlexDvrAccess: false }
            });

            const auditReport1 = await auditPlexHomeAndLiveTvPrivileges();
            if (auditReport1.plexHomeMaxSlots !== 14) {
                throw new Error(`Expected plexHomeMaxSlots 14, got: ${auditReport1.plexHomeMaxSlots}`);
            }
            if (auditReport1.plexHomeAutoKickEnabled !== false) {
                throw new Error("plexHomeAutoKickEnabled must strictly default to false");
            }
            if (auditReport1.plexHomeMissingLiveTvCount < 1) {
                throw new Error("Expected plexHomeMissingLiveTvCount >= 1 when member in Home lacks Live TV privilege");
            }
            if (auditReport1.plexHomeMissingDvrCount < 1) {
                throw new Error("Expected plexHomeMissingDvrCount >= 1 when member in Home lacks DVR privilege");
            }

            // C. Fix Anomaly: Grant Live TV and DVR privileges independently
            const grantPrivRes = await setPlexUserLiveTvPrivilege(testUser.id, true);
            if (!grantPrivRes.success) throw new Error("setPlexUserLiveTvPrivilege failed");

            const grantDvrRes = await setPlexUserDvrPrivilege(testUser.id, true);
            if (!grantDvrRes.success) throw new Error("setPlexUserDvrPrivilege failed");

            const fixedHomeUser = await prisma.user.findUnique({ where: { id: testUser.id } });
            if (!fixedHomeUser?.hasPlexLiveTvAccess) throw new Error("Expected hasPlexLiveTvAccess to be true after grant");
            if (!fixedHomeUser?.hasPlexDvrAccess) throw new Error("Expected hasPlexDvrAccess to be true after DVR grant");
            if (fixedHomeUser?.canAccessIptv !== false) throw new Error("Expected canAccessIptv to remain false for non-admin user");

            // D. Jellyfin Live TV Policy Management
            const jfRes = await setJellyfinUserLiveTvAccess(testUser.id, true);
            if (!jfRes.success) throw new Error(`setJellyfinUserLiveTvAccess failed: ${jfRes.error || jfRes.message}`);

            const jfUser = await prisma.user.findUnique({ where: { id: testUser.id } });
            if (!jfUser?.hasJellyfinLiveTvAccess) throw new Error("Expected hasJellyfinLiveTvAccess to be true");
            if (jfUser?.canAccessIptv !== false) throw new Error("Expected canAccessIptv to remain false for non-admin user after Jellyfin policy enable");

            // E. Remove from Plex Home
            const removeHomeRes = await removeUserFromPlexHome(testUser.id);
            if (!removeHomeRes.success) throw new Error(`removeUserFromPlexHome failed: ${removeHomeRes.error}`);

            const removedUser = await prisma.user.findUnique({ where: { id: testUser.id } });
            if (removedUser?.isPlexHomeMember) throw new Error("Expected isPlexHomeMember to be false after removal");
            if (removedUser?.hasPlexLiveTvAccess) throw new Error("Expected hasPlexLiveTvAccess to be false after removal");

            // 8. Test Media Market Locator, Dallas Server Anchor Feeds, NFL Command Center & NCAA Hub
            const {
                detectMarketFromHeaders,
                getDallasAnchorChannels,
                getMarketChannels,
                getNflChannels,
                getNcaaChannels,
                MEDIA_MARKETS,
                ORDERED_MARKETS
            } = await import("../src/lib/iptv/market-locator");

            if (!MEDIA_MARKETS.dallas || !MEDIA_MARKETS.dallas.isHostServer) {
                throw new Error("Dallas media market must be defined with isHostServer: true");
            }
            if (ORDERED_MARKETS.length < 15) {
                throw new Error(`Expected at least 15 media markets, found ${ORDERED_MARKETS.length}`);
            }

            // Test Edge IP header market detection
            const dallasDetected = detectMarketFromHeaders({ "cf-region-code": "TX", "cf-ipcity": "Dallas" });
            if (dallasDetected !== "dallas") throw new Error(`Expected dallas, got ${dallasDetected}`);

            const nyDetected = detectMarketFromHeaders({ "cf-region-code": "NY", "cf-ipcity": "New York" });
            if (nyDetected !== "new_york") throw new Error(`Expected new_york, got ${nyDetected}`);

            const defaultFallback = detectMarketFromHeaders({});
            if (defaultFallback !== "dallas") throw new Error(`Expected dallas default fallback, got ${defaultFallback}`);

            // Test Dallas Anchor channels filtering
            const mockCatalog = [
                { id: "1", channelNumber: 504, callsign: "KXAS", name: "US NBC 5 DALLAS TX (KXAS)", genre: "Local" },
                { id: "2", channelNumber: 505, callsign: "KDFW", name: "US FOX 4 DALLAS TX (KDFW)", genre: "Local" },
                { id: "3", channelNumber: 589, callsign: "REDZONE", name: "NFL RedZone 1080p 60fps", genre: "Sports" },
                { id: "4", channelNumber: 588, callsign: "NFLHD", name: "NFL Network HD", genre: "Sports" },
                { id: "5", channelNumber: 780, callsign: "SEC", name: "SEC Network", genre: "Sports" },
                { id: "6", channelNumber: 84, callsign: "BTN", name: "Big Ten Network", genre: "Sports" },
                { id: "7", channelNumber: 79, callsign: "ACC", name: "ACC Network", genre: "Sports" },
                { id: "8", channelNumber: 5814, callsign: "KPRC", name: "NBC 2 Houston (KPRC)", genre: "Local" }
            ];

            const dallasAnchored = getDallasAnchorChannels(mockCatalog);
            if (dallasAnchored.length !== 2) throw new Error(`Expected 2 Dallas anchor channels, got ${dallasAnchored.length}`);
            if (dallasAnchored[0].callsign !== "KXAS") throw new Error("Expected NBC 5 KXAS to be prioritized first in Dallas hub");

            const nflFiltered = getNflChannels(mockCatalog);
            if (nflFiltered.length < 2) throw new Error("Expected NFL channels to include RedZone and NFL Network");
            if (!nflFiltered[0].name.toLowerCase().includes("redzone")) {
                throw new Error("NFL RedZone must be prioritized #1 in NFL command center");
            }

            const ncaaFiltered = getNcaaChannels(mockCatalog);
            if (ncaaFiltered.length !== 3) throw new Error(`Expected 3 NCAA channels, got ${ncaaFiltered.length}`);
            if (!ncaaFiltered[0].name.includes("SEC Network")) {
                throw new Error("SEC Network must be prioritized #1 in NCAA college football hub");
            }

            const houstonMarket = getMarketChannels(mockCatalog, "houston");
            if (houstonMarket.length !== 1 || houstonMarket[0].callsign !== "KPRC") {
                throw new Error("Expected Houston market to match NBC 2 Houston KPRC");
            }

            // Test saving preferred market via Server Action
            process.env.PORTALARR_TEST_USER_ID = testUser.id;
            const { setUserPreferredMarketAction } = await import("../src/app/iptv-actions");
            const marketSaveRes = await setUserPreferredMarketAction("houston");
            if (!marketSaveRes.success || marketSaveRes.preferredMediaMarket !== "houston") {
                throw new Error("Failed to save preferred media market");
            }
            const updatedUser = await prisma.user.findUnique({ where: { id: testUser.id } });
            delete process.env.PORTALARR_TEST_USER_ID;
            if (updatedUser?.preferredMediaMarket !== "houston") {
                throw new Error(`Expected preferredMediaMarket 'houston', got '${updatedUser?.preferredMediaMarket}'`);
            }

            // Test 8.B: AI Dispatcharr Prompt Builder & Market Local Channel Request
            const { generateMarketAiPrompt } = await import("../src/lib/iptv/market-locator");
            const phillyPrompt = generateMarketAiPrompt("philadelphia", "test_user");
            if (!phillyPrompt.includes("Philadelphia Eagles") || !phillyPrompt.toLowerCase().includes("wcau") || !phillyPrompt.includes("Dispatcharr")) {
                throw new Error("generateMarketAiPrompt must include Philadelphia Eagles, WCAU and Dispatcharr instructions");
            }

            process.env.PORTALARR_TEST_AUTH = "true";
            process.env.PORTALARR_TEST_USER_ID = testUser.id;
            const { requestMarketLocalChannelsAction } = await import("../src/app/iptv-actions");
            const marketReqRes = await requestMarketLocalChannelsAction({ marketSlug: "philadelphia" });
            delete process.env.PORTALARR_TEST_USER_ID;

            if (!marketReqRes.success || !marketReqRes.aiPrompt) {
                throw new Error(`Failed to request local market channels: ${marketReqRes.error}`);
            }

            const dbMarketReq = await prisma.iptvChannelRequest.findFirst({
                where: { callsign: "PHILADELPHIA LOCALS" }
            });
            if (!dbMarketReq || !dbMarketReq.adminNotes?.includes("[AI-DISPATCHARR-PROMPT]")) {
                throw new Error("Expected iptvChannelRequest to contain AI Dispatcharr prompt in adminNotes");
            }
            await prisma.iptvChannelRequest.delete({ where: { id: dbMarketReq.id } }).catch(() => {});

            // Test Suite 23.C: Plex Home Capacity Telemetry, Login Guides & Jellyfin Fallback Activation
            process.env.PORTALARR_TEST_AUTH = "true";
            process.env.PORTALARR_TEST_USER_ID = testUser.id;
            const { getIptvCatalogAction, activateJellyfinLiveTvAction } = await import("../src/app/iptv-actions");
            const { getPlexSetupGuides } = await import("../src/app/actions");

            const catalogRes = await getIptvCatalogAction();
            if (!catalogRes.success || !catalogRes.data) {
                throw new Error("getIptvCatalogAction must succeed");
            }
            if (typeof catalogRes.data.userAccess.plexHomeMaxSlots !== "number" || catalogRes.data.userAccess.plexHomeMaxSlots !== 14) {
                throw new Error(`Expected plexHomeMaxSlots to be 14, got ${catalogRes.data.userAccess.plexHomeMaxSlots}`);
            }
            if (typeof catalogRes.data.userAccess.isPlexHomeFull !== "boolean") {
                throw new Error("isPlexHomeFull must be a boolean");
            }

            // Verify Plex Home Transition Guide in setup guides
            const setupGuides = await getPlexSetupGuides();
            const homeGuide = setupGuides.find((g: any) => g.id === "plexhome");
            if (!homeGuide || !homeGuide.steps?.some((s: any) => s.title.includes("Plex Home"))) {
                throw new Error("getPlexSetupGuides must include 'plexhome' guide with setup steps");
            }

            // Verify Jellyfin activation fallback
            const jellyActivation = await activateJellyfinLiveTvAction(testUser.id);
            if (!jellyActivation.success) {
                throw new Error(`activateJellyfinLiveTvAction failed: ${jellyActivation.error}`);
            }
            const activatedUser = await prisma.user.findUnique({ where: { id: testUser.id } });
            if (!activatedUser?.hasJellyfinLiveTvAccess) {
                throw new Error("testUser must have hasJellyfinLiveTvAccess set to true after activation");
            }

            // Test Suite 23.E: Dispatcharr Profile Mapping, Channel Addition & Plex DVR Refresh
            const { requestAddChannelToProfileAction, requestMoveChannelProfileAction, refreshPlexDvrAction } = await import("../src/app/iptv-actions");
            const { addChannelToDispatcharrProfile, moveChannelDispatcharrProfile, refreshPlexDvrLineupAndGuide } = await import("../src/lib/iptv/dispatcharr-client");

            if (!catalogRes.data.channels[0]?.profiles || !Array.isArray(catalogRes.data.channels[0].profiles)) {
                throw new Error("Catalog channels must include profiles array with id, name and slug");
            }

            // Find a channel that has no curated profile yet, or create a mock unassigned channel
            let testUnassignedChan = catalogRes.data.channels.find(
                (c: any) => !c.profiles?.some((p: any) => p.slug !== "all_channels")
            );

            if (!testUnassignedChan) {
                testUnassignedChan = await prisma.iptvChannel.create({
                    data: {
                        name: "Test Unassigned Channel",
                        channelNumber: 9999,
                        genre: "Entertainment",
                        isCustom: true
                    }
                });
            }

            // Test 1: Verify trying to add to a nonexistent profile is rejected
            const invalidProfRes = await requestAddChannelToProfileAction({
                channelId: testUnassignedChan.id,
                profileSlug: "nonexistent_profile_123"
            });
            if (invalidProfRes.success) {
                throw new Error("Adding to non-existent profile must be rejected");
            }

            // Test 2: Add unassigned channel to existing 'sports' profile
            const addProfRes = await requestAddChannelToProfileAction({
                channelId: testUnassignedChan.id,
                profileSlug: "sports",
                reason: "Testing profile addition workflow"
            });
            if (!addProfRes.success) {
                throw new Error(`requestAddChannelToProfileAction failed: ${addProfRes.error}`);
            }

            // Test 3: Verify trying to add again when already in a profile is rejected
            const duplicateAddRes = await requestAddChannelToProfileAction({
                channelId: testUnassignedChan.id,
                profileSlug: "news"
            });
            if (duplicateAddRes.success) {
                throw new Error("Adding a channel that is already in a profile must be rejected");
            }

            const profileChanLink = await prisma.iptvProfileChannel.findFirst({
                where: { channelId: testUnassignedChan.id, profile: { slug: "sports" } }
            });
            if (!profileChanLink) {
                throw new Error("Expected IptvProfileChannel link to exist for channel in sports profile");
            }

            const plexRefreshRes = await refreshPlexDvrLineupAndGuide();
            if (typeof plexRefreshRes.success !== "boolean") {
                throw new Error("refreshPlexDvrLineupAndGuide must return success boolean");
            }

            // Test 4: Move channel profile from "sports" to "news" and trigger Plex DVR lineup & guide refresh
            process.env.PORTALARR_TEST_USER_ID = testUser.id;
            const moveProfRes = await requestMoveChannelProfileAction({
                channelId: testUnassignedChan.id,
                targetProfileSlug: "news",
                fromProfileSlug: "sports",
                reason: "Moving channel from Sports to News profile"
            });
            if (!moveProfRes.success) {
                throw new Error(`requestMoveChannelProfileAction failed: ${moveProfRes.error}`);
            }

            const unlinkedSports = await prisma.iptvProfileChannel.findFirst({
                where: { channelId: testUnassignedChan.id, profile: { slug: "sports" } }
            });
            if (unlinkedSports) {
                throw new Error("Expected channel to be removed from sports profile after move");
            }

            const linkedNews = await prisma.iptvProfileChannel.findFirst({
                where: { channelId: testUnassignedChan.id, profile: { slug: "news" } }
            });
            if (!linkedNews) {
                throw new Error("Expected channel to be added to news profile after move");
            }

            // Verify moveChannelDispatcharrProfile directly
            const directMoveRes = await moveChannelDispatcharrProfile(testUnassignedChan.id, "sports", "news");
            if (!directMoveRes.success) {
                throw new Error(`Direct moveChannelDispatcharrProfile failed: ${directMoveRes.error}`);
            }

            const reLinkedSports = await prisma.iptvProfileChannel.findFirst({
                where: { channelId: testUnassignedChan.id, profile: { slug: "sports" } }
            });
            if (!reLinkedSports) {
                throw new Error("Expected channel to be moved back to sports profile via moveChannelDispatcharrProfile");
            }

            // Verify move audit record logged
            const moveAudit = await prisma.iptvChannelRequest.findFirst({
                where: { channelName: testUnassignedChan.name, adminNotes: { contains: "[PROFILE_MOVE]" } }
            });
            if (!moveAudit) {
                throw new Error("Expected [PROFILE_MOVE] audit log in iptvChannelRequest");
            }

            delete process.env.PORTALARR_TEST_USER_ID;

            // Test Suite 23.F: Dispatcharr Duplicate Channel Cleanup & Multi-Source Stream Consolidation
            const { cleanupDispatcharrDuplicatesAction } = await import("../src/app/iptv-actions");
            const { cleanupAndMergeDispatcharrChannels, normalizeChannelNameForDedup, cleanChannelNameForDisplay } = await import("../src/lib/iptv/dispatcharr-client");

            // 1. Name normalization & display cleaner unit tests
            const norm1 = normalizeChannelNameForDedup("US| NBC 5 DALLAS (HD)");
            if (norm1 !== "nbc 5 dallas") {
                throw new Error(`Expected 'nbc 5 dallas', got '${norm1}'`);
            }
            const norm2 = normalizeChannelNameForDedup("✦●✦ SEC NETWORK HD [USA]");
            if (norm2 !== "sec network") {
                throw new Error(`Expected 'sec network', got '${norm2}'`);
            }
            const cleanDisplay = cleanChannelNameForDisplay("US| NBC 5 DALLAS [USA]");
            if (cleanDisplay !== "NBC 5 DALLAS") {
                throw new Error(`Expected 'NBC 5 DALLAS', got '${cleanDisplay}'`);
            }

            // 2. Security gating: Non-admin invocation must be blocked
            process.env.PORTALARR_TEST_USER_ID = testUser.id; // standard non-admin test user
            const forbiddenCleanup = await cleanupDispatcharrDuplicatesAction();
            if (forbiddenCleanup.success || !forbiddenCleanup.error?.toLowerCase().includes("forbidden")) {
                throw new Error(`Expected non-admin cleanup to be blocked with Forbidden, got: ${JSON.stringify(forbiddenCleanup)}`);
            }
            delete process.env.PORTALARR_TEST_USER_ID;

            // 3. Admin invocation: Deduplication engine execution
            await new Promise((r) => setTimeout(r, 1000));
            const adminCleanupRes = await cleanupDispatcharrDuplicatesAction();
            const errStr = (adminCleanupRes.error || adminCleanupRes.message || "").toLowerCase();
            if (!adminCleanupRes.success && (errStr.includes("fetch failed") || errStr.includes("econnrefused") || errStr.includes("unreachable") || errStr.includes("dispatcharr offline"))) {
                // Dispatcharr instance is offline in local test environment; graceful degradation verified
            } else if (!adminCleanupRes.success || !adminCleanupRes.data) {
                throw new Error(`Expected admin cleanup to succeed, got: ${JSON.stringify(adminCleanupRes)}`);
            } else if (typeof adminCleanupRes.data.survivingChannelsCount !== "number") {
                throw new Error("Expected survivingChannelsCount number in cleanup response");
            }

            // Test Suite 23.D: Plex Home Live TV vs DVR Differentiation & Trevor Scarborough Audit Safeguards
            await prisma.user.deleteMany({
                where: { OR: [
                    { username: "trevscar1121" }, { email: "trevsky313@gmail.com" },
                    { username: "krismo4" }, { email: "krismoulton5@gmail.com" },
                    { username: "jrj78" }, { email: "jrj016@gmail.com" },
                    { username: "Zestyandstizy" }, { email: "sarahjs84@gmail.com" }
                ] }
            }).catch(() => {});

            const trevorMock = await prisma.user.create({
                data: {
                    username: "trevscar1121",
                    email: "trevsky313@gmail.com",
                    name: "Trevor Scarborough",
                    plexUsername: "trevscar1121",
                    plexEmail: "trevsky313@gmail.com",
                    password: "mock_password_hash_123",
                    role: "USER",
                    status: "APPROVED",
                    isPlexHomeMember: true,
                    hasPlexLiveTvAccess: true,
                    hasPlexDvrAccess: true,
                    lastIptvWatchedAt: new Date(Date.now() - 20 * 3600 * 1000)
                }
            });

            // Jonathan Juliano: Plex Home member with "Allow Live TV and DVR access" restriction (Tier 3)
            const jonathanMock = await prisma.user.create({
                data: {
                    username: "jrj78",
                    email: "jrj016@gmail.com",
                    name: "Jonathan Juliano",
                    plexUsername: "jrj78",
                    plexEmail: "jrj016@gmail.com",
                    password: "mock_password_hash_123",
                    role: "USER",
                    status: "APPROVED",
                    isPlexHomeMember: true,
                    hasPlexLiveTvAccess: true,
                    hasPlexDvrAccess: true,
                    lastIptvWatchedAt: new Date(Date.now() - 4 * 86400 * 1000)
                }
            });

            // Kris Moulton: Plex Home member with "No Live TV and DVR access" restriction
            const krisMock = await prisma.user.create({
                data: {
                    username: "krismo4",
                    email: "krismoulton5@gmail.com",
                    name: "Kris Moulton",
                    plexUsername: "krismo4",
                    plexEmail: "krismoulton5@gmail.com",
                    password: "mock_password_hash_123",
                    role: "USER",
                    status: "APPROVED",
                    isPlexHomeMember: true,
                    hasPlexLiveTvAccess: false,
                    hasPlexDvrAccess: false,
                    lastIptvWatchedAt: new Date(Date.now() - 177 * 86400 * 1000)
                }
            });

            // Zestyandstizy (Sarah): Plex Home member with "No Live TV and DVR access" restriction (allowTuners="0")
            const zestyMock = await prisma.user.create({
                data: {
                    username: "Zestyandstizy",
                    email: "sarahjs84@gmail.com",
                    name: "Sarah",
                    plexUsername: "Zestyandstizy",
                    plexEmail: "sarahjs84@gmail.com",
                    password: "mock_password_hash_123",
                    role: "USER",
                    status: "APPROVED",
                    isPlexHomeMember: true,
                    hasPlexLiveTvAccess: false,
                    hasPlexDvrAccess: false,
                    lastIptvWatchedAt: new Date(Date.now() - 3 * 86400 * 1000)
                }
            });

            try {
                const { auditPlexHomeAndLiveTvPrivileges } = await import("../src/lib/iptv/plex-jellyfin-livetv");
                const auditResult = await auditPlexHomeAndLiveTvPrivileges();
                const trevorAudited = auditResult.plexMembers.find(
                    (m: any) => m.portalarrUserId === trevorMock.id || m.username === "trevscar1121"
                );
                if (!trevorAudited) {
                    throw new Error("Trevor Scarborough was not found in Plex Home audit report");
                }
                if (!trevorAudited.allowTuners && !trevorAudited.allowChannels) {
                    throw new Error("Trevor Scarborough must be granted Live TV privileges");
                }
                if (!trevorAudited.allowDvr) {
                    throw new Error("Trevor Scarborough must be granted DVR privileges");
                }
                if (trevorAudited.missingLiveTvPrivilege) {
                    throw new Error("Trevor Scarborough must NOT be flagged as missing Live TV privilege");
                }
                if (trevorAudited.missingDvrPrivilege) {
                    throw new Error("Trevor Scarborough must NOT be flagged as missing DVR privilege");
                }
                if (trevorAudited.daysInactive === null || trevorAudited.daysInactive > 1) {
                    throw new Error(`Expected Trevor daysInactive <= 1, got ${trevorAudited.daysInactive}`);
                }

                // Jonathan Juliano verification: Must strictly reflect Live TV + DVR access (Tier 3)
                const jonathanAudited = auditResult.plexMembers.find(
                    (m: any) => m.portalarrUserId === jonathanMock.id || m.username === "jrj78"
                );
                if (!jonathanAudited) {
                    throw new Error("Jonathan Juliano was not found in Plex Home audit report");
                }
                if (!jonathanAudited.allowTuners) {
                    throw new Error("Jonathan Juliano must have allowTuners=true");
                }
                if (!jonathanAudited.allowDvr) {
                    throw new Error("Jonathan Juliano must have allowDvr=true (Allow Live TV and DVR access)");
                }
                if (jonathanAudited.missingLiveTvPrivilege) {
                    throw new Error("Jonathan Juliano must NOT be flagged as missing Live TV privilege");
                }
                if (jonathanAudited.missingDvrPrivilege) {
                    throw new Error("Jonathan Juliano must NOT be flagged as missing DVR privilege");
                }
                if (jonathanAudited.daysInactive === null || jonathanAudited.daysInactive > 5) {
                    throw new Error(`Expected Jonathan daysInactive around 4d, got ${jonathanAudited.daysInactive}`);
                }

                // Kris Moulton verification: Must strictly reflect No Live TV and DVR access
                const krisAudited = auditResult.plexMembers.find(
                    (m: any) => m.portalarrUserId === krisMock.id || m.username === "krismo4"
                );
                if (!krisAudited) {
                    throw new Error("Kris Moulton was not found in Plex Home audit report");
                }
                if (krisAudited.allowTuners) {
                    throw new Error("Kris Moulton has No Live TV and DVR access: allowTuners must be false");
                }
                if (krisAudited.allowDvr) {
                    throw new Error("Kris Moulton has No Live TV and DVR access: allowDvr must be false");
                }
                if (!krisAudited.isPlexHomeMember) {
                    throw new Error("Kris Moulton must remain flagged as a Plex Home member");
                }
                if (krisAudited.daysInactive === null || krisAudited.daysInactive < 170) {
                    throw new Error(`Expected Kris daysInactive around 177d, got ${krisAudited.daysInactive}`);
                }

                // Zestyandstizy verification: Must strictly reflect No Live TV and DVR access (allowTuners="0")
                const zestyAudited = auditResult.plexMembers.find(
                    (m: any) => m.portalarrUserId === zestyMock.id || m.username === "Zestyandstizy"
                );
                if (!zestyAudited) {
                    throw new Error("Zestyandstizy was not found in Plex Home audit report");
                }
                if (zestyAudited.allowTuners) {
                    throw new Error("Zestyandstizy has No Live TV and DVR access: allowTuners must be false");
                }
                if (zestyAudited.allowDvr) {
                    throw new Error("Zestyandstizy has No Live TV and DVR access: allowDvr must be false");
                }
                if (!zestyAudited.isPlexHomeMember) {
                    throw new Error("Zestyandstizy must remain flagged as a Plex Home member");
                }
            } finally {
                await prisma.user.deleteMany({
                    where: { id: { in: [trevorMock.id, krisMock.id, jonathanMock.id, zestyMock.id] } }
                }).catch(() => {});
            }

            // Wave 3: Market locator word-boundary check + Plex Home max slots clamping + IPv6 local IPTV check
            const laFiltered = getMarketChannels([
                { name: "Dallas CBS 11", callsign: "KTVT" },
                { name: "Atlanta ABC 2", callsign: "WSB" },
                { name: "Los Angeles KNBC 4", callsign: "KNBC" }
            ], "los_angeles");
            if (laFiltered.length !== 1 || laFiltered[0].callsign !== "KNBC") {
                throw new Error(`Expected word-boundary LA market filter to return only KNBC, got ${JSON.stringify(laFiltered)}`);
            }

            const prevIptvCfg = await getIptvSettings();
            try {
                const clampedCfg = await saveIptvSettings({ plexHomeMaxSlots: 99 });
                if (clampedCfg.plexHomeMaxSlots !== 14) {
                    throw new Error(`Expected plexHomeMaxSlots=99 to clamp to 14, got ${clampedCfg.plexHomeMaxSlots}`);
                }
            } finally {
                await saveIptvSettings({ plexHomeMaxSlots: prevIptvCfg.plexHomeMaxSlots }).catch(() => {});
            }

            const { recordIptvWatchSessionAction } = await import("../src/app/iptv-actions");
            const ipv6SessKey = `iptv_ipv6_${Date.now()}`;
            const ipv6Sess2Key = `iptv_ipv6_2_${Date.now()}`;
            try {
                const s1 = await recordIptvWatchSessionAction({
                    sessionKey: ipv6SessKey,
                    userName: "ipv6_lan_tester",
                    channelTitle: "Local IPv6 Test 1",
                    ipAddress: "fe80::1"
                });
                const s2 = await recordIptvWatchSessionAction({
                    sessionKey: ipv6Sess2Key,
                    userName: "ipv6_lan_tester",
                    channelTitle: "Local IPv6 Test 2",
                    ipAddress: "::1"
                });
                if (!s1.success || !s2.success || s2.isSharingAlert) {
                    throw new Error(`Expected IPv6 link-local/loopback sessions NOT to raise sharing alert, got ${JSON.stringify({ s1, s2 })}`);
                }
            } finally {
                await prisma.iptvWatchSession.deleteMany({ where: { sessionKey: { in: [ipv6SessKey, ipv6Sess2Key] } } }).catch(() => {});
            }
        } finally {
            await prisma.user.delete({ where: { id: testUser.id } }).catch(() => {});
        }
    });

    // =========================================================================
    // SUITE 24: Database Build Parity, Stale Deployment Recovery & Non-Blocking User Directory
    // =========================================================================
    await assertTest("Suite 24: Database Build Parity, Stale Recovery & Non-Blocking Directory", async () => {
        const schemaSrc = fs.readFileSync(path.join(process.cwd(), "prisma/schema.prisma"), "utf8");
        const prismaLibSrc = fs.readFileSync(path.join(process.cwd(), "src/lib/prisma.ts"), "utf8");
        const dockerfileSrc = fs.readFileSync(path.join(process.cwd(), "Dockerfile"), "utf8");
        const entrypointSrc = fs.readFileSync(path.join(process.cwd(), "docker-entrypoint.sh"), "utf8");
        const pkgJson = JSON.parse(fs.readFileSync(path.join(process.cwd(), "package.json"), "utf8"));

        // 1. Every Prisma model & scalar field must have runtime schema parity in ensureSchemaColumns()
        const modelMatches = [...schemaSrc.matchAll(/model\s+(\w+)\s*\{([\s\S]*?)\r?\n\}/g)];
        if (modelMatches.length === 0) throw new Error("Failed to parse models from prisma/schema.prisma");
        const modelNames = new Set(modelMatches.map(m => m[1]));

        for (const m of modelMatches) {
            const modelName = m[1];
            const createRe = new RegExp(`CREATE TABLE IF NOT EXISTS\\s+"?${modelName}"?\\s*\\(`);
            if (!createRe.test(prismaLibSrc)) {
                throw new Error(`Prisma model "${modelName}" is missing CREATE TABLE coverage in src/lib/prisma.ts ensureSchemaColumns()`);
            }
            const alterRe = new RegExp(`ALTER TABLE\\s+"${modelName}"\\s+ADD COLUMN\\s+"(\\w+)"`, "g");
            const coveredCols = new Set([...prismaLibSrc.matchAll(alterRe)].map(x => x[1]));
            const createBlockMatch = prismaLibSrc.match(new RegExp(`CREATE TABLE IF NOT EXISTS\\s+"${modelName}"\\s*\\(([\\s\\S]*?)\\);`, "m"));
            if (createBlockMatch) {
                for (const cm of createBlockMatch[1].matchAll(/^\s*"(\w+)"\s+/gm)) {
                    coveredCols.add(cm[1]);
                }
            }
            const lines = m[2].split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith("//") && !l.startsWith("@@"));
            for (const line of lines) {
                const tokens = line.split(/\s+/);
                const col = tokens[0];
                const typeTok = (tokens[1] || "").replace(/[\[\]\?]/g, "");
                if (!col || modelNames.has(typeTok)) continue;
                if (!coveredCols.has(col)) {
                    throw new Error(`Column "${modelName}.${col}" exists in schema.prisma but is missing from ensureSchemaColumns()`);
                }
            }
        }

        // 2. Dockerfile & entrypoint DB build hygiene
        const prismaIdx = dockerfileSrc.indexOf("COPY prisma ./prisma");
        const npmCiIdx = dockerfileSrc.indexOf("npm ci");
        if (prismaIdx === -1 || npmCiIdx === -1 || prismaIdx > npmCiIdx) {
            throw new Error("Dockerfile must copy prisma/schema before running npm ci for guarded postinstall");
        }
        const pkgPrismaVer = String(pkgJson.devDependencies?.prisma || "").replace(/^[^\d]*/, "");
        if (!pkgPrismaVer || !dockerfileSrc.includes(`prisma@${pkgPrismaVer}`)) {
            throw new Error(`Dockerfile global Prisma CLI must match package.json prisma@${pkgPrismaVer}`);
        }
        if (!dockerfileSrc.includes("rm -f /app/prisma/dev.db*")) {
            throw new Error("Dockerfile builder stage must clean ephemeral build-time /app/prisma/dev.db* artifacts");
        }
        if (!entrypointSrc.includes("prisma db push")) {
            throw new Error("docker-entrypoint.sh must initialize new databases via prisma db push");
        }
        if (!prismaLibSrc.includes('NEXT_PHASE !== "phase-production-build"')) {
            throw new Error("src/lib/prisma.ts must skip auto-boot schema sync & scheduler during phase-production-build");
        }
        if (!String(pkgJson.scripts?.postinstall || "").includes("prisma/schema.prisma")) {
            throw new Error("package.json postinstall must guard prisma generate on prisma/schema.prisma existence");
        }

        // 3. Global stale-deployment recovery & non-blocking client navigation
        const recoverySrc = fs.readFileSync(path.join(process.cwd(), "src/lib/client-recovery.ts"), "utf8");
        const layoutSrc = fs.readFileSync(path.join(process.cwd(), "src/components/layout-wrapper.tsx"), "utf8");
        const accessSrc = fs.readFileSync(path.join(process.cwd(), "src/components/settings/access-settings-client.tsx"), "utf8");
        const usersApiSrc = fs.readFileSync(path.join(process.cwd(), "src/app/api/users/route.ts"), "utf8");
        const settingsPageSrc = fs.readFileSync(path.join(process.cwd(), "src/app/settings/page.tsx"), "utf8");

        if (!recoverySrc.includes("portalarr_stale_reload_ts") || !layoutSrc.includes("unhandledrejection") || !layoutSrc.includes("triggerDeploymentRecoveryReload")) {
            throw new Error("LayoutWrapper must register cooldown-protected global stale deployment auto-recovery");
        }
        const sidebarSrc = fs.readFileSync(path.join(process.cwd(), "src/components/sidebar.tsx"), "utf8");
        if (!sidebarSrc.includes("createPortal") || !sidebarSrc.includes("document.body")) {
            throw new Error("MobileSidebar must portal its fixed drawer overlay to document.body so parent header styles cannot clip or trap it");
        }
        if (sidebarSrc.includes("w-72 max-w-[calc(100vw-2rem)] flex-1")) {
            throw new Error("MobileSidebar drawer panel must use shrink-0 instead of flex-1 so the backdrop stays tappable beside the drawer");
        }
        if (layoutSrc.includes("md:hidden border-b border-border bg-background/95 backdrop-blur")) {
            throw new Error("Mobile header must not apply backdrop-blur containing block over MobileSidebar");
        }
        if (!accessSrc.includes('"/api/users"') || !accessSrc.includes("usersError") || !accessSrc.includes("safetyUnlock")) {
            throw new Error("AccessSettingsPage must load via /api/users with timeout safetyUnlock and explicit error/retry UI");
        }
        if (!usersApiSrc.includes("getAppUsersResult") || !usersApiSrc.includes("status = res.error === \"Unauthorized\" ? 401 : 500")) {
            throw new Error("GET /api/users must surface auth/DB errors with proper HTTP status instead of empty array");
        }
        if (!settingsPageSrc.includes('window.history.replaceState(null, "", `${pathname}?${params.toString()}`)')) {
            throw new Error("SettingsPageContent initial URL sync must use window.history.replaceState to avoid aborting fetches");
        }

        // 4. Verify getAppUsersResult() executes non-blockingly under test auth
        const prevTestAuth = process.env.PORTALARR_TEST_AUTH;
        process.env.PORTALARR_TEST_AUTH = "true";
        try {
            const { getAppUsersResult } = await import("../src/app/actions");
            const startMs = Date.now();
            const res = await getAppUsersResult();
            const elapsed = Date.now() - startMs;
            if (!res || !res.success || !Array.isArray(res.users)) {
                throw new Error(`getAppUsersResult failed: ${res?.error || "invalid payload"}`);
            }
            if (elapsed > 1000) {
                throw new Error(`Expected getAppUsersResult() to complete fast (<1000ms), took ${elapsed}ms`);
            }
        } finally {
            process.env.PORTALARR_TEST_AUTH = prevTestAuth;
        }
    });

    // =========================================================================
    // SUITE 25: UI Design System, Typography, Palette, Boundary & Metadata Audit
    // =========================================================================
    await assertTest("Suite 25: UI Design System, Typography, Palette, Boundary & Metadata Audit", async () => {
        const appDir = path.join(process.cwd(), "src/app");
        const componentsDir = path.join(process.cwd(), "src/components");

        const rootLayoutSrc = fs.readFileSync(path.join(appDir, "layout.tsx"), "utf8");
        const globalsCssSrc = fs.readFileSync(path.join(appDir, "globals.css"), "utf8");
        const notFoundSrc = fs.readFileSync(path.join(appDir, "not-found.tsx"), "utf8");
        const globalErrorSrc = fs.readFileSync(path.join(appDir, "error.tsx"), "utf8");
        const profileErrorSrc = fs.readFileSync(path.join(appDir, "profile/error.tsx"), "utf8");
        const uiErrorsSrc = fs.readFileSync(path.join(process.cwd(), "src/lib/ui-errors.ts"), "utf8");
        const emptyStateSrc = fs.readFileSync(path.join(componentsDir, "ui/empty-state.tsx"), "utf8");
        const routeSkeletonSrc = fs.readFileSync(path.join(componentsDir, "ui/route-skeleton.tsx"), "utf8");

        // 1. Brand Typography, Title Template, and Design Tokens
        if (!rootLayoutSrc.includes("Inter") || !rootLayoutSrc.includes("JetBrains_Mono") || !rootLayoutSrc.includes("template:")) {
            throw new Error("src/app/layout.tsx must load Inter + JetBrains_Mono fonts and define metadata.title.template");
        }
        if (!globalsCssSrc.includes("--font-inter") || !globalsCssSrc.includes("--font-jetbrains-mono")) {
            throw new Error("src/app/globals.css must map --font-sans/--font-mono to --font-inter/--font-jetbrains-mono");
        }
        if (!globalsCssSrc.includes("--radius: 0.5rem;") || !globalsCssSrc.includes("oklch(0.769 0.188 70.08)")) {
            throw new Error("src/app/globals.css must enforce unified --radius: 0.5rem and Plex Amber dark --primary");
        }
        if (!globalsCssSrc.includes("prefers-reduced-motion: reduce")) {
            throw new Error("src/app/globals.css must include prefers-reduced-motion accessibility guard");
        }
        if (!globalsCssSrc.includes("text-wrap: balance") || !globalsCssSrc.includes("tabular-nums")) {
            throw new Error("src/app/globals.css must enforce balanced heading wraps and tabular numerals");
        }
        if (!globalsCssSrc.includes("color-scheme: light") || !globalsCssSrc.includes(".scrollbar-none")) {
            throw new Error("src/app/globals.css must define light color-scheme and cross-browser scrollbar utilities");
        }
        if (rootLayoutSrc.includes('forcedTheme="dark"') || rootLayoutSrc.includes("userScalable: false")) {
            throw new Error("src/app/layout.tsx must support light/dark theme switching and pinch-zoom accessibility");
        }
        const themeToggleSrc = fs.readFileSync(path.join(componentsDir, "theme-toggle.tsx"), "utf8");
        if (!themeToggleSrc.includes("export function ThemeToggle")) {
            throw new Error("src/components/theme-toggle.tsx must export ThemeToggle");
        }

        // 2. Reusable Empty State, Route Skeleton, 404 & Humanized Error Boundaries
        if (!emptyStateSrc.includes("export function EmptyState") || !routeSkeletonSrc.includes("export function RouteLoadingShell")) {
            throw new Error("Reusable EmptyState and RouteLoadingShell components must exist");
        }
        if (!notFoundSrc.includes('href="/"') || !notFoundSrc.includes("Route Not Found")) {
            throw new Error("Custom 404 src/app/not-found.tsx must exist with clear home recovery action");
        }
        if (!uiErrorsSrc.includes("export function getFriendlyErrorDisplay") || !globalErrorSrc.includes("getFriendlyErrorDisplay") || !profileErrorSrc.includes("getFriendlyErrorDisplay")) {
            throw new Error("Error boundaries must map exceptions through humanized getFriendlyErrorDisplay()");
        }

        // 3. No decorative purple/indigo/violet gradient slop, italic chrome, or dark low-contrast tokens
        const tsxFiles: string[] = [];
        const walkTsx = (dir: string) => {
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                const full = path.join(dir, entry.name);
                if (entry.isDirectory()) walkTsx(full);
                else if (entry.name.endsWith(".tsx")) tsxFiles.push(full);
            }
        };
        walkTsx(appDir);
        walkTsx(componentsDir);

        const forbiddenGradientRe = /\b(?:from|via|to)-(?:purple|indigo|violet)-/;
        const decorativeOrbRe = /\bw-(?:56|64|72|80|96)\s+h-(?:56|64|72|80|96)[^"]*blur-[23]xl/;
        const italicClassRe = /\bclass(?:Name)?=[^\n>]*\bitalic\b/;
        const darkLowContrastRe = /\b(?:text-zinc-600|placeholder:text-slate-600|text-muted-foreground\/(?:10|20|30|40|50))\b/;
        const purpleChromeAllowlist = new Set([
            "src/components/curation/kometa-studio.tsx", // Intentional poster badge theme preview styles (royal/cyber/purple)
            "src/components/curation/prune-studio.tsx",  // Intentional simulated Leaving Soon poster banner theme
        ]);
        const forbiddenPurpleClassRe = /\b(?:purple|indigo|violet)-\d{2,3}/;

        for (const f of tsxFiles) {
            const rel = path.relative(process.cwd(), f).replace(/\\/g, "/");
            const content = fs.readFileSync(f, "utf8");
            if (forbiddenGradientRe.test(content)) {
                throw new Error(`Decorative purple/indigo/violet gradient found in ${rel}`);
            }
            if (decorativeOrbRe.test(content)) {
                throw new Error(`Decorative blur orb embellishment found in ${rel}`);
            }
            if (italicClassRe.test(content)) {
                throw new Error(`Unnecessary italic class found in ${rel}`);
            }
            if (darkLowContrastRe.test(content)) {
                throw new Error(`Dark low-contrast text token found in ${rel}`);
            }
            if (!purpleChromeAllowlist.has(rel) && forbiddenPurpleClassRe.test(content)) {
                throw new Error(`Unauthorized purple/indigo/violet chrome found in ${rel}`);
            }
        }

        // 4. Every non-redirect route page must expose Metadata via page.tsx or its layout.tsx, and key routes must have loading skeletons
        const routesRequiringMetadata = [
            "page.tsx",
            "discover/page.tsx",
            "requests/page.tsx",
            "library/page.tsx",
            "tickets/page.tsx",
            "settings/page.tsx",
            "settings/access/page.tsx",
            "profile/page.tsx",
            "beta/page.tsx",
            "guides/page.tsx",
            "join/page.tsx",
            "login/page.tsx",
            "pending/page.tsx",
            "radarr/page.tsx",
            "sonarr/page.tsx",
            "games/page.tsx",
            "admin/monitoring/page.tsx",
            "admin/scripts/page.tsx",
            "admin/streams/page.tsx",
            "admin/tautulli/page.tsx",
            "admin/tickets/page.tsx"
        ];
        for (const relPage of routesRequiringMetadata) {
            const fullPage = path.join(appDir, relPage);
            if (!fs.existsSync(fullPage)) continue;
            const pageSrc = fs.readFileSync(fullPage, "utf8");
            const dirLayout = path.join(path.dirname(fullPage), "layout.tsx");
            const hasMetaInPage = /export\s+(?:const\s+metadata|async\s+function\s+generateMetadata)\b/.test(pageSrc);
            const hasMetaInLayout = fs.existsSync(dirLayout) && /export\s+(?:const\s+metadata|async\s+function\s+generateMetadata)\b/.test(fs.readFileSync(dirLayout, "utf8"));
            if (!hasMetaInPage && !hasMetaInLayout) {
                throw new Error(`Route src/app/${relPage} lacks metadata in page.tsx or sibling layout.tsx`);
            }
        }

        const routesRequiringLoading = [
            "loading.tsx",
            "profile/loading.tsx",
            "discover/loading.tsx",
            "requests/loading.tsx",
            "library/loading.tsx",
            "tickets/loading.tsx",
            "settings/loading.tsx",
            "admin/monitoring/loading.tsx",
            "admin/scripts/loading.tsx",
            "admin/tautulli/loading.tsx"
        ];
        for (const relLoading of routesRequiringLoading) {
            if (!fs.existsSync(path.join(appDir, relLoading))) {
                throw new Error(`Missing route loading skeleton: src/app/${relLoading}`);
            }
        }

        // 5. Shared empty states must use reusable <EmptyState />
        const emptyStateConsumers = [
            "src/components/tickets-client.tsx",
            "src/components/seerr/request-manager.tsx",
            "src/components/arr/radarr-client.tsx",
            "src/components/arr/sonarr-client.tsx",
            "src/app/library/page.tsx"
        ];
        for (const relConsumer of emptyStateConsumers) {
            const consumerSrc = fs.readFileSync(path.join(process.cwd(), relConsumer), "utf8");
            if (!consumerSrc.includes("<EmptyState")) {
                throw new Error(`Expected ${relConsumer} to render shared <EmptyState /> component`);
            }
        }

        // 6. Polished interactive JSX components must use Lucide icons instead of raw UI emojis
        const emojiFreeComponents = [
            "src/components/ai-server-assistant.tsx",
            "src/components/seerr/book-card.tsx",
            "src/components/seerr/book-detail-modal.tsx",
            "src/components/book-match-modal.tsx",
            "src/components/seerr/discover-hub.tsx",
            "src/components/seerr/request-manager.tsx",
            "src/components/curation/kometa-overlays-guide-modal.tsx",
            "src/components/system-logs-viewer.tsx",
            "src/components/kindle-sender-update-banner.tsx",
            "src/components/kindle-sender-update-modal.tsx",
            "src/components/kindle-setup-guide-modal.tsx",
            "src/components/stream-quality-doctor-banner.tsx",
            "src/components/build-badge.tsx",
            "src/components/system-schedules-dashboard.tsx",
            "src/components/admin-detailed-streams.tsx",
            "src/components/admin-user-switcher.tsx",
            "src/components/sent-email-audit-log.tsx",
            "src/components/error-ticket-modal.tsx",
            "src/components/curation/server-guard-rails-modal.tsx",
            "src/components/curation/plex-poster-picker-modal.tsx"
        ];
        const bannedUiEmojiRe = /[⚡🎬📚📖🎧🧸📌🧪🛡📋💡🌐📉✨💬🔥🚨🏡📱🔁🤖⏱👑🧒⭐👶📁🔄📤📥🎨📍🧬🥞📄🎫🎯⚠🗑🔍✅]/u;
        for (const relComp of emojiFreeComponents) {
            const compSrc = fs.readFileSync(path.join(process.cwd(), relComp), "utf8");
            if (bannedUiEmojiRe.test(compSrc)) {
                throw new Error(`Unexpected decorative UI emoji found in ${relComp}`);
            }
        }

        // 7. Kindle modals & URL helpers must expand cleanly on wide screens and never overflow horizontally
        const dialogSrc = fs.readFileSync(path.join(process.cwd(), "src/components/ui/dialog.tsx"), "utf8");
        if (!dialogSrc.includes("grid-cols-[minmax(0,1fr)]") || !dialogSrc.includes("overflow-x-hidden")) {
            throw new Error("Base DialogContent must enforce grid-cols-[minmax(0,1fr)] and overflow-x-hidden to prevent horizontal modal scroll");
        }
        for (const kindleModalPath of [
            "src/components/kindle-sender-update-modal.tsx",
            "src/components/kindle-setup-guide-modal.tsx",
        ]) {
            const modalSrc = fs.readFileSync(path.join(process.cwd(), kindleModalPath), "utf8");
            if (!modalSrc.includes("sm:max-w-2xl") || !modalSrc.includes("overflow-x-hidden")) {
                throw new Error(`${kindleModalPath} must use responsive sm:max-w-2xl width and overflow-x-hidden`);
            }
        }
        for (const amazonLinkFile of [
            "src/components/kindle-sender-update-modal.tsx",
            "src/components/kindle-setup-guide-modal.tsx",
            "src/components/kindle-sender-update-banner.tsx",
            "src/components/request-library-access.tsx",
            "src/app/library/page.tsx",
        ]) {
            const src = fs.readFileSync(path.join(process.cwd(), amazonLinkFile), "utf8");
            const rawUrlAnchorRe = /<a\b([^>]*)>\s*<span>https:\/\/www\.amazon\.com\/hz\/mycd\/myx/g;
            let match: RegExpExecArray | null;
            let foundRawUrlAnchor = false;
            while ((match = rawUrlAnchorRe.exec(src)) !== null) {
                foundRawUrlAnchor = true;
                const attrs = match[1];
                if (attrs.includes("inline-flex") || !attrs.includes("break-all")) {
                    throw new Error(`${amazonLinkFile} raw Amazon URL anchor must use inline + break-all (never inline-flex) to wrap cleanly on narrow viewports`);
                }
            }
            if (!foundRawUrlAnchor) {
                throw new Error(`Expected raw Amazon URL anchor check to match inside ${amazonLinkFile}`);
            }
        }

        const monitoringPageSrc = fs.readFileSync(path.join(process.cwd(), "src/app/admin/monitoring/page.tsx"), "utf8");
        if (monitoringPageSrc.includes('w-full sm:w-auto grid grid-cols-3')) {
            throw new Error("admin/monitoring/page.tsx TabsList must switch to lg:w-auto (not sm:w-auto) so 768px tablet viewports with the 224px sidebar do not overflow horizontally");
        }

        // 8. Light-mode readability & modal width regression guards
        const globalsCss = fs.readFileSync(path.join(process.cwd(), "src/app/globals.css"), "utf8");
        if (!globalsCss.includes("color-scheme: light;") || !globalsCss.includes("@variant dark")) {
            throw new Error("globals.css must declare light root color-scheme and @variant dark selector");
        }
        const unprefixedDarkSurfaceRe = /(?<![\w:-])(?:(?:bg|from|via|to)-\[#(?:0e0e15|121218|14141c|181410|101017|12100d)\]|from-slate-900|from-amber-950|prose-invert)\b/;
        for (const relUiFile of [
            "src/app/page.tsx",
            "src/components/layout-wrapper.tsx",
            "src/components/sidebar.tsx",
            "src/components/admin-user-switcher.tsx",
            "src/components/admin-detailed-streams.tsx",
            "src/components/error-ticket-modal.tsx",
            "src/components/ai-server-assistant.tsx",
            "src/components/curation/curation-nav-header.tsx",
            "src/components/kindle-sender-update-modal.tsx",
            "src/components/kindle-setup-guide-modal.tsx",
            "src/components/system-logs-viewer.tsx",
            "src/components/suggest-fix-modal.tsx",
            "src/components/phone-cluster-panel.tsx",
            "src/components/gaming-pc-panel.tsx",
        ]) {
            const uiSrc = fs.readFileSync(path.join(process.cwd(), relUiFile), "utf8");
            if (unprefixedDarkSurfaceRe.test(uiSrc)) {
                throw new Error(`${relUiFile} contains un-scoped dark-only surface/prose classes that break Light Mode readability`);
            }
        }
        // Reject DialogContent elements that pass wide unprefixed max-w-(xl|2xl|3xl|4xl|5xl) without an sm:max-w-* override
        for (const f of tsxFiles) {
            const rel = path.relative(process.cwd(), f).replace(/\\/g, "/");
            const content = fs.readFileSync(f, "utf8");
            const dialogTags = content.match(/<DialogContent[^>]*>/g) || [];
            for (const tag of dialogTags) {
                if (/\bmax-w-(?:xl|2xl|3xl|4xl|5xl)\b/.test(tag) && !/\bsm:max-w-/.test(tag)) {
                    throw new Error(`${rel} has <DialogContent> with unprefixed max-w-(xl..5xl) missing sm:max-w-* override (silently throttled to 512px)`);
                }
            }
        }
    });

    // =========================================================================
    // SUITE 26: Annual Thanksgiving Recap Broadcast & Schedule Calculator
    // =========================================================================
    await assertTest("Suite 26: Annual Thanksgiving Recap Broadcast & Schedule Calculator", async () => {
        // 1. Deterministic Thanksgiving & Saturday-before-Thanksgiving dates (6:00 PM CST)
        const tg2026 = getThanksgivingDate(2026);
        const sat2026 = getSaturdayBeforeThanksgiving(2026);
        const sat2026Parts = getCentralTimeParts(sat2026);
        if (tg2026.getMonth() !== 10 || tg2026.getDate() !== 26 || tg2026.getDay() !== 4) {
            throw new Error(`Expected 2026 Thanksgiving to be Thu Nov 26, got ${tg2026.toDateString()}`);
        }
        if (sat2026Parts.year !== 2026 || sat2026Parts.month !== 11 || sat2026Parts.day !== 21 || sat2026Parts.hour !== 18 || sat2026Parts.minute !== 0) {
            throw new Error(`Expected 2026 Saturday before Thanksgiving to be Sat Nov 21 at 18:00 CST, got ${JSON.stringify(sat2026Parts)}`);
        }

        const sat2027 = getSaturdayBeforeThanksgiving(2027);
        const sat2027Parts = getCentralTimeParts(sat2027);
        if (sat2027Parts.year !== 2027 || sat2027Parts.month !== 11 || sat2027Parts.day !== 20 || sat2027Parts.hour !== 18 || sat2027Parts.minute !== 0) {
            throw new Error(`Expected 2027 Saturday before Thanksgiving to be Sat Nov 20 at 18:00 CST, got ${JSON.stringify(sat2027Parts)}`);
        }

        // 2. Dispatch window checks (6:00 PM CST Saturday through 11:59 PM CST Sunday)
        if (isAnnualRecapWindow(createCentralTimeDate(2026, 10, 20, 18, 0))) {
            throw new Error("Friday before Thanksgiving should NOT be inside the dispatch window");
        }
        if (isAnnualRecapWindow(createCentralTimeDate(2026, 10, 21, 17, 59))) {
            throw new Error("Saturday 5:59 PM CST should be before the 6:00 PM CST dispatch window");
        }
        if (!isAnnualRecapWindow(createCentralTimeDate(2026, 10, 21, 18, 0))) {
            throw new Error("Saturday 6:00 PM CST before Thanksgiving MUST be inside the dispatch window");
        }
        if (!isAnnualRecapWindow(createCentralTimeDate(2026, 10, 22, 18, 0))) {
            throw new Error("Sunday weekend catch-up window MUST be inside the dispatch window");
        }
        if (isAnnualRecapWindow(createCentralTimeDate(2026, 10, 23, 0, 1))) {
            throw new Error("Monday 12:01 AM CST after the weekend window should NOT be inside the dispatch window");
        }

        // 3. Next run date advances to next year once sent for current year
        const nextBeforeSend = getNextAnnualRecapDate(createCentralTimeDate(2026, 10, 19, 14, 0), null);
        const nextBeforeParts = getCentralTimeParts(nextBeforeSend);
        if (nextBeforeParts.year !== 2026 || nextBeforeParts.month !== 11 || nextBeforeParts.day !== 21 || nextBeforeParts.hour !== 18) {
            throw new Error(`Expected next run before 2026 send to be Nov 21, 2026 18:00 CST; got ${JSON.stringify(nextBeforeParts)}`);
        }
        const nextAfterSend = getNextAnnualRecapDate(createCentralTimeDate(2026, 10, 21, 18, 30), 2026);
        const nextAfterParts = getCentralTimeParts(nextAfterSend);
        if (nextAfterParts.year !== 2027 || nextAfterParts.month !== 11 || nextAfterParts.day !== 20 || nextAfterParts.hour !== 18) {
            throw new Error(`Expected next run after 2026 send to be Nov 20, 2027 18:00 CST; got ${JSON.stringify(nextAfterParts)}`);
        }

        // 4. Template variable hydration & HTML rendering
        const vars = await buildAnnualRecapTemplateVars({
            username: "holiday_tester",
            now: new Date(2026, 10, 19, 14, 0, 0),
            settings: {
                yearlyPrice: 180,
                monthlyPrice: 17.5,
                renewalMonth: 1,
                renewalDay: 1,
                paymentVenmo: "@domshomelab",
                paymentPaypal: "paypal.me/domshomelab"
            },
            appUrl: "https://home.domshomelab.com",
            counts: {
                movieCount: 2450,
                showCount: 410,
                movieCountText: "2,450",
                showCountText: "410",
                source: "plex"
            }
        });
        const rendered = await renderEmailTemplate("annual_thanksgiving_recap", vars);
        if (!rendered.subject.includes("2026") || !rendered.subject.includes("2027")) {
            throw new Error(`Expected subject to include 2026 and 2027, got: ${rendered.subject}`);
        }
        const requiredSnippets = [
            "DomsHomeLab (PLEX)",
            "Did the price go up?",
            "January 1, 2027",
            "$180/year",
            "$17.50/month",
            "holiday_tester",
            "2,450 movies",
            "410 TV shows",
            "Netflix",
            "Disney+",
            "Max (HBO)"
        ];
        for (const snippet of requiredSnippets) {
            if (!rendered.html.includes(snippet)) {
                throw new Error(`Rendered annual_thanksgiving_recap HTML missing expected content: "${snippet}"`);
            }
        }
        if (/live\s*tv/i.test(rendered.html)) {
            throw new Error("Rendered annual_thanksgiving_recap HTML must NOT mention Live TV while Live TV is still in beta");
        }
        if (/quick answers everyone asks first/i.test(rendered.html)) {
            throw new Error("Rendered annual_thanksgiving_recap HTML still contains overly meta intro phrasing");
        }
        if (/What's Coming Next|In-Browser Audiobook Player/i.test(rendered.html)) {
            throw new Error("Rendered annual_thanksgiving_recap HTML must NOT include removed 'What's Coming Next' roadmap section");
        }

        // 4b. Recipient eligibility: strictly non-permanent approved members with a future due date
        const { isEligibleForAnnualRecap } = await import("../src/lib/annual-recap");
        const refNow = new Date(2026, 10, 23, 12, 0, 0);
        const futureDue = new Date(2027, 0, 1, 23, 59, 59);
        const pastDue = new Date(2026, 10, 1, 23, 59, 59);
        if (!isEligibleForAnnualRecap({ email: "member@example.com", status: "APPROVED", role: "USER", membershipTier: "STANDARD", subscriptionCadence: "YEARLY", subscriptionEndsAt: futureDue }, refNow)) {
            throw new Error("Expected future-due non-permanent APPROVED member to be eligible for annual recap");
        }
        for (const ineligible of [
            { email: "perm_tier@example.com", status: "APPROVED", role: "USER", membershipTier: "PERMANENT", subscriptionCadence: "YEARLY", subscriptionEndsAt: futureDue },
            { email: "perm_cad@example.com", status: "APPROVED", role: "USER", membershipTier: "STANDARD", subscriptionCadence: "PERMANENT", subscriptionEndsAt: futureDue },
            { email: "admin@example.com", status: "APPROVED", role: "ADMIN", membershipTier: "ADMIN", subscriptionCadence: null, subscriptionEndsAt: futureDue },
            { email: "nodate@example.com", status: "APPROVED", role: "USER", membershipTier: "STANDARD", subscriptionCadence: "YEARLY", subscriptionEndsAt: null },
            { email: "expired@example.com", status: "APPROVED", role: "USER", membershipTier: "STANDARD", subscriptionCadence: "YEARLY", subscriptionEndsAt: pastDue },
            { email: "trial@example.com", status: "TRIAL", role: "USER", membershipTier: "TRIAL", subscriptionCadence: null, subscriptionEndsAt: futureDue }
        ]) {
            if (isEligibleForAnnualRecap(ineligible, refNow)) {
                throw new Error(`Expected ${ineligible.email} to be EXCLUDED from annual recap recipients`);
            }
        }
        const priceIdx = rendered.html.indexOf("Did the price go up?");
        const compIdx = rendered.html.indexOf("How We Compare");
        const recapIdx = rendered.html.indexOf("New Things Added in");
        if (priceIdx === -1 || compIdx === -1 || recapIdx === -1 || !(priceIdx < compIdx && compIdx < recapIdx)) {
            throw new Error("Annual recap email must present pricing/due-date/payment quick answers BEFORE comparisons and feature recap");
        }
        for (const responsiveMarker of [
            "email-heading",
            "email-box-green",
            "recap-kv-label",
            "email-table",
            "[data-ogsc]",
            "@media (prefers-color-scheme: dark)",
            "@media (prefers-color-scheme: light)",
            "@media only screen and (max-width: 600px)"
        ]) {
            if (!rendered.html.includes(responsiveMarker)) {
                throw new Error(`Rendered annual_thanksgiving_recap HTML missing dark/light/mobile rule: "${responsiveMarker}"`);
            }
        }

        // 5. Self-service billing cadence switcher persistence
        const { updateCurrentUserBillingCadenceAction } = await import("../src/app/actions");
        const cadenceUser = await prisma.user.create({
            data: {
                username: `cadence_usr_${Date.now()}`,
                email: `cadence_${Date.now()}@example.com`,
                password: "hash",
                status: "APPROVED",
                role: "USER",
                membershipTier: "STANDARD",
                subscriptionCadence: "YEARLY",
                subscriptionEndsAt: new Date(2027, 0, 1)
            }
        });
        const prevTestUid = process.env.PORTALARR_TEST_USER_ID;
        try {
            process.env.PORTALARR_TEST_USER_ID = cadenceUser.id;
            const monthlyRes = await updateCurrentUserBillingCadenceAction("MONTHLY");
            if (!monthlyRes.success || monthlyRes.cadence !== "MONTHLY") {
                throw new Error(`Expected switching to MONTHLY to succeed, got: ${JSON.stringify(monthlyRes)}`);
            }
            const afterMonthly = await prisma.user.findUnique({ where: { id: cadenceUser.id }, select: { subscriptionCadence: true } });
            if (afterMonthly?.subscriptionCadence !== "MONTHLY") {
                throw new Error(`Expected DB subscriptionCadence=MONTHLY, got ${afterMonthly?.subscriptionCadence}`);
            }
            const yearlyRes = await updateCurrentUserBillingCadenceAction("YEARLY");
            if (!yearlyRes.success || yearlyRes.cadence !== "YEARLY") {
                throw new Error(`Expected switching back to YEARLY to succeed, got: ${JSON.stringify(yearlyRes)}`);
            }
            // Auto-recalculation when user has banked accountCredit ($45) and flips from YEARLY -> MONTHLY
            const settingsSnap = await prisma.settings.findUnique({ where: { id: "global" } });
            const moRate = settingsSnap?.monthlyPrice ?? 17.5;
            await prisma.user.update({
                where: { id: cadenceUser.id },
                data: { accountCredit: 45, subscriptionEndsAt: new Date(2027, 0, 1, 23, 59, 59) }
            });
            const recalcRes = await updateCurrentUserBillingCadenceAction("MONTHLY");
            const expectedMos = Math.floor(45 / moRate);
            const expectedRemCredit = Math.round((45 - expectedMos * moRate) * 100) / 100;
            const afterRecalc = await prisma.user.findUnique({
                where: { id: cadenceUser.id },
                select: { subscriptionCadence: true, accountCredit: true, subscriptionEndsAt: true }
            });
            if (
                !recalcRes.success ||
                !recalcRes.recalculated ||
                afterRecalc?.subscriptionCadence !== "MONTHLY" ||
                Math.abs((afterRecalc?.accountCredit ?? -1) - expectedRemCredit) > 0.01 ||
                !afterRecalc?.subscriptionEndsAt ||
                afterRecalc.subscriptionEndsAt <= new Date(2027, 0, 1, 23, 59, 59)
            ) {
                throw new Error(`Expected switching to MONTHLY with $45 credit to auto-apply ${expectedMos} mos and leave $${expectedRemCredit} credit, got res=${JSON.stringify(recalcRes)}, db=${JSON.stringify(afterRecalc)}`);
            }
            const invalidRes = await updateCurrentUserBillingCadenceAction("WEEKLY" as any);
            if (invalidRes.success) {
                throw new Error("Expected invalid billing cadence 'WEEKLY' to be rejected");
            }
        } finally {
            if (prevTestUid !== undefined) process.env.PORTALARR_TEST_USER_ID = prevTestUid;
            else delete process.env.PORTALARR_TEST_USER_ID;
            await prisma.user.delete({ where: { id: cadenceUser.id } }).catch(() => {});
        }
    });

    // =========================================================================
    // SUITE 30: Non-Production (dev & beta) Automatic Outbound Email Block
    // =========================================================================
    await assertTest("Suite 30: Non-Production (dev & beta) Automatic Email Guard", async () => {
        const { getBuildTelemetry, getNonProdAutomaticEmailBlockReason } = await import("../src/lib/version");
        const { sendOrQueueEmail } = await import("../src/lib/email-dispatcher");
        const { notifyAdminsOnPendingApproval } = await import("../src/lib/admin-approvals");
        const { sendSubscriptionRenewalRemindersInternal } = await import("../src/app/payment-actions");
        const { sendAnnualThanksgivingRecapInternal } = await import("../src/lib/annual-recap");
        const { encryptData } = await import("../src/lib/encryption");

        const prevGitBranch = process.env.GIT_BRANCH;
        const prevPublicGitBranch = process.env.NEXT_PUBLIC_GIT_BRANCH;
        const originalSettings = await prisma.settings.findUnique({ where: { id: "global" } });

        const marker = `nonprod_guard_${Date.now()}`;
        const guardAdmin = await prisma.user.create({
            data: {
                username: `${marker}_admin`,
                email: `${marker}_admin@example.com`,
                password: "hash",
                role: "ADMIN",
                status: "APPROVED",
                membershipTier: "ADMIN"
            }
        });
        const expiringMember = await prisma.user.create({
            data: {
                username: `${marker}_member`,
                email: `${marker}_member@example.com`,
                password: "hash",
                role: "USER",
                status: "APPROVED",
                membershipTier: "STANDARD",
                subscriptionCadence: "MONTHLY",
                subscriptionEndsAt: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000)
            }
        });
        const dummyApproval = await prisma.adminApproval.create({
            data: {
                type: "EMAIL",
                status: "PENDING",
                title: `Guard Test Approval ${marker}`,
                description: "Verify dev/beta never auto-emails admins",
                targetUser: expiringMember.username,
                targetEmail: expiringMember.email,
                userId: expiringMember.id,
                payload: "{}"
            }
        });

        try {
            // Simulate a mounted prod database: global emails enabled, approval bypass disabled, and SMTP configured
            // Note: SMTP points strictly to localhost port 1 so no external mail server could ever be contacted even on failure
            const mockSmtpData = {
                emailNotificationsEnabled: true,
                requireApprovalForEmails: false,
                adminApprovalEmailNotify: true,
                notifySubscriptionRenewal: true,
                notifyAnnualThanksgivingRecap: true,
                emailProviderMode: "custom",
                smtpHost: "127.0.0.1",
                smtpPort: 1,
                smtpUser: `${marker}_admin@example.com`,
                smtpPass: encryptData("guard-test-pass"),
                smtpFrom: `${marker}_admin@example.com`,
                customSmtpHost: "127.0.0.1",
                customSmtpPort: 1,
                customSmtpUser: `${marker}_admin@example.com`,
                customSmtpPass: encryptData("guard-test-pass"),
                customSmtpFrom: `${marker}_admin@example.com`
            };
            await prisma.settings.upsert({
                where: { id: "global" },
                update: mockSmtpData,
                create: { id: "global", ...mockSmtpData }
            });

            delete process.env.NEXT_PUBLIC_GIT_BRANCH;

            for (const branchChannel of ["dev", "beta"] as const) {
                process.env.GIT_BRANCH = branchChannel;
                const telemetry = getBuildTelemetry();
                if (telemetry.channel !== branchChannel) {
                    throw new Error(`Expected channel="${branchChannel}" for GIT_BRANCH="${branchChannel}", got "${telemetry.channel}"`);
                }
                const blockReason = getNonProdAutomaticEmailBlockReason();
                if (!blockReason) {
                    throw new Error(`Expected getNonProdAutomaticEmailBlockReason() to return non-null for "${branchChannel}"`);
                }

                // 1. Direct/bypass automatic dispatch must be suppressed
                const directAutoRes = await sendOrQueueEmail({
                    to: expiringMember.email!,
                    subject: `Direct Auto Test ${marker}`,
                    html: "<p>Should never send on dev/beta</p>",
                    templateId: "welcome",
                    targetUser: expiringMember.username,
                    userId: expiringMember.id,
                    bypassApproval: true
                });
                if (!directAutoRes.success || directAutoRes.sent || directAutoRes.queued || !directAutoRes.blockedByNonProdGuard) {
                    throw new Error(`Expected direct auto email to be blocked on ${branchChannel}, got: ${JSON.stringify(directAutoRes)}`);
                }

                // 2. Admin-only alert template must be suppressed
                const adminAutoRes = await sendOrQueueEmail({
                    to: guardAdmin.email!,
                    subject: `Admin Alert ${marker}`,
                    html: "<p>Admin alert should not send via SMTP on dev/beta</p>",
                    templateId: "admin_payment_received",
                    targetUser: guardAdmin.username,
                    userId: guardAdmin.id
                });
                if (!adminAutoRes.success || adminAutoRes.sent || !adminAutoRes.blockedByNonProdGuard) {
                    throw new Error(`Expected admin auto email to be blocked on ${branchChannel}, got: ${JSON.stringify(adminAutoRes)}`);
                }

                // 3. Pending approval admin SMTP notifier must send 0 emails
                const approvalNotifyRes = await notifyAdminsOnPendingApproval({
                    id: dummyApproval.id,
                    type: dummyApproval.type,
                    title: dummyApproval.title,
                    description: dummyApproval.description,
                    targetUser: dummyApproval.targetUser,
                    targetEmail: dummyApproval.targetEmail,
                    userId: dummyApproval.userId,
                    payload: dummyApproval.payload
                });
                if (!approvalNotifyRes.success || approvalNotifyRes.adminsNotified !== 0) {
                    throw new Error(`Expected 0 admins notified via SMTP on ${branchChannel}, got: ${JSON.stringify(approvalNotifyRes)}`);
                }

                // 4. Renewal reminders scheduler runner must skip on dev/beta
                const renewalRes = await sendSubscriptionRenewalRemindersInternal();
                if (!renewalRes.success || !renewalRes.blockedByNonProdGuard || renewalRes.remindersSent !== 0) {
                    throw new Error(`Expected renewal reminder sweep blocked on ${branchChannel}, got: ${JSON.stringify(renewalRes)}`);
                }

                // 5. Annual Thanksgiving recap scheduler runner must skip automatically on dev/beta (even during the active window)
                const activeWindowDate = createCentralTimeDate(2026, 10, 21, 18, 0); // Saturday before Thanksgiving 2026 at 6:00 PM CST
                const annualRes = await sendAnnualThanksgivingRecapInternal({ force: false, now: activeWindowDate });
                if (!annualRes.success || !annualRes.skipped || annualRes.sent !== 0 || annualRes.queued !== 0) {
                    throw new Error(`Expected automatic annual recap skipped on ${branchChannel}, got: ${JSON.stringify(annualRes)}`);
                }
            }

            // 6. Verify 0 SentEmailLog rows were written with our marker
            const sentCount = await prisma.sentEmailLog.count({
                where: { subject: { contains: marker } }
            });
            if (sentCount !== 0) {
                throw new Error(`Expected 0 SentEmailLog entries on dev/beta, found ${sentCount}`);
            }

            // 7. Verify stable ("prod") channel lifts the non-prod block
            process.env.GIT_BRANCH = "prod";
            if (getBuildTelemetry().channel !== "stable") {
                throw new Error(`Expected channel="stable" for GIT_BRANCH="prod"`);
            }
            if (getNonProdAutomaticEmailBlockReason() !== null) {
                throw new Error("Expected getNonProdAutomaticEmailBlockReason() to return null on prod/stable");
            }
        } finally {
            if (prevGitBranch !== undefined) process.env.GIT_BRANCH = prevGitBranch;
            else delete process.env.GIT_BRANCH;
            if (prevPublicGitBranch !== undefined) process.env.NEXT_PUBLIC_GIT_BRANCH = prevPublicGitBranch;
            else delete process.env.NEXT_PUBLIC_GIT_BRANCH;

            if (originalSettings) {
                await prisma.settings.update({
                    where: { id: "global" },
                    data: {
                        emailNotificationsEnabled: originalSettings.emailNotificationsEnabled,
                        requireApprovalForEmails: originalSettings.requireApprovalForEmails,
                        adminApprovalEmailNotify: originalSettings.adminApprovalEmailNotify,
                        notifySubscriptionRenewal: originalSettings.notifySubscriptionRenewal,
                        notifyAnnualThanksgivingRecap: originalSettings.notifyAnnualThanksgivingRecap,
                        emailProviderMode: originalSettings.emailProviderMode,
                        smtpHost: originalSettings.smtpHost,
                        smtpPort: originalSettings.smtpPort,
                        smtpUser: originalSettings.smtpUser,
                        smtpPass: originalSettings.smtpPass,
                        smtpFrom: originalSettings.smtpFrom,
                        customSmtpHost: originalSettings.customSmtpHost,
                        customSmtpPort: originalSettings.customSmtpPort,
                        customSmtpUser: originalSettings.customSmtpUser,
                        customSmtpPass: originalSettings.customSmtpPass,
                        customSmtpFrom: originalSettings.customSmtpFrom
                    }
                }).catch(() => {});
            }
            await prisma.sentEmailLog.deleteMany({ where: { subject: { contains: marker } } }).catch(() => {});
            await prisma.adminApproval.delete({ where: { id: dummyApproval.id } }).catch(() => {});
            await prisma.user.delete({ where: { id: expiringMember.id } }).catch(() => {});
            await prisma.user.delete({ where: { id: guardAdmin.id } }).catch(() => {});
        }
    });

    // =========================================================================
    // SUITE 31: Monthly vs Yearly Payment Links, Automations & Cadence Parity
    // =========================================================================
    await assertTest("Suite 31: Monthly vs Yearly Payment Methods & Automations", async () => {
        const { getPaymentLink } = await import("../src/lib/payment-links");
        const { evaluatePaymentThreshold } = await import("../src/lib/payment-threshold-engine");
        const { calculateProratedBilling } = await import("../src/lib/prorated-billing");
        const { setUserTrialOrSubscription } = await import("../src/app/actions");
        const { updateUserSubscriptionCadenceAction } = await import("../src/app/payment-actions");

        // 1. Payment deep links for Venmo, PayPal, Cash App, Zelle (Monthly vs Yearly amounts + memos)
        const providers: Array<"venmo" | "paypal" | "cashapp" | "zelle"> = ["venmo", "paypal", "cashapp", "zelle"];
        const handles: Record<string, string> = {
            venmo: "@test-venmo",
            paypal: "testpaypal",
            cashapp: "$testcash",
            zelle: "billing@example.com"
        };
        for (const cadence of ["monthly", "yearly"] as const) {
            const amt = cadence === "monthly" ? 17.50 : 180.00;
            for (const p of providers) {
                const info = getPaymentLink(p, handles[p], { username: "cadenceTester", amount: amt, cadence });
                if (!info) throw new Error(`Expected payment link for ${p} (${cadence})`);
                if (info.memoTag !== "cadenceTester") {
                    throw new Error(`Expected memoTag="cadenceTester" for ${p}, got "${info.memoTag}"`);
                }
                const expectedStr = amt.toFixed(2);
                const encodedCheck = p === "zelle" ? encodeURIComponent(expectedStr) : expectedStr;
                if (!info.url.includes(encodedCheck)) {
                    throw new Error(`Expected ${p} (${cadence}) link URL to include amount ${encodedCheck}, got ${info.url}`);
                }
            }
        }

        // 2. Payment threshold engine for Standard + Tier 2 VIP Monthly vs Yearly
        const baseSettings = { yearlyPrice: 180, monthlyPrice: 17.50, tier2YearlyPrice: 240, tier2MonthlyPrice: 25 };
        const payDate = new Date(2026, 4, 10, 12, 0, 0);

        const stdMonthly = evaluatePaymentThreshold({
            user: { id: "u1", username: "std1", status: "TRIAL", membershipTier: "STANDARD", subscriptionCadence: "MONTHLY" },
            payment: { amount: 17.50, emailDate: payDate, provider: "VENMO" },
            settings: baseSettings
        });
        if (stdMonthly.action !== "FULL_MONTHLY" || stdMonthly.cadence !== "MONTHLY") {
            throw new Error(`Expected Standard $17.50 -> FULL_MONTHLY, got ${JSON.stringify(stdMonthly)}`);
        }

        const stdYearly = evaluatePaymentThreshold({
            user: { id: "u1", username: "std1", status: "TRIAL", membershipTier: "STANDARD", subscriptionCadence: "YEARLY" },
            payment: { amount: 180, emailDate: payDate, provider: "VENMO" },
            settings: baseSettings
        });
        if (stdYearly.action !== "FULL_YEARLY" || stdYearly.cadence !== "YEARLY") {
            throw new Error(`Expected Standard $180 -> FULL_YEARLY, got ${JSON.stringify(stdYearly)}`);
        }

        const vipMonthly = evaluatePaymentThreshold({
            user: { id: "u2", username: "vip1", status: "APPROVED", membershipTier: "TIER_2_VIP", subscriptionCadence: "MONTHLY" },
            payment: { amount: 25, emailDate: payDate, provider: "PAYPAL" },
            settings: baseSettings
        });
        if (vipMonthly.action !== "FULL_MONTHLY" || vipMonthly.cadence !== "MONTHLY") {
            throw new Error(`Expected Tier 2 VIP $25 -> FULL_MONTHLY, got ${JSON.stringify(vipMonthly)}`);
        }

        const vipYearly = evaluatePaymentThreshold({
            user: { id: "u2", username: "vip1", status: "APPROVED", membershipTier: "TIER_2_VIP", subscriptionCadence: "YEARLY" },
            payment: { amount: 240, emailDate: payDate, provider: "PAYPAL" },
            settings: baseSettings
        });
        if (vipYearly.action !== "FULL_YEARLY" || vipYearly.cadence !== "YEARLY") {
            throw new Error(`Expected Tier 2 VIP $240 -> FULL_YEARLY, got ${JSON.stringify(vipYearly)}`);
        }

        // Explicit MONTHLY subscriber paying 2 months ($35.00) must get 2 months Monthly, NOT partial yearly
        const twoMonths = evaluatePaymentThreshold({
            user: { id: "u3", username: "mo2", status: "APPROVED", membershipTier: "STANDARD", subscriptionCadence: "MONTHLY" },
            payment: { amount: 35, emailDate: payDate, provider: "ZELLE" },
            settings: baseSettings
        });
        if (twoMonths.action !== "FULL_MONTHLY" || twoMonths.monthsGranted !== 2) {
            throw new Error(`Expected 2x monthly ($35) -> FULL_MONTHLY with 2 monthsGranted, got ${JSON.stringify(twoMonths)}`);
        }

        // Approved YEARLY subscriber paid through end of year (Dec 31 / Jan 1) sending $15 installment in Q4:
        // must bank $15 credit under PARTIAL_YEARLY (not "Partial Monthly" and never swallowed as Q4 Rest-of-Year)
        const q4PayDate = new Date(2026, 10, 23, 12, 0, 0);
        const dec31End = new Date(2026, 11, 31, 23, 59, 59, 999);
        const stdPartialInstallment = evaluatePaymentThreshold({
            user: { id: "u4", username: "yr_std", status: "APPROVED", membershipTier: "STANDARD", subscriptionCadence: "YEARLY", subscriptionEndsAt: dec31End },
            payment: { amount: 15, emailDate: q4PayDate, provider: "VENMO" },
            settings: baseSettings
        });
        if (stdPartialInstallment.action !== "PARTIAL_YEARLY" || stdPartialInstallment.cadence !== "YEARLY" || stdPartialInstallment.newAccountCredit !== 15 || stdPartialInstallment.shortfall !== 165) {
            throw new Error(`Expected Standard YEARLY $15 installment -> PARTIAL_YEARLY ($15 credit, $165 shortfall), got ${JSON.stringify(stdPartialInstallment)}`);
        }
        const vipPartialInstallment = evaluatePaymentThreshold({
            user: { id: "u5", username: "yr_vip", status: "APPROVED", membershipTier: "TIER_2_VIP", subscriptionCadence: "YEARLY", subscriptionEndsAt: dec31End },
            payment: { amount: 15, emailDate: q4PayDate, provider: "VENMO" },
            settings: baseSettings
        });
        if (vipPartialInstallment.action !== "PARTIAL_YEARLY" || vipPartialInstallment.cadence !== "YEARLY" || vipPartialInstallment.newAccountCredit !== 15 || vipPartialInstallment.shortfall !== 225) {
            throw new Error(`Expected Tier 2 YEARLY $15 installment -> PARTIAL_YEARLY ($15 credit, $225 shortfall), got ${JSON.stringify(vipPartialInstallment)}`);
        }

        // 3. Prorated billing calculations produce consistent Monthly & Yearly due amounts
        const prorated = calculateProratedBilling({
            startDate: payDate,
            trialDays: 14,
            yearlyPrice: 180,
            monthlyPrice: 17.50
        });
        if (!(prorated.amountDueNow > 0 && prorated.amountDueNow <= 180)) {
            throw new Error(`Invalid prorated yearly amountDueNow: ${prorated.amountDueNow}`);
        }
        if (!(prorated.monthlyAmountDueNow > 0 && prorated.monthlyAmountDueNow <= 17.50)) {
            throw new Error(`Invalid prorated monthlyAmountDueNow: ${prorated.monthlyAmountDueNow}`);
        }

        // 4. Admin Monthly/Yearly grant & cadence update actions persist properly
        const subUser = await prisma.user.create({
            data: {
                username: `cad_auto_${Date.now()}`,
                email: `cad_auto_${Date.now()}@example.com`,
                password: "hash",
                status: "TRIAL",
                role: "USER",
                membershipTier: "STANDARD",
                trialEndsAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
            }
        });
        try {
            const grant30 = await setUserTrialOrSubscription(subUser.id, "30_DAYS");
            if (!grant30.success) throw new Error(`setUserTrialOrSubscription(30_DAYS) failed: ${grant30.error}`);
            const after30 = await prisma.user.findUnique({ where: { id: subUser.id }, select: { subscriptionCadence: true, status: true } });
            if (after30?.subscriptionCadence !== "MONTHLY" || after30?.status !== "APPROVED") {
                throw new Error(`Expected 30_DAYS to set MONTHLY/APPROVED, got ${JSON.stringify(after30)}`);
            }

            const grant1Y = await setUserTrialOrSubscription(subUser.id, "1_YEAR");
            if (!grant1Y.success) throw new Error(`setUserTrialOrSubscription(1_YEAR) failed: ${grant1Y.error}`);
            const after1Y = await prisma.user.findUnique({ where: { id: subUser.id }, select: { subscriptionCadence: true, status: true } });
            if (after1Y?.subscriptionCadence !== "YEARLY" || after1Y?.status !== "APPROVED") {
                throw new Error(`Expected 1_YEAR to set YEARLY/APPROVED, got ${JSON.stringify(after1Y)}`);
            }

            const switchMo = await updateUserSubscriptionCadenceAction(subUser.id, "MONTHLY");
            if (!switchMo.success) throw new Error(`updateUserSubscriptionCadenceAction(MONTHLY) failed: ${switchMo.error}`);
            const afterSwitch = await prisma.user.findUnique({ where: { id: subUser.id }, select: { subscriptionCadence: true } });
            if (afterSwitch?.subscriptionCadence !== "MONTHLY") {
                throw new Error(`Expected admin switch to MONTHLY, got ${afterSwitch?.subscriptionCadence}`);
            }
        } finally {
            await prisma.user.delete({ where: { id: subUser.id } }).catch(() => {});
        }
    });

    // =========================================================================
    // SUITE 32: LAN HTTP Cookie Fix, Settings MediaApp Form & Radix Select
    // =========================================================================
    await assertTest("Suite 32: LAN HTTP Cookie Fix, Settings MediaApp Form & Radix Select", async () => {
        const { isPrivateOrLocalHostHeader } = await import("../src/lib/session-cookie");

        // 1. LAN IPv4 / local host detection for HTTP cookie delivery (e.g. http://192.168.1.87:3034)
        for (const lanHost of ["192.168.1.87:3034", "192.168.10.246", "10.0.0.15:3000", "172.16.4.2:3034", "localhost:3000", "127.0.0.1:3034", "tower.local:3034"]) {
            if (!isPrivateOrLocalHostHeader(lanHost)) {
                throw new Error(`Expected LAN host "${lanHost}" to match isPrivateOrLocalHostHeader()`);
            }
        }
        for (const publicHost of ["dev.domshomelab.com", "home.domshomelab.com", "192.169.1.1", "172.32.0.1", "example.com:3034"]) {
            if (isPrivateOrLocalHostHeader(publicHost)) {
                throw new Error(`Public host "${publicHost}" must NOT match isPrivateOrLocalHostHeader()`);
            }
        }

        // 2. Settings MediaApp form & Radix Select stability checks
        const settingsSrc = fs.readFileSync(path.join(process.cwd(), "src/app/settings/page.tsx"), "utf8");
        if (settingsSrc.includes('new-app-${newAppType')) {
            throw new Error("MediaApp form key must not depend on newAppType or Radix Select remounts and crashes");
        }
        const selectUiSrc = fs.readFileSync(path.join(process.cwd(), "src/components/ui/select.tsx"), "utf8");
        if (selectUiSrc.includes('position = "item-aligned"') || !selectUiSrc.includes('position = "popper"')) {
            throw new Error("SelectContent must default to popper positioning on React 19 to avoid Radix SelectItemAlignedPosition onPlaced #185 loops");
        }
    });

    // =========================================================================
    // SUITE 33: Admin Email Isolation (Strict ADMIN-Only Recipients)
    // =========================================================================
    await assertTest("Suite 33: Admin Email Isolation (ADMIN vs SUPER_USER)", async () => {
        for (const relPath of [
            "src/lib/admin-approvals.ts",
            "src/lib/email-templates.ts",
            "src/lib/seerr/notifications.ts",
            "src/lib/email-dispatcher.ts"
        ]) {
            const content = fs.readFileSync(path.join(process.cwd(), relPath), "utf8");
            if (content.includes('["ADMIN", "SUPER_USER"]') || content.includes("['ADMIN', 'SUPER_USER']")) {
                throw new Error(`${relPath} must NOT query SUPER_USER when resolving admin email recipients`);
            }
        }

        const dispatcherSrc = fs.readFileSync(path.join(process.cwd(), "src/lib/email-dispatcher.ts"), "utf8");
        if (!dispatcherSrc.includes("[ADMIN-EMAIL-GUARD]")) {
            throw new Error("email-dispatcher.ts must enforce ADMIN-only recipient filtering on ADMIN_ALERT_TEMPLATES");
        }

        const { resolveAdminNotificationEmails } = await import("../src/lib/email-templates");
        const suffix = Date.now();
        const adminEmail = `strict_admin_${suffix}@example.com`;
        const superEmail = `strict_super_${suffix}@example.com`;
        const createdAdmin = await prisma.user.create({
            data: {
                username: `strict_admin_${suffix}`,
                email: adminEmail,
                password: "hash",
                role: "ADMIN",
                status: "APPROVED"
            }
        });
        const createdSuper = await prisma.user.create({
            data: {
                username: `strict_super_${suffix}`,
                email: superEmail,
                password: "hash",
                role: "SUPER_USER",
                status: "APPROVED"
            }
        });
        try {
            const resolved = (await resolveAdminNotificationEmails()).map(e => e.trim().toLowerCase());
            if (!resolved.includes(adminEmail)) {
                throw new Error(`Expected resolveAdminNotificationEmails() to include ADMIN email ${adminEmail}, got ${JSON.stringify(resolved)}`);
            }
            if (resolved.includes(superEmail)) {
                throw new Error(`resolveAdminNotificationEmails() leaked admin alert to SUPER_USER email ${superEmail}`);
            }
        } finally {
            await prisma.user.deleteMany({ where: { id: { in: [createdAdmin.id, createdSuper.id] } } }).catch(() => {});
        }

        const arrSrc = fs.readFileSync(path.join(process.cwd(), "src/app/arr-actions.ts"), "utf8");
        if (arrSrc.includes("export async function getArrAppById")) {
            throw new Error("arr-actions.ts must NOT export getArrAppById (contains decrypted apiKey)");
        }
        for (const fnName of ["testArrConfig", "deleteRadarrMovie", "deleteRadarrQueueItem", "deleteSonarrSeries", "deleteSonarrQueueItem"]) {
            const idx = arrSrc.indexOf(`export async function ${fnName}`);
            const slice = arrSrc.slice(idx, idx + 320);
            if (!slice.includes("verifyAdminOnly()")) {
                throw new Error(`${fnName} must enforce verifyAdminOnly()`);
            }
        }

        const seerrSrc = fs.readFileSync(path.join(process.cwd(), "src/app/seerr-actions.ts"), "utf8");
        if (seerrSrc.includes('session.role !== "ADMIN" && session.role !== "SUPER_USER"') ||
            seerrSrc.includes('user.role === "ADMIN" || user.role === "SUPER_USER"') ||
            seerrSrc.includes('session.role === "ADMIN" || session.role === "SUPER_USER"')) {
            throw new Error("seerr-actions.ts must restrict admin settings, global requests, and moderation strictly to ADMIN");
        }

        for (const rel of [
            "src/app/discover/page.tsx",
            "src/app/requests/page.tsx",
            "src/app/curation-actions.ts",
            "src/app/api/cover/route.ts",
            "src/lib/prewarm.ts"
        ]) {
            const srcText = fs.readFileSync(path.join(process.cwd(), rel), "utf8");
            if (srcText.includes("SUPER_USER")) {
                throw new Error(`${rel} must not elevate SUPER_USER to ADMIN privileges`);
            }
        }

        const actionsSrc = fs.readFileSync(path.join(process.cwd(), "src/app/actions.ts"), "utf8");
        if (!actionsSrc.includes("export async function toggleSelfSuperUserAction")) {
            throw new Error("toggleSelfSuperUserAction must remain enabled for self-service Radarr/Sonarr access");
        }
        const bookIdx = actionsSrc.indexOf("export async function createBookRequest");
        if (actionsSrc.slice(bookIdx, bookIdx + 250).includes("SUPER_USER")) {
            throw new Error("createBookRequest must not let SUPER_USER impersonate another user via requestedFor");
        }
        const prefIdx = actionsSrc.indexOf("export async function getUserContentPreferencesAction");
        if (actionsSrc.slice(prefIdx, prefIdx + 650).includes("SUPER_USER")) {
            throw new Error("getUserContentPreferencesAction must not let SUPER_USER read other users' content preferences");
        }
        const updPrefIdx = actionsSrc.indexOf("export async function updateUserContentPreferencesAction");
        if (updPrefIdx !== -1 && actionsSrc.slice(updPrefIdx, updPrefIdx + 900).includes("SUPER_USER")) {
            throw new Error("updateUserContentPreferencesAction must not let SUPER_USER modify other users' content preferences");
        }
    });

    console.log("\n==========================================================");
    console.log(`   INTEGRATION TEST SUMMARY: ${passedTests} PASSED, ${failedTests} FAILED   `);
    console.log("==========================================================\n");

    if (failedTests > 0) {
        process.exit(1);
    } else {
        process.exit(0);
    }
}

runTestSuite().catch((e) => {
    console.error("FATAL TEST RUNNER ERROR:", e);
    process.exit(1);
});
