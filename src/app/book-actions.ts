"use server";

import prisma, { ensureSchemaColumns } from "@/lib/prisma";
import { getSession } from "@/app/auth-actions";
import { 
    BookRequestInput, 
    MediaType,
    BookDiscoveryItem
} from "@/lib/books/book-types";
import { 
    fetchTrendingEbooks, 
    fetchTrendingAudiobooks, 
    searchBooksUnified, 
    batchCheckBookAvailability,
    getAuthorProfile,
    getBookSeriesProfile,
    getAccessibleLibrariesForUser,
    resolveOrLinkAuthorAndSeries,
    isUserAllowedForLibrary,
    getSimilarBooks
} from "@/lib/books/book-service";
import { inferBookRating, isKidsLibrary, isKyrasLibrary, isPublicLibrary, isAutoApprovedBookLibrary } from "@/lib/books/book-rating";
import { autoDownloadBookRequest, findMissingBooksInSeries, renameBookFileOnDisk } from "@/app/actions";
import { resolveMetadataWithAI } from "@/lib/ai-agent";
import { revalidatePath } from "next/cache";
import path from "path";
import { logger } from "@/lib/logger";

interface AuthSession {
    userId: string;
    username: string;
    role: string;
    status: string;
    email?: string;
}

async function verifyAuth(): Promise<AuthSession> {
    if (process.env.NODE_ENV !== "production" && process.env.PORTALARR_TEST_AUTH === "true") {
        if (process.env.PORTALARR_TEST_USER_ID) {
            const specificUser = await prisma.user.findUnique({
                where: { id: process.env.PORTALARR_TEST_USER_ID },
                select: { id: true, username: true, role: true, status: true, email: true }
            });
            if (specificUser) {
                const role = String(specificUser.role || "USER").toUpperCase();
                const status = String(specificUser.status || "APPROVED").toUpperCase();
                if (role !== "ADMIN" && (status === "PENDING" || status === "REJECTED" || status === "SUSPENDED" || status === "EXPIRED" || status === "TRIAL")) {
                    throw new Error("Unauthorized: Book library access is not available for trial or inactive accounts.");
                }
                return {
                    userId: specificUser.id,
                    username: specificUser.username,
                    role: specificUser.role,
                    status: specificUser.status,
                    email: specificUser.email ? String(specificUser.email) : undefined
                };
            }
        }
        return {
            userId: "test-admin-id",
            username: "admin",
            role: "ADMIN",
            status: "APPROVED",
            email: "admin@example.com"
        };
    }
    const session = await getSession();
    if (!session || !session.username) {
        throw new Error("Unauthorized. Please log in.");
    }
    const userId = String(session.userId || session.id || "");
    if (!userId) {
        throw new Error("Unauthorized. Please log in.");
    }
    const dbUser = await prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, username: true, role: true, status: true, email: true }
    });
    if (!dbUser) {
        throw new Error("Unauthorized. Please log in.");
    }
    const role = String(dbUser.role || "USER").toUpperCase();
    const status = String(dbUser.status || "APPROVED").toUpperCase();
    if (role !== "ADMIN" && (status === "PENDING" || status === "REJECTED" || status === "SUSPENDED" || status === "EXPIRED" || status === "TRIAL")) {
        throw new Error("Unauthorized: Book library access is not available for trial or inactive accounts.");
    }
    return {
        userId: dbUser.id,
        username: dbUser.username,
        role: dbUser.role,
        status: dbUser.status,
        email: dbUser.email ? String(dbUser.email) : undefined
    };
}

async function verifyAdmin(): Promise<AuthSession> {
    const session = await verifyAuth();
    if (String(session.role || "").toUpperCase() !== "ADMIN") {
        throw new Error("Unauthorized. Admin privileges required.");
    }
    return session;
}

interface CacheEntry<T> {
    data: T;
    timestamp: number;
}
const missingSeriesSuggestionsCache = new Map<string, CacheEntry<BookDiscoveryItem[]>>();
const MISSING_SERIES_SUGGESTIONS_CACHE_TTL = 10 * 60 * 1000; // 10 minutes
const inFlightBookRequests = new Set<string>();

/**
 * Discovers missing series books for series present in the user's accessible libraries
 */
async function fetchMissingSeriesSuggestions(
    username?: string,
    email?: string,
    mediaType: "all" | MediaType = "all",
    isKids: boolean = false
): Promise<BookDiscoveryItem[]> {
    const cacheKey = `${username || "all"}:::${email || ""}:::${mediaType}:::${Boolean(isKids)}`;
    const cached = missingSeriesSuggestionsCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < MISSING_SERIES_SUGGESTIONS_CACHE_TTL) {
        return cached.data;
    }

    const suggestions: BookDiscoveryItem[] = [];
    const seen = new Set<string>();

    try {
        const accessibleLibs = await getAccessibleLibrariesForUser(username, email, mediaType === "all" ? undefined : mediaType);
        const accessibleLibIds = accessibleLibs.map(l => l.id);
        if (accessibleLibIds.length === 0) return suggestions;

        const userBooks = await prisma.book.findMany({
            where: {
                libraryId: { in: accessibleLibIds },
                series: { not: null },
                fileType: { not: "missing" }
            },
            select: {
                series: true,
                author: true,
                volumeNumber: true,
                mediaType: true,
                libraryId: true
            }
        });

        // Group by series + author
        const seriesMap = new Map<string, { series: string; author: string; ownedVols: Set<string>; mediaType: MediaType; libraryId: string }>();
        for (const b of userBooks) {
            if (!b.series) continue;
            const key = `${b.series.toLowerCase()}:::${(b.author || "").toLowerCase()}`;
            if (!seriesMap.has(key)) {
                seriesMap.set(key, {
                    series: b.series,
                    author: b.author || "",
                    ownedVols: new Set<string>(),
                    mediaType: (b.mediaType as MediaType) || "ebook",
                    libraryId: b.libraryId
                });
            }
            if (b.volumeNumber) {
                seriesMap.get(key)!.ownedVols.add(String(b.volumeNumber).replace(/^0+/, ""));
            }
        }

        const topSeries = Array.from(seriesMap.values()).slice(0, 5);
        const results = await Promise.allSettled(
            topSeries.map(s => findMissingBooksInSeries(s.series, s.author, s.libraryId))
        );

        results.forEach((res, idx) => {
            const s = topSeries[idx];
            if (res.status === "fulfilled" && res.value?.success && Array.isArray(res.value.data)) {
                for (const item of res.value.data) {
                    const volNum = item.volumeNumber ? String(item.volumeNumber).replace(/^0+/, "") : undefined;
                    if (volNum && s.ownedVols.has(volNum)) continue;

                    const itemKey = `${s.mediaType}:${item.title.toLowerCase()}`;
                    if (seen.has(itemKey)) continue;
                    seen.add(itemKey);

                    const ratingRes = inferBookRating({
                        title: item.title,
                        author: item.author || s.author,
                        series: s.series,
                        categories: s.series ? [s.series] : []
                    });

                    if (isKids && (ratingRes.isMature || ratingRes.maturityRating === "MATURE")) continue;

                    suggestions.push({
                        title: item.title,
                        author: item.author || s.author,
                        series: s.series,
                        volumeNumber: item.volumeNumber || undefined,
                        coverUrl: item.coverUrl || undefined,
                        mediaType: s.mediaType,
                        maturityRating: ratingRes.maturityRating,
                        ageRating: ratingRes.ageRating
                    });
                }
            }
        });
    } catch (e: any) {
        console.warn("[SEERR-MISSING-SUGGESTIONS] Notice:", e?.message || e);
    }

    if (suggestions.length > 0) {
        missingSeriesSuggestionsCache.set(cacheKey, { data: suggestions, timestamp: Date.now() });
    }
    return suggestions;
}

/**
 * Loads Discovery Home for Ebooks and Audiobooks with hero spotlights and carousels
 */
export async function getDiscoverBooksHomeAction(mediaType: "all" | MediaType = "all", isKidsMode: boolean = false) {
    try {
        const session = await verifyAuth();
        const userRecord = await prisma.user.findUnique({
            where: { username: session.username },
            select: { accountType: true }
        });
        const effectiveKids = Boolean(isKidsMode || userRecord?.accountType === "KID");

        const [trendingEbooks, trendingAudiobooks, missingSeriesSuggestions] = await Promise.all([
            (mediaType === "all" || mediaType === "ebook") ? fetchTrendingEbooks(effectiveKids).catch(() => []) : [],
            (mediaType === "all" || mediaType === "audiobook") ? fetchTrendingAudiobooks(effectiveKids).catch(() => []) : [],
            fetchMissingSeriesSuggestions(session.username, session.email, mediaType, effectiveKids).catch(() => [])
        ]);

        let allItems: BookDiscoveryItem[] = [...missingSeriesSuggestions, ...trendingEbooks, ...trendingAudiobooks];
        if (effectiveKids) {
            allItems = allItems.filter(i => i.maturityRating !== "MATURE" && i.ageRating !== "18+ Mature");
        }

        // Pick top hero item with artwork & overview
        const heroCandidates = allItems.filter(i => Boolean(i.coverUrl && (i.overview || i.rating)));
        const heroItem = heroCandidates.length > 0 ? heroCandidates[0] : (allItems[0] || null);

        // Batch check library and request availability
        const availabilityMap = await batchCheckBookAvailability(allItems, session.username, session.email);

        const sections: any[] = [];
        if (missingSeriesSuggestions.length > 0) {
            sections.push({
                id: "missing-series-suggestions",
                title: "Missing from Your Series",
                icon: "Library",
                mediaType: mediaType === "all" ? "ebook" : mediaType,
                items: missingSeriesSuggestions
            });
        }
        if (trendingEbooks.length > 0) {
            sections.push({
                id: "trending-ebooks",
                title: effectiveKids ? "🧸 Kid-Safe & Family Ebooks" : "Trending & Bestselling Ebooks",
                icon: "BookOpen",
                mediaType: "ebook",
                items: trendingEbooks
            });
        }
        if (trendingAudiobooks.length > 0) {
            sections.push({
                id: "trending-audiobooks",
                title: effectiveKids ? "🧸 Kid-Safe & Family Audiobooks" : "Popular & Acclaimed Audiobooks",
                icon: "Headphones",
                mediaType: "audiobook",
                items: trendingAudiobooks
            });
        }

        return {
            success: true,
            heroItem,
            sections,
            availabilityMap
        };
    } catch (e: any) {
        logger.addLog("ERROR", "BOOK_ENGINE", `Failed to load discover books home: ${e.message}`);
        return { success: false, error: e.message || "Failed to load discover books" };
    }
}

/**
 * Searches books & audiobooks with unified multi-provider failover
 */
export async function searchBooksAction(query: string, mediaType: "all" | MediaType = "all", isKidsMode: boolean = false) {
    try {
        const session = await verifyAuth();
        if (!query || query.trim().length < 2) {
            return { success: true, items: [], availabilityMap: {} };
        }

        const userRecord = await prisma.user.findUnique({
            where: { username: session.username },
            select: { accountType: true }
        });
        const effectiveKids = Boolean(isKidsMode || userRecord?.accountType === "KID");

        let items = await searchBooksUnified(query, mediaType, effectiveKids);
        if (effectiveKids) {
            items = items.filter(i => i.maturityRating !== "MATURE" && i.ageRating !== "18+ Mature");
        }

        const availabilityMap = await batchCheckBookAvailability(items, session.username, session.email);

        return {
            success: true,
            items,
            availabilityMap
        };
    } catch (e: any) {
        logger.addLog("ERROR", "BOOK_ENGINE", `Search books failed: ${e.message}`);
        return { success: false, error: e.message || "Search failed" };
    }
}

/**
 * Gets detailed Author Profile (photo, bio, series list, bibliography, local library presence)
 */
export async function getAuthorDetailsAction(authorIdOrName: string) {
    try {
        const session = await verifyAuth();
        const author = await getAuthorProfile(authorIdOrName, session.username, session.email);
        if (!author) {
            return { success: false, error: "Author not found" };
        }
        return { success: true, author };
    } catch (e: any) {
        logger.addLog("ERROR", "BOOK_ENGINE", `Failed to get author details: ${e.message}`);
        return { success: false, error: e.message || "Failed to get author details" };
    }
}

/**
 * Gets detailed Book Series Profile (volumes sequence, owned vs missing status, 1-click grab)
 */
export async function getBookSeriesDetailsAction(seriesTitle: string, authorName?: string) {
    try {
        const session = await verifyAuth();
        const series = await getBookSeriesProfile(seriesTitle, authorName, session.username, session.email);
        if (!series) {
            return { success: false, error: "Series not found" };
        }
        return { success: true, series };
    } catch (e: any) {
        logger.addLog("ERROR", "BOOK_ENGINE", `Failed to get series details: ${e.message}`);
        return { success: false, error: e.message || "Failed to get series details" };
    }
}

/**
 * Submits a new book or audiobook request with user logging & Send-to-Kindle options
 */
export async function submitBookOrAudiobookRequestAction(input: BookRequestInput, isKidsMode: boolean = false) {
    try {
        const session = await verifyAuth();
        const user = await prisma.user.findUnique({
            where: { username: session.username }
        });

        if (!user) {
            return { success: false, error: "User account not found." };
        }

        if (user.canRequest === false) {
            return { success: false, error: "Your account does not have permission to submit media requests." };
        }

        const effectiveKids = Boolean(isKidsMode || user.accountType === "KID");
        if (effectiveKids && (input.maturityRating === "MATURE" || input.ageRating === "18+ Mature")) {
            return { success: false, error: "Mature titles cannot be requested in Kids & Family mode or from a Kid profile." };
        }

        const title = (input.title || "").trim();
        const author = (input.author || "Unknown Author").trim();
        const mediaType = input.mediaType || "ebook";

        if (!title) {
            return { success: false, error: "Title is required for a book request." };
        }

        // 1. Resolve Target Library
        let targetLibId = input.libraryId;
        const accessibleLibs = await getAccessibleLibrariesForUser(session.username, user.email, mediaType);
        let chosenLib: any = null;
        
        if (targetLibId) {
            chosenLib = accessibleLibs.find(l => l.id === targetLibId);
            if (!chosenLib) {
                return { success: false, error: "You do not have access to the selected library." };
            }
        } else {
            // Auto-select first accessible library matching mediaType
            if (accessibleLibs.length > 0) {
                chosenLib = accessibleLibs[0];
                targetLibId = chosenLib.id;
            } else {
                return { success: false, error: `No accessible ${mediaType} library found for your account.` };
            }
        }

        // 1b. Deduplicate concurrent & active identical requests
        const lockKey = `${mediaType}:${targetLibId}:${title.toLowerCase()}::${author.toLowerCase()}`;
        if (inFlightBookRequests.has(lockKey)) {
            return { success: false, error: "This book request is already being submitted. Please wait a moment." };
        }
        inFlightBookRequests.add(lockKey);

        try {
            const existingLibraryRequests = await prisma.bookRequest.findMany({
                where: {
                    libraryId: targetLibId,
                    mediaType,
                    status: { notIn: ["Declined", "Rejected"] }
                },
                select: { id: true, title: true, author: true, status: true }
            });
            const existingBookReq = existingLibraryRequests.find(r =>
                r.title.trim().toLowerCase() === title.toLowerCase() &&
                (r.author || "Unknown Author").trim().toLowerCase() === author.toLowerCase() &&
                !r.status.trim().toLowerCase().startsWith("failed")
            );
            if (existingBookReq) {
                return {
                    success: true,
                    duplicate: true,
                    message: `"${title}" has already been requested.`,
                    requestId: existingBookReq.id
                };
            }

            const isTargetKidsLib = chosenLib ? isKidsLibrary(chosenLib) : false;
            const isKyraOrPublicLib = chosenLib ? isAutoApprovedBookLibrary(chosenLib) : false;
            const inferredRating = inferBookRating({
                title,
                author,
                series: input.series,
                maturityRating: input.maturityRating
            });
            const isKidsBook = Boolean(effectiveKids || input.ageRating === "Kids" || inferredRating.ageRating === "Kids" || isTargetKidsLib);

            // 2. Resolve or Link Relational Author and Series
            const { authorId, seriesId } = await resolveOrLinkAuthorAndSeries(
                author,
                input.series,
                input.volumeNumber
            );

            // 2b. Proactively resolve high-definition cover artwork if missing or invalid
            let resolvedCover = (input.coverUrl && !input.coverUrl.startsWith("?lib=")) ? input.coverUrl : null;
            if (!resolvedCover) {
                try {
                    const { fetchBookCover } = await import("./actions");
                    const fetched = await fetchBookCover(title, author, mediaType);
                    if (fetched && fetched !== "local") {
                        resolvedCover = fetched;
                    }
                } catch (e) {}
            }

            // Auto-approve: Kyra's library and Public library are explicitly auto-approved
            const settings = await prisma.settings.findUnique({ where: { id: "global" } });
            const autoApprove = (isKyraOrPublicLib || !isKidsBook) && (settings?.seerrAutoApproveAll !== false);

            // 3. Create BookRequest (Primary legacy & bookshelf sync)
            const bookRequest = await prisma.bookRequest.create({
                data: {
                    title,
                    author,
                    series: input.series || null,
                    volumeNumber: input.volumeNumber || null,
                    coverUrl: resolvedCover,
                    publishYear: input.publishYear || null,
                    maturityRating: input.maturityRating || inferredRating.maturityRating || null,
                    ageRating: input.ageRating || inferredRating.ageRating || null,
                    requestedBy: session.username,
                    requestedByUserId: user.id,
                    userEmail: user.email,
                    kindleEmail: user.kindleEmail || null,
                    sendToKindle: Boolean(input.sendToKindle && mediaType === "ebook"),
                    mediaType,
                    libraryId: targetLibId,
                    status: autoApprove ? "Approved" : "Pending",
                    type: input.series ? "series" : "book"
                }
            });

            // 4. Also mirror to MediaRequest for unified /requests table
            let mediaReq: any = null;
            try {
                await ensureSchemaColumns();
                mediaReq = await prisma.mediaRequest.create({
                    data: {
                        mediaType,
                        title,
                        requestedByUsername: session.username,
                        requestedByUserId: user.id,
                        userEmail: user.email,
                        kindleEmail: user.kindleEmail || null,
                        bookAuthor: author,
                        bookSeries: input.series || null,
                        bookVolume: input.volumeNumber || null,
                        bookLibraryId: targetLibId,
                        sendToKindle: Boolean(input.sendToKindle && mediaType === "ebook"),
                        posterPath: resolvedCover,
                        releaseYear: input.publishYear || null,
                        contentRating: input.ageRating || inferredRating.ageRating || null,
                        status: autoApprove ? "APPROVED" : "PENDING"
                    }
                });
            } catch (mErr: any) {
                console.warn("[BOOK-REQUEST] MediaRequest mirror notice:", mErr?.message || mErr);
            }

            const approvalLabel = isKidsBook && !isKyraOrPublicLib 
                ? "Kids - Pending Admin Review" 
                : (autoApprove ? "Auto-Approved" : "Pending");
            logger.addLog("SUCCESS", "SEERR", `User ${session.username} submitted ${mediaType.toUpperCase()} request: "${title}" by ${author} (${approvalLabel})`);

            // Trigger request notifications (Email & Discord)
            if (mediaReq?.id) {
                const { notifyMediaRequestEvent } = await import("@/lib/seerr/notifications");
                notifyMediaRequestEvent(autoApprove ? "AUTO_APPROVED" : "PENDING", mediaReq.id).catch(() => {});
            } else if (!autoApprove) {
                const { sendRequestNotificationToAdmins } = await import("./actions");
                sendRequestNotificationToAdmins({
                    title,
                    author,
                    requestedBy: session.username,
                    type: input.series ? "series" : "book",
                    mediaType,
                    publishYear: input.publishYear || null
                }).catch(() => {});
            }

            // 5. If auto-approved, trigger Prowlarr search & grab
            if (autoApprove) {
                console.log(`[BOOK-REQUEST] Auto-approving request ${bookRequest.id} for "${title}"...`);
                await prisma.bookRequest.update({
                    where: { id: bookRequest.id },
                    data: { status: "Searching" }
                });
                if (mediaReq?.id) {
                    await prisma.mediaRequest.update({
                        where: { id: mediaReq.id },
                        data: { status: "SEARCHING" }
                    }).catch(() => {});
                }

                const { runAsServerInternal } = await import("@/lib/internal-context");
                runAsServerInternal(() => autoDownloadBookRequest(bookRequest.id, title, author)).catch(err => {
                    console.error(`[BOOK-REQUEST] Auto-download failed for ${bookRequest.id}:`, err.message);
                });
            }

            return {
                success: true,
                message: autoApprove ? `Request submitted and auto-approved! Searching indexers...` : `Request submitted for admin review.`,
                requestId: bookRequest.id,
                mediaRequestId: mediaReq?.id || null
            };
        } finally {
            inFlightBookRequests.delete(lockKey);
        }
    } catch (e: any) {
        logger.addLog("ERROR", "BOOK_ENGINE", `Submit book request failed: ${e.message}`);
        return { success: false, error: e.message || "Failed to submit request" };
    }
}

/**
 * Batch requests all missing volumes for a series in 1 click
 */
export async function requestCompleteSeriesAction(
    seriesTitle: string,
    author: string,
    mediaType: MediaType = "ebook",
    libraryId?: string
) {
    try {
        const session = await verifyAuth();
        const series = await getBookSeriesProfile(seriesTitle, author, session.username, session.email);
        if (!series || !series.volumes || series.volumes.length === 0) {
            return { success: false, error: "No series volumes found to request." };
        }

        const missingVolumes = series.volumes.filter(v => v.status === "MISSING");
        if (missingVolumes.length === 0) {
            return { success: false, error: "All volumes in this series are already owned or requested!" };
        }

        let requestedCount = 0;
        for (const vol of missingVolumes) {
            const res = await submitBookOrAudiobookRequestAction({
                title: vol.title,
                author: vol.author || author,
                series: seriesTitle,
                volumeNumber: vol.volumeNumber,
                coverUrl: vol.coverUrl,
                publishYear: vol.publishYear,
                mediaType,
                libraryId
            });
            if (res.success) requestedCount++;
        }

        return {
            success: true,
            requestedCount,
            message: `Successfully requested ${requestedCount} missing volumes for series "${seriesTitle}"!`
        };
    } catch (e: any) {
        logger.addLog("ERROR", "BOOK_ENGINE", `Batch request series failed: ${e.message}`);
        return { success: false, error: e.message || "Failed to batch request series" };
    }
}

/**
 * Gets list of libraries accessible to the current user
 */
export async function getAccessibleBookLibrariesAction(mediaType?: MediaType) {
    try {
        const session = await verifyAuth();
        const libs = await getAccessibleLibrariesForUser(session.username, session.email, mediaType);
        return {
            success: true,
            libraries: libs.map(l => ({
                id: l.id,
                name: l.name,
                description: l.description,
                mediaType: l.mediaType
            }))
        };
    } catch (e: any) {
        return { success: false, error: e.message || "Failed to get libraries", libraries: [] };
    }
}

/**
 * Toggles monitored state for an Author
 */
export async function toggleMonitorAuthorAction(authorId: string, monitored: boolean) {
    try {
        await verifyAdmin();
        await prisma.author.update({
            where: { id: authorId },
            data: { monitored }
        });
        return { success: true };
    } catch (e: any) {
        return { success: false, error: e.message };
    }
}

/**
 * Toggles monitored state for a BookSeries
 */
export async function toggleMonitorBookSeriesAction(seriesId: string, monitored: boolean) {
    try {
        await verifyAdmin();
        await prisma.bookSeries.update({
            where: { id: seriesId },
            data: { monitored }
        });
        return { success: true };
    } catch (e: any) {
        return { success: false, error: e.message };
    }
}

/**
 * Fetches similar books by author, series, or related keywords
 */
export async function getSimilarBooksAction(params: {
    title: string;
    author?: string;
    series?: string;
    mediaType?: "all" | MediaType;
}) {
    try {
        const session = await verifyAuth();
        const items = await getSimilarBooks({
            ...params,
            username: session.username,
            email: session.email
        });
        return { success: true, items };
    } catch (e: any) {
        logger.addLog("ERROR", "BOOK_ENGINE", `Failed to get similar books for "${params?.title}": ${e.message}`);
        return { success: false, error: e.message || "Failed to get similar books", items: [] };
    }
}

export interface BookMatchSuggestion {
    id: string;
    title: string;
    author: string;
    series?: string | null;
    volumeNumber?: string | null;
    coverUrl?: string | null;
    overview?: string | null;
    publishYear?: string | null;
    confidence: "high" | "medium" | "low";
    source: "database" | "openlibrary" | "audible" | "googlebooks" | "ai";
    reason: string;
}

/**
 * Previews match suggestions from Database (Tier 2), Online Registries (Tier 4), and AI Agent
 */
export async function previewBookMatchSuggestionsAction(bookId: string): Promise<{
    success: boolean;
    error?: string;
    currentBook?: any;
    suggestions: BookMatchSuggestion[];
}> {
    try {
        await verifyAdmin();
        const book = await prisma.book.findUnique({
            where: { id: bookId },
            include: { library: true }
        });

        if (!book) {
            return { success: false, error: "Book not found in library.", suggestions: [] };
        }

        const suggestions: BookMatchSuggestion[] = [];
        const seenKeys = new Set<string>();

        function addSuggestion(s: Omit<BookMatchSuggestion, "id">) {
            const key = `${(s.title || "").toLowerCase().trim()}:::${(s.author || "").toLowerCase().trim()}:::${(s.series || "").toLowerCase().trim()}:::${s.volumeNumber || ""}`;
            if (seenKeys.has(key)) return;
            seenKeys.add(key);
            suggestions.push({
                ...s,
                id: `sug-${suggestions.length + 1}`
            });
        }

        // Clean filename and title
        const filename = book.filePath ? path.basename(book.filePath) : "";
        const cleanFileQuery = filename
            .replace(/\.[a-zA-Z0-9]{2,5}$/, "")
            .replace(/\[[^\]]+\]|\([^\)]+\)/g, " ")
            .replace(/[\(\[]\s*(?:18|19|20)\d\d\s*[\)\]]/gi, " ")
            .replace(/^\s*\d{1,3}\s*[-._\s]+\s*/g, " ")
            .replace(/\b(?:audiobook|ebook|epub|retail|mobi|cbz|mp3|flac|aac|m4b|cbr|vbr|unabridged|abridged|audible|narrated|repack|decipher|web|p2p|readarr|uk|us|ca|au|eu|ind)\b/gi, " ")
            .replace(/[_\-]+/g, " ")
            .replace(/\s+/g, " ")
            .trim();

        const cleanTitleQuery = (book.title || "")
            .replace(/\[[^\]]+\]|\([^\)]+\)/g, " ")
            .replace(/[_\-]+/g, " ")
            .replace(/\s+/g, " ")
            .trim();

        const primaryQuery = cleanTitleQuery.length > 2 ? cleanTitleQuery : cleanFileQuery;
        const authorQuery = book.author && book.author !== "Unknown Author" ? book.author.trim() : "";
        const combinedQuery = `${primaryQuery} ${authorQuery}`.trim();

        // 1. Tier 2: Check SQLite Database for existing Series and Authors
        try {
            if (authorQuery || cleanTitleQuery) {
                const dbSeries = await prisma.bookSeries.findMany({
                    where: {
                        OR: [
                            ...(cleanTitleQuery ? [{ title: { contains: cleanTitleQuery } }] : []),
                            ...(authorQuery ? [{ authorName: { contains: authorQuery } }] : [])
                        ]
                    },
                    take: 4
                });

                for (const ds of dbSeries) {
                    addSuggestion({
                        title: book.title,
                        author: ds.authorName || authorQuery || "Unknown Author",
                        series: ds.title,
                        volumeNumber: book.volumeNumber || "1",
                        coverUrl: ds.coverUrl || book.coverUrl || null,
                        confidence: "high",
                        source: "database",
                        reason: `Matched existing database series "${ds.title}" in your library`
                    });
                }
            }
        } catch (e) {}

        // 2. Tier 4: Query Online Registries (OpenLibrary, Audible, Google Books)
        try {
            const targetMedia = book.mediaType === "audiobook" ? "audiobook" : "ebook";
            const onlineResults = await searchBooksUnified(combinedQuery || primaryQuery, targetMedia);

            for (const item of onlineResults) {
                const isExactTitle = item.title.toLowerCase().trim() === primaryQuery.toLowerCase().trim();
                const isAuthorMatch = authorQuery && item.author.toLowerCase().includes(authorQuery.toLowerCase());

                let confidence: "high" | "medium" | "low" = "medium";
                let reason = "Found in online book registry";

                if (isExactTitle && isAuthorMatch) {
                    confidence = "high";
                    reason = "Exact match for title & author in online registry";
                } else if (isExactTitle) {
                    confidence = "high";
                    reason = "Title matched online book registry";
                } else if (item.series) {
                    confidence = "medium";
                    reason = `Identified series "${item.series}" (#${item.volumeNumber || "1"})`;
                }

                addSuggestion({
                    title: item.title,
                    author: item.author,
                    series: item.series || null,
                    volumeNumber: item.volumeNumber || null,
                    coverUrl: item.coverUrl || null,
                    overview: item.overview || null,
                    publishYear: item.publishYear || null,
                    confidence,
                    source: item.mediaType === "audiobook" ? "audible" : "openlibrary",
                    reason
                });
            }
        } catch (e) {}

        // 3. Fallback: If suggestions are empty, attempt AI Resolution
        if (suggestions.length === 0 && primaryQuery.length > 2) {
            try {
                const aiMeta = await resolveMetadataWithAI(primaryQuery, book.mediaType || "ebook");
                if (aiMeta && (aiMeta.title || aiMeta.author)) {
                    addSuggestion({
                        title: aiMeta.title || book.title,
                        author: aiMeta.author || book.author || "Unknown Author",
                        series: aiMeta.series || null,
                        volumeNumber: aiMeta.volumeNumber ? String(aiMeta.volumeNumber) : null,
                        coverUrl: book.coverUrl || null,
                        confidence: "medium",
                        source: "ai",
                        reason: "AI agent extracted canonical series and author from filename"
                    });
                }
            } catch (e) {}
        }

        return {
            success: true,
            currentBook: {
                id: book.id,
                title: book.title,
                author: book.author,
                series: book.series,
                volumeNumber: book.volumeNumber,
                coverUrl: book.coverUrl,
                filePath: book.filePath,
                fileSize: book.fileSize,
                fileType: book.fileType,
                mediaType: book.mediaType,
                libraryName: book.library?.name,
                libraryPath: book.library?.path
            },
            suggestions
        };
    } catch (e: any) {
        logger.addLog("ERROR", "BOOK_ENGINE", `Preview match suggestions failed for book ${bookId}: ${e.message}`);
        return { success: false, error: e.message || "Failed to preview match suggestions", suggestions: [] };
    }
}

/**
 * Searches online book registries for interactive matching
 */
export async function searchBooksUnifiedAction(query: string, mediaType: "all" | MediaType = "all") {
    try {
        await verifyAuth();
        const results = await searchBooksUnified(query, mediaType);
        return { success: true, results };
    } catch (e: any) {
        return { success: false, error: e.message || "Search failed", results: [] };
    }
}

/**
 * Matches and links a book to Author & BookSeries relational schema and optionally reorganizes disk files
 */
export async function matchAndLinkBookAction(
    bookId: string,
    data: {
        title: string;
        author: string;
        series?: string | null;
        volumeNumber?: string | null;
        coverUrl?: string | null;
        organizeDisk?: boolean;
    }
) {
    try {
        const session = await verifyAdmin();
        const book = await prisma.book.findUnique({
            where: { id: bookId },
            include: { library: true }
        });
        if (!book) return { success: false, error: "Book not found in database" };

        const cleanTitle = data.title.trim();
        const cleanAuthor = data.author && data.author !== "Unknown Author" ? data.author.trim() : null;
        const cleanSeries = data.series && data.series.trim().length > 0 ? data.series.trim() : null;
        const cleanVol = data.volumeNumber && data.volumeNumber.trim().length > 0 ? data.volumeNumber.trim() : null;

        // 1. Resolve and link Author and BookSeries foreign keys in SQLite
        const { authorId, seriesId } = await resolveOrLinkAuthorAndSeries(cleanAuthor, cleanSeries, cleanVol);

        // 2. Update Book record
        await prisma.book.update({
            where: { id: bookId },
            data: {
                title: cleanTitle,
                author: cleanAuthor || "Unknown Author",
                series: cleanSeries,
                volumeNumber: cleanVol,
                authorId: authorId || null,
                seriesId: seriesId || null,
                coverUrl: data.coverUrl || book.coverUrl || null
            }
        });

        // 3. Reorganize on disk if requested
        if (data.organizeDisk !== false) {
            try {
                await renameBookFileOnDisk(bookId);
            } catch (diskErr: any) {
                console.warn("[MATCH-AND-LINK] Disk reorganization warning:", diskErr.message);
            }
        }

        // 4. Sync matching BookRequests / MediaRequests to Downloaded / AVAILABLE
        try {
            await prisma.bookRequest.updateMany({
                where: {
                    title: cleanTitle,
                    status: { notIn: ["Downloaded", "Rejected"] }
                },
                data: { status: "Downloaded" }
            });
            await prisma.mediaRequest.updateMany({
                where: {
                    title: cleanTitle,
                    mediaType: { in: ["book", "audiobook"] },
                    status: { notIn: ["AVAILABLE", "DECLINED"] }
                },
                data: { status: "AVAILABLE" }
            });
        } catch (e) {}

        logger.addLog("SUCCESS", "BOOK_ENGINE", `User ${session.username} matched & linked book "${cleanTitle}" by ${cleanAuthor || "Unknown Author"} (Series: ${cleanSeries || "None"})`);
        revalidatePath("/library");
        return { success: true, message: `Successfully linked "${cleanTitle}" to library!` };
    } catch (e: any) {
        logger.addLog("ERROR", "BOOK_ENGINE", `Failed to match & link book ${bookId}: ${e.message}`);
        return { success: false, error: e.message || "Failed to link book" };
    }
}

